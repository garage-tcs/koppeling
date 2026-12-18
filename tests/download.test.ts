/**
 * A file answer's bytes on their way from the program through `door.file`:
 * what the door holds, how it counts what it sends, what a body that fails
 * midway reports, and what the time limit covers. Each case answers through
 * a host's own adapter, so it states the length, or leaves it out, itself.
 */
import { describe, expect, jest, test } from "bun:test";

import { Duration } from "effect";

import { catalogue, type AnsweredFile } from "../src/catalogue";
import { copy } from "../src/copy";
import { OPERATION_TIME_LIMIT } from "../src/run";
import {
  downloadLink,
  filesDoor,
  json,
  MAX_BYTES,
  reached,
  warehouseProgram,
} from "./support/files";
import { identityProvider } from "./support/identity";

const reader = { operation: "files.get", sub: "person-1", name: "Beheerder Een", via: "Claude" };

/**
 * A door whose one read, `files.get`, answers the file `answer` makes; `ran`
 * opens once the read runs.
 */
function fileDoorOf(
  provider: Awaited<ReturnType<typeof identityProvider>>,
  answer: () => AnsweredFile,
) {
  const ran = Promise.withResolvers<void>();
  const door = filesDoor(
    {
      ...warehouseProgram,
      catalogue: () =>
        catalogue(
          [
            {
              name: "files.get",
              area: "files",
              kind: "read",
              description: "Een bestand.",
              written: true,
              destructive: false,
              idempotent: true,
              input: { schema: { type: "object", properties: {} } },
              omittedInput: {},
              output: { schema: { type: "string", format: "binary" } },
              run: async () => {
                ran.resolve();
                return { file: answer() };
              },
            },
          ],
          [],
        ),
    },
    provider,
  );
  return {
    ...door,
    ran: ran.promise,
    /** The download link of `files.get`. */
    async link() {
      const client = await door.client();
      const { url } = await downloadLink(client, "files.get", {});
      await client.close();
      return url;
    },
  };
}

/**
 * A program's stream: `chunks`, one per pull, then its end, a break, or
 * nothing more ever; `waiting` opens once it waits, and `cancelled` once it
 * is cancelled.
 */
function sourceOf(chunks: readonly Uint8Array[], end: "ends" | Error | "waits") {
  const cancelled = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  let at = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = chunks[at];
      at += 1;
      if (chunk !== undefined) controller.enqueue(chunk);
      else if (end === "ends") controller.close();
      else if (end instanceof Error) controller.error(end);
      else {
        waiting.resolve();
        await new Promise<void>(() => {});
      }
    },
    cancel() {
      cancelled.resolve();
    },
  });
  return { stream, waiting: waiting.promise, cancelled: cancelled.promise };
}

/** `length` invented bytes, counting from `from`. */
const bytes = (length: number, from = 0) =>
  new Uint8Array(length).map((_, index) => (from + index) % 251);

/** What a client reading a body whole gets: how many bytes arrived, and whether the read failed. */
async function drained(response: Response) {
  const body: ReadableStream<Uint8Array> | null = response.body;
  if (body === null) return { arrived: 0, failed: false };
  const chunks = body.getReader();
  let arrived = 0;
  try {
    for (let chunk = await chunks.read(); !chunk.done; chunk = await chunks.read()) {
      arrived += chunk.value.length;
    }
    return { arrived, failed: false };
  } catch {
    return { arrived, failed: true };
  }
}

describe("a file answer's bytes on their way through the door", () => {
  test("a file without its length is held whole under files.maxBytes, and one past it is a failure", async () => {
    // The likeliest wrong drops the bound along with holding: the longer one is sent.
    using provider = await identityProvider();
    let length = MAX_BYTES;
    const door = fileDoorOf(provider, () => ({
      name: "export.csv",
      type: "text/csv",
      bytes: sourceOf([bytes(length - 1), bytes(1, length - 1)], "ends").stream,
    }));
    const url = await door.link();

    const within = await door.door.file(new Request(url));
    length = MAX_BYTES + 1;
    const past = await json(await door.door.file(new Request(url)));

    expect(within.status).toBe(200);
    expect(within.headers.get("content-length")).toBe(String(MAX_BYTES));
    expect(new Uint8Array(await within.arrayBuffer())).toEqual(bytes(MAX_BYTES));
    expect(past).toEqual({ status: 500, body: { error: copy.internalError } });
    expect(
      door.events.map((event) => [event.kind, "outcome" in event ? event.outcome : null]),
    ).toEqual([
      ["read", "value"],
      ["failure", null],
      ["read", "failure"],
    ]);
  });

  test("a file whose bytes end short, run long or break off fails its body before its length arrived, and reports why", async () => {
    // Failure-mode probes: each source goes wrong after the 200 went out. The
    // likeliest wrong passes the stream through uncounted, so the short body
    // ends cleanly and the long one sends its extra bytes. A body cut after
    // exactly its Content-Length reads as complete to a client, so the long
    // source must not reach it either.
    const broken = new Error("schijf weg op 10.0.0.7");
    const cases = [
      {
        source: sourceOf([bytes(4)], "ends"),
        cause: "answered 4 bytes of a file it gave as 8 bytes long",
      },
      {
        source: sourceOf([bytes(4), bytes(4), bytes(1)], "ends"),
        cause: "answered more than the 8 bytes it gave as a file's length",
      },
      { source: sourceOf([bytes(4)], broken), cause: broken.message },
    ];
    for (const { source, cause } of cases) {
      using provider = await identityProvider();
      const door = fileDoorOf(provider, () => ({
        name: "a.bin",
        type: "",
        size: 8,
        bytes: source.stream,
      }));

      const response = await door.door.file(new Request(await door.link()));

      expect(response.status).toBe(200);
      expect(response.headers.get("content-length")).toBe("8");
      expect(await drained(response)).toEqual({ arrived: 4, failed: true });
      expect(door.events).toEqual([
        { kind: "read", ...reader, outcome: "value" },
        {
          kind: "failure",
          operation: "files.get",
          cause: expect.objectContaining({ message: cause }),
        },
      ]);
    }
  });

  test("a client that hangs up mid-download cancels the program's stream and reports nothing", async () => {
    // The likeliest wrong takes the cancelled source's end for a short file and reports a failure.
    using provider = await identityProvider();
    const source = sourceOf([bytes(4)], "waits");
    const door = fileDoorOf(provider, () => ({
      name: "a.bin",
      type: "",
      size: 8,
      bytes: source.stream,
    }));
    const response = await door.door.file(new Request(await door.link()));
    const client = response.body?.getReader();

    expect((await client?.read())?.value).toEqual(bytes(4));
    const next = client?.read();
    await source.waiting;
    await client?.cancel();
    await source.cancelled;
    await next;
    await reached(Promise.resolve());

    expect(door.events).toEqual([{ kind: "read", ...reader, outcome: "value" }]);
  });

  test("a file with its length is sent past the time limit: only the run until the program answered is timed", async () => {
    // The likeliest wrong keeps the time limit over the bytes: a 500, or a body cut at the limit.
    using provider = await identityProvider();
    const release = Promise.withResolvers<void>();
    const late = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await release.promise;
        controller.enqueue(bytes(8));
        controller.close();
      },
    });
    const door = fileDoorOf(provider, () => ({ name: "a.bin", type: "", size: 8, bytes: late }));
    const request = new Request(await door.link());
    jest.useFakeTimers();
    try {
      const answering = door.door.file(request);
      await reached(door.ran);
      const reading = answering.then(drained);
      jest.advanceTimersByTime(OPERATION_TIME_LIMIT.pipe(Duration.toMillis) * 2);
      release.resolve();

      expect((await answering).status).toBe(200);
      expect(await reading).toEqual({ arrived: 8, failed: false });
    } finally {
      jest.useRealTimers();
    }
  });

  test("a file whose stated length is no whole number of bytes is a failure, and its stream is cancelled", async () => {
    // The likeliest wrong trusts a host adapter's size into Content-Length.
    using provider = await identityProvider();
    for (const size of [-1, 1.5, Number.NaN]) {
      const source = sourceOf([bytes(2)], "ends");
      const door = fileDoorOf(provider, () => ({
        name: "a.bin",
        type: "",
        size,
        bytes: source.stream,
      }));

      expect(await json(await door.door.file(new Request(await door.link())))).toEqual({
        status: 500,
        body: { error: copy.internalError },
      });
      await source.cancelled;
    }
  });
});
