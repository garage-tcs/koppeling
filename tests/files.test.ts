import { describe, expect, jest, test } from "bun:test";

import { Duration } from "effect";
import { Elysia, t } from "elysia";
import { z } from "zod";

import { catalogue, type Catalogue, type Kind } from "../src/catalogue";
import { copy } from "../src/copy";
import { RECEIVE_TIME_LIMIT } from "../src/file-door";
import { fromElysia } from "../src/index";
import type { JsonObject } from "../src/json";
import { OPERATION_TIME_LIMIT } from "../src/run";
import { credential } from "./fixtures/api";
import {
  BREAKS,
  documents,
  STALLS,
  UNKNOWN_ORDER,
  type StoredDocument,
} from "./fixtures/documents";
import type { WarehouseActor } from "./fixtures/warehouse";
import {
  apiProgram,
  descriptorOf,
  downloadLink,
  files,
  filesDoor,
  formOf,
  MAX_BYTES,
  memoryClaims,
  posted,
  sha256,
  uploadPlace,
  warehouseProgram,
  type Program,
  type UploadFields,
} from "./support/files";
import { identityProvider } from "./support/identity";

const person = { sub: "person-1", name: "Beheerder Een", via: "Claude" };

/** The JSON a door.file answer carries. */
const json = async (response: Response): Promise<{ status: number; body: unknown }> => ({
  status: response.status,
  body: await response.json(),
});

/** What a program kept of one upload, its files read out. */
const seen = async ({ scan, photos, ...fields }: StoredDocument) => ({
  ...fields,
  scan: { name: scan.name, type: scan.type, text: await scan.text() },
  photos: await Promise.all(
    photos.map(async (photo) => ({ name: photo.name, type: photo.type, text: await photo.text() })),
  ),
});

/** The fields of the upload every scenario makes, its files as descriptors. */
async function uploadFields(note?: string, orderId = 1001) {
  const { scan, photos } = files();
  return {
    scan,
    photos,
    fields: {
      orderId,
      ...(note === undefined ? {} : { note }),
      scan: await descriptorOf(scan),
      photos: await Promise.all(photos.map(descriptorOf)),
    },
  };
}

/** The upload's form: each file in the part the upload place names for it. */
function uploadForm(program: Pick<Program<unknown>, "part">, scan: File, photos: readonly File[]) {
  return formOf([
    [program.part("scan"), scan],
    ...photos.map((photo, index): [string, File] => [program.part(`photos.${index}`), photo]),
  ]);
}

/** Mints an upload place for the scenario's upload, through a real MCP client. */
async function minted<Actor>(
  program: Program<Actor>,
  door: ReturnType<typeof filesDoor<Actor>>,
  note?: string,
  orderId?: number,
) {
  const { scan, photos, fields } = await uploadFields(note, orderId);
  const client = await door.client();
  const place = await uploadPlace(client, program.upload, program.uploadInput(fields));
  await client.close();
  return { place, scan, photos, form: () => uploadForm(program, scan, photos) };
}

scenarios(warehouseProgram);
scenarios(apiProgram);

/** The one set of file scenarios, run over `program`. */
function scenarios<Actor>(program: Program<Actor>) {
  describe(`${program.name}: files through the door`, () => {
    test("a write with descriptors answers an upload place and runs nothing; one POST runs it once", async () => {
      // Job walk: write with descriptors, POST the bytes, read the result.
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { place, scan, photos, form } = await minted(program, door);

      expect(place.method).toBe("POST");
      expect(place.url.startsWith("https://wms.example/api/mcp/file/")).toBe(true);
      expect(place.parts).toEqual(
        await Promise.all(
          [scan, ...photos].map(async (file, index) => ({
            part: program.part(index === 0 ? "scan" : `photos.${index - 1}`),
            name: file.name,
            size: file.size,
            sha256: await sha256(file),
          })),
        ),
      );
      expect(door.store.reached).toEqual([]);
      expect(door.events).toEqual([]);

      const answer = await json(await door.door.file(await posted(place.url, form())));

      expect(answer).toEqual({ status: 200, body: { result: { documentId: 7000 } } });
      expect(door.store.reached).toHaveLength(1);
      const [kept] = door.store.received;
      expect(kept?.orderId).toBe(1001);
      expect(await kept?.scan.text()).toBe(await scan.text());
      expect(kept?.scan.name).toBe(scan.name);
      expect(kept?.scan.type).toBe("application/pdf");
      expect(kept?.photos.map((photo) => photo.name)).toEqual(photos.map((photo) => photo.name));
      // The second photo's descriptor names no type.
      expect(kept?.photos.map((photo) => photo.type)).toEqual(["image/jpeg", program.untypedJpeg]);
      expect(door.events).toEqual([
        { kind: "write", operation: program.upload, ...person, outcome: "value" },
      ]);
    });

    test("a read of a declared file answers a download link and runs nothing; each GET runs it again", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const scan = new File(["%PDF-1.7 pakbon 1002"], 'pakbon 1002 "kopie".pdf', {
        type: "application/pdf",
      });
      door.store.saved.set(7000, { orderId: 1002, scan, photos: [] });
      const client = await door.client();
      const link = await downloadLink(client, program.scan, program.scanInput(7000));
      await client.close();

      expect(link.method).toBe("GET");
      expect(door.store.reached).toEqual([]);
      expect(door.events).toEqual([]);

      const first = await door.door.file(new Request(link.url));
      const second = await door.door.file(new Request(link.url));

      expect(first.status).toBe(200);
      expect(await first.text()).toBe(await scan.text());
      expect(Object.fromEntries(first.headers)).toMatchObject({
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename="pakbon 1002 _kopie_.pdf"; filename*=UTF-8''pakbon%201002%20%22kopie%22.pdf`,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
      });
      expect(second.status).toBe(200);
      expect(door.store.reached).toHaveLength(2);
      expect(door.events).toEqual([
        { kind: "read", operation: program.scan, ...person, outcome: "value" },
        { kind: "read", operation: program.scan, ...person, outcome: "value" },
      ]);
    });

    test("the program receives from the door what its own HTTP handler makes of a client's form", async () => {
      // Differential: the program's own handler, given a client's form, is the oracle.
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { scan } = files();
      const photos = [new File(["jpeg voor"], "schade-voor.jpg", { type: "image/jpeg" })];
      const client = await door.client();
      const place = await uploadPlace(
        client,
        program.upload,
        program.uploadInput({
          orderId: 1003,
          note: "krassen op de bumper",
          scan: await descriptorOf(scan),
          photos: await Promise.all(photos.map(descriptorOf)),
        }),
      );
      await client.close();
      const own = documents();

      const fromDoor = await door.door.file(
        await posted(place.url, uploadForm(program, scan, photos)),
      );
      const fromClient = await program.direct(own, {
        orderId: 1003,
        note: "krassen op de bumper",
        scan,
        photos,
      });

      expect([fromDoor.status, fromClient.status]).toEqual([200, 200]);
      expect(own.received).toHaveLength(1);
      expect(await Promise.all(door.store.received.map(seen))).toEqual(
        await Promise.all(own.received.map(seen)),
      );
    });

    test("a write whose input names no file runs as any write does, and an empty list carries no part", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { scan } = files();
      const client = await door.client();

      const unfiled = await client.callTool({
        name: "write",
        arguments: { name: program.upload, input: program.uploadInput({ orderId: 1001 }) },
      });
      const place = await uploadPlace(
        client,
        program.upload,
        program.uploadInput({ orderId: 1001, scan: await descriptorOf(scan), photos: [] }),
      );
      await client.close();

      // The program judges it, as any write: its fixture takes no upload without a scan.
      expect(unfiled.isError).toBe(true);
      expect(unfiled.structuredContent).not.toHaveProperty("upload");
      expect(place.parts.map(({ part }) => part)).toEqual([program.part("scan")]);
      const answer = await door.door.file(await posted(place.url, uploadForm(program, scan, [])));
      expect(answer.status).toBe(200);
      expect(door.store.received.map(({ photos }) => photos)).toEqual([[]]);
      expect(door.events.map((event) => ("outcome" in event ? event.outcome : null))).toEqual([
        "refusal",
        "value",
      ]);
    });

    test("a write whose descriptors or input do not fit is refused before any place is made", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { scan, photos } = files();
      const good = await descriptorOf(scan);
      const photo = await descriptorOf(photos[0] ?? scan);
      const fields = copy.descriptorFields;
      const scanPart = program.part("scan");
      const rows: readonly (readonly [string, UploadFields, string])[] = [
        [
          "not an object",
          { orderId: 1001, scan: "pakbon.pdf" },
          copy.badDescriptor(scanPart, fields.whole),
        ],
        [
          "an empty name",
          { orderId: 1001, scan: { ...good, name: "" } },
          copy.badDescriptor(scanPart, fields.name),
        ],
        [
          "a negative size",
          { orderId: 1001, scan: { ...good, size: -1 } },
          copy.badDescriptor(scanPart, fields.size),
        ],
        [
          "a broken size",
          { orderId: 1001, scan: { ...good, size: 1.5 } },
          copy.badDescriptor(scanPart, fields.size),
        ],
        [
          "an uppercase hash",
          { orderId: 1001, scan: { ...good, sha256: "A".repeat(64) } },
          copy.badDescriptor(scanPart, fields.sha256),
        ],
        [
          "a type that is no text",
          { orderId: 1001, scan: { ...good, type: 3 } },
          copy.badDescriptor(scanPart, fields.type),
        ],
        [
          "a list's bad item",
          { orderId: 1001, scan: good, photos: [photo, { ...photo, size: "12" }] },
          copy.badDescriptor(program.part("photos.1"), fields.size),
        ],
        [
          "no list where a list goes",
          { orderId: 1001, scan: good, photos: photo },
          copy.notADescriptorList(program.part("photos")),
        ],
        [
          "files longer together than files.maxBytes",
          { orderId: 1001, scan: { ...good, size: MAX_BYTES }, photos: [{ ...photo, size: 1 }] },
          copy.filesTooLarge(MAX_BYTES + 1, MAX_BYTES),
        ],
        [
          "input beside the files too long for a link",
          { orderId: 1001, note: "lang ".repeat(1_200), scan: good },
          copy.fileCallTooLong,
        ],
      ];
      const client = await door.client();

      for (const [, upload, sentence] of rows) {
        const answer = await client.callTool({
          name: "write",
          arguments: { name: program.upload, input: program.uploadInput(upload) },
        });
        expect(answer).toMatchObject({
          isError: true,
          content: [{ type: "text", text: sentence }],
        });
      }
      const stray = await client.callTool({
        name: "write",
        arguments: {
          name: program.upload,
          input: program.uploadInput({ orderId: 1001, scan: { ...good, lastModified: 0 } }),
        },
      });
      await client.close();

      expect(stray.isError).toBe(true);
      expect(stray.structuredContent).not.toHaveProperty("upload");
      expect(door.store.received).toEqual([]);
      // Only the stray key is reported, as any call with one is.
      expect(door.events.map((event) => ("outcome" in event ? event.outcome : null))).toEqual([
        "failure",
      ]);
    });

    test("describe shows each file position as a descriptor, and the instructions say how files travel", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const client = await door.client();

      const described = await client.callTool({
        name: "describe",
        arguments: { name: program.upload },
      });
      const instructions = client.getInstructions();
      await client.close();

      const descriptor = {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
          size: { type: "integer", minimum: 0 },
          sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
          type: { type: "string" },
        },
        required: ["name", "size", "sha256"],
        additionalProperties: false,
      };
      const { input } = z.object({ input: z.json() }).parse(described.structuredContent);
      expect(program.fields(input)).toMatchObject({
        properties: {
          scan: descriptor,
          photos: { type: "array", items: descriptor },
        },
      });
      expect(instructions).toContain(copy.files);
    });

    test("an upload place runs its write at most once, whichever door instance receives it again", async () => {
      // The likeliest wrong keeps used ids in the door's own memory, which a
      // second serving slot does not share.
      using provider = await identityProvider();
      const first = filesDoor(program, provider);
      const second = filesDoor(program, provider, { store: first.store, claims: first.claims });
      const { place, form } = await minted(program, first);

      const answers = [
        await json(await first.door.file(await posted(place.url, form()))),
        await json(await first.door.file(await posted(place.url, form()))),
        await json(await second.door.file(await posted(place.url, form()))),
      ];

      expect(answers.map(({ status }) => status)).toEqual([200, 409, 409]);
      expect(answers[2]?.body).toEqual({ error: copy.alreadyUsed });
      expect(first.store.received).toHaveLength(1);
      expect([...first.store.saved.keys()]).toEqual([7000]);
      expect(first.events.map(({ kind }) => kind)).toEqual(["write"]);
      expect(second.events).toEqual([]);
    });

    test("a use is judged as an MCP call with that token now: a refusal, a sign-in, a hidden or scoped operation runs nothing", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      door.store.saved.set(7000, { orderId: 1001, scan: files().scan, photos: [] });
      const { place, form } = await minted(program, door);
      const client = await door.client();
      const link = await downloadLink(client, program.scan, program.scanInput(7000));
      await client.close();
      const uses = async () => [
        await json(await door.door.file(await posted(place.url, form()))),
        await json(await door.door.file(new Request(link.url))),
      ];

      door.decide(() => ({ refusal: "Je hebt geen toegang tot het magazijn." }));
      const refused = await uses();
      door.decide(() => ({ signIn: "Log opnieuw in." }));
      const signIn = await uses();
      door.decide(() => ({ actor: program.actor, allows: () => false }));
      const hidden = await uses();
      door.decide(() => ({ actor: program.actor, allows: () => ({ scope: "documenten" }) }));
      const scoped = await uses();

      expect(refused).toEqual([
        { status: 403, body: { error: "Je hebt geen toegang tot het magazijn." } },
        { status: 403, body: { error: "Je hebt geen toegang tot het magazijn." } },
      ]);
      expect(signIn.map(({ status }) => status)).toEqual([403, 403]);
      expect(hidden.map(({ status }) => status)).toEqual([404, 404]);
      expect(scoped).toEqual([
        { status: 403, body: { error: copy.scopeAwaited(["documenten"]) } },
        { status: 403, body: { error: copy.scopeAwaited(["documenten"]) } },
      ]);
      expect(door.store.received).toEqual([]);
      expect(door.events).toEqual([]);

      // Refused before its claim, the upload place is still the person's to use.
      door.decide(() => ({ actor: program.actor }));
      expect((await door.door.file(await posted(place.url, form()))).status).toBe(200);
    });

    test("a write that fails once reached answers that its outcome is unknown, and its retry is refused as used", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { place, form } = await minted(program, door, BREAKS);

      const failed = await json(await door.door.file(await posted(place.url, form())));
      const retried = await json(await door.door.file(await posted(place.url, form())));

      expect(failed).toEqual({ status: 500, body: { error: copy.writeUncertain } });
      expect(retried).toEqual({ status: 409, body: { error: copy.alreadyUsed } });
      expect(door.store.received).toHaveLength(1);
      expect(
        door.events.map((event) => [event.kind, "outcome" in event ? event.outcome : null]),
      ).toEqual([
        ["failure", null],
        ["write", "unknown"],
      ]);
    });

    test("the program's refusal is answered 422 with its sentence, and nothing is kept", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { place, form } = await minted(program, door, undefined, UNKNOWN_ORDER);

      const refused = await json(await door.door.file(await posted(place.url, form())));

      expect(refused.status).toBe(422);
      expect(JSON.stringify(refused.body)).toContain("Order bestaat niet");
      expect(door.store.saved.size).toBe(0);
      expect(door.events).toEqual([
        { kind: "write", operation: program.upload, ...person, outcome: "refusal" },
      ]);
    });

    test("a claim that fails runs nothing and reports the host's failure", async () => {
      using provider = await identityProvider();
      const cause = new Error("connect ECONNREFUSED 10.8.0.1:3306");
      const door = filesDoor(program, provider, {
        claims: {
          claim: () => {
            throw cause;
          },
        },
      });
      const { place, form } = await minted(program, door);

      const answer = await json(await door.door.file(await posted(place.url, form())));

      expect(answer).toEqual({ status: 503, body: { error: copy.claimUnreachable } });
      expect(door.store.received).toEqual([]);
      expect(door.events).toEqual([{ kind: "failure", operation: program.upload, cause }]);
    });

    test("a body that breaks off after the claim spends the place and runs nothing", async () => {
      // A crash between the claim and the run: the seal is spent, nothing changed.
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { place, form } = await minted(program, door);
      const whole = await posted(place.url, form());
      const bytes = new Uint8Array(await whole.arrayBuffer());
      const breaking = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 40));
          controller.error(new Error("connection reset"));
        },
      });

      const broken = await json(
        await door.door.file(
          new Request(place.url, { method: "POST", headers: whole.headers, body: breaking }),
        ),
      );
      const retried = await json(await door.door.file(await posted(place.url, form())));

      expect(broken).toEqual({
        status: 400,
        body: { error: `${copy.uploadUnreadable} ${copy.uploadSpent}` },
      });
      expect(retried).toEqual({ status: 409, body: { error: copy.alreadyUsed } });
      expect(door.store.received).toEqual([]);
      expect(door.events).toEqual([]);
    });

    test("a request without its length, longer than its files allow, or no form is refused and leaves the place usable", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { place, form } = await minted(program, door);
      const whole = await posted(place.url, form());
      const bytes = new Uint8Array(await whole.arrayBuffer());
      const without = new Headers(whole.headers);
      without.delete("content-length");

      const answers = [
        await door.door.file(
          new Request(place.url, {
            method: "POST",
            headers: without,
            body: new Blob([bytes]).stream(),
          }),
        ),
        await door.door.file(await posted(place.url, form(), { "content-length": "10000000" })),
        await door.door.file(
          await posted(place.url, form(), { "content-type": "application/json" }),
        ),
        await door.door.file(new Request(place.url)),
      ];

      expect(answers.map(({ status }) => status)).toEqual([411, 413, 415, 405]);
      expect(door.store.received).toEqual([]);
      expect((await door.door.file(await posted(place.url, form()))).status).toBe(200);
    });

    test("a run past the time limit is given up on: the write's outcome is unknown, and its retry is refused", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      const { place, form } = await minted(program, door, STALLS);
      const request = await posted(place.url, form());
      jest.useFakeTimers();
      try {
        const answering = door.door.file(request);
        await reached(door.store.stalled.promise);
        jest.advanceTimersByTime(OPERATION_TIME_LIMIT.pipe(Duration.toMillis));
        const answer = await json(await answering);

        expect(answer).toEqual({ status: 500, body: { error: copy.writeTimedOut } });
        expect(door.events).toEqual([
          { kind: "write", operation: program.upload, ...person, outcome: "unknown" },
        ]);
      } finally {
        jest.useRealTimers();
      }
      expect((await door.door.file(await posted(place.url, form()))).status).toBe(409);
    });

    test("an upload whose bytes do not arrive in time is given up on, spent, and runs nothing", async () => {
      using provider = await identityProvider();
      const claims = memoryClaims();
      const door = filesDoor(program, provider, { claims });
      const { place, form } = await minted(program, door);
      const whole = await posted(place.url, form());
      const bytes = new Uint8Array(await whole.arrayBuffer());
      const trickling = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 40));
        },
      });
      jest.useFakeTimers();
      try {
        const answering = door.door.file(
          new Request(place.url, { method: "POST", headers: whole.headers, body: trickling }),
        );
        await reached(claims.claimed);
        jest.advanceTimersByTime(RECEIVE_TIME_LIMIT.pipe(Duration.toMillis));

        expect(await json(await answering)).toEqual({
          status: 408,
          body: { error: `${copy.receiveTimedOut} ${copy.uploadSpent}` },
        });
      } finally {
        jest.useRealTimers();
      }
      expect(door.store.received).toEqual([]);
      expect(door.events).toEqual([]);
    });

    test("a declared file longer than files.maxBytes, or a file the operation does not declare, is a failure", async () => {
      using provider = await identityProvider();
      const door = filesDoor(program, provider);
      door.store.saved.set(7000, {
        orderId: 1001,
        scan: new File([new Uint8Array(MAX_BYTES + 1)], "groot.pdf"),
        photos: [],
      });
      door.store.saved.set(7001, { orderId: 1001, scan: files().scan, photos: [] });
      const client = await door.client();
      const link = await downloadLink(client, program.scan, program.scanInput(7000));
      const raw = await client.callTool({
        name: "read",
        arguments: { name: program.raw, input: program.scanInput(7001) },
      });
      await client.close();

      const long = await json(await door.door.file(new Request(link.url)));

      expect(long).toEqual({ status: 500, body: { error: copy.internalError } });
      expect(raw.isError).toBe(true);
      expect(raw.content).toEqual([{ type: "text", text: copy.internalError }]);
      expect(
        door.events.map((event) => [
          event.kind,
          event.operation,
          "outcome" in event ? event.outcome : null,
        ]),
      ).toEqual([
        ["failure", program.raw, null],
        ["read", program.raw, "failure"],
        ["failure", program.scan, null],
        ["read", program.scan, "failure"],
      ]);
    });
  });
}

/**
 * Waits at a latch the door's own seam opens, then lets the door's promises
 * settle, without moving time: the point a fake-timed case moves the clock
 * from, once the door's time limit is set.
 */
async function reached(latch: Promise<void>) {
  await latch;
  for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
}

describe("a sealed call judged by the catalogue that runs now", () => {
  /** A catalogue whose `documents.upload` is now `kind` and takes `properties`; its runs count into `ran`. */
  const changed =
    (kind: Kind, properties: JsonObject, ran: string[]) => (): Catalogue<WarehouseActor> =>
      catalogue(
        [
          {
            name: "documents.upload",
            area: "documents",
            kind,
            description: "Bewaart de pakbon van een order.",
            written: true,
            destructive: false,
            idempotent: false,
            input: { schema: { type: "object", properties } },
            omittedInput: {},
            output: undefined,
            run: async () => {
              ran.push("documents.upload");
              return { value: null };
            },
          },
        ],
        [],
      );
  const FILE = { type: "string", format: "binary" };

  test("an operation now of another kind, carrying no file, or without a sealed key runs nothing", async () => {
    using provider = await identityProvider();
    const minting = filesDoor(warehouseProgram, provider);
    const { place, form } = await minted(warehouseProgram, minting, "voorzichtig");
    const ran: string[] = [];
    const now = (kind: Kind, properties: JsonObject) =>
      filesDoor({ ...warehouseProgram, catalogue: changed(kind, properties, ran) }, provider, {
        claims: minting.claims,
      });

    const answers = [
      await json(
        await now("read", { orderId: { type: "integer" } }).door.file(
          await posted(place.url, form()),
        ),
      ),
      await json(
        await now("write", { orderId: { type: "integer" }, note: { type: "string" } }).door.file(
          await posted(place.url, form()),
        ),
      ),
      await json(
        await now("write", {
          orderId: { type: "integer" },
          scan: FILE,
          photos: { type: "array", items: FILE },
        }).door.file(await posted(place.url, form())),
      ),
    ];

    expect(answers).toEqual([
      { status: 409, body: { error: copy.operationChanged } },
      { status: 409, body: { error: copy.operationChanged } },
      {
        status: 422,
        body: {
          error: copy.strayKeys([
            { at: "input", unknown: ["note"], allowed: ["orderId", "scan", "photos"] },
          ]),
          details: [{ at: "input", unknown: ["note"], allowed: ["orderId", "scan", "photos"] }],
        },
      },
    ]);
    expect(ran).toEqual([]);
    // Refused before its claim, the place is still the person's on the door it was made for.
    expect((await minting.door.file(await posted(place.url, form()))).status).toBe(200);
  });
});

describe("an Elysia route's form beside a file", () => {
  test("a null is left out, as the route reads no value, and a number or a boolean for a text field comes as its text", async () => {
    // Differential: what the route makes of a browser's form of the same
    // fields, which sends nothing for no value, and of the same null as JSON.
    const bodies: unknown[] = [];
    const fields = {
      note: t.Optional(t.String()),
      memo: t.Optional(t.Nullable(t.String())),
      title: t.String(),
      urgent: t.String(),
    };
    const notes = () =>
      new Elysia({ prefix: "/api/v1/notes" })
        .post(
          "/",
          ({ body: { scan, ...text } }) => {
            bodies.push(text);
            return { kept: scan.name };
          },
          { body: t.Object({ ...fields, scan: t.File() }) },
        )
        .post("/plain", ({ body }) => bodies.push(body), { body: t.Object(fields) });
    using provider = await identityProvider();
    const door = filesDoor(
      { ...apiProgram, catalogue: () => fromElysia(notes(), { credential, mount: "/api/v1" }) },
      provider,
    );
    const { scan } = files();
    const client = await door.client();
    const place = await uploadPlace(client, "notes.post", {
      body: { note: null, memo: null, title: 5, urgent: true, scan: await descriptorOf(scan) },
    });
    await client.close();
    const browser = new FormData();
    browser.append("title", "5");
    browser.append("urgent", "true");
    browser.append("scan", scan);

    const fromDoor = await door.door.file(await posted(place.url, formOf([["body.scan", scan]])));
    const fromBrowser = await notes().handle(
      new Request("https://api.example/api/v1/notes", { method: "POST", body: browser }),
    );
    const asJson = await notes().handle(
      new Request("https://api.example/api/v1/notes/plain", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ memo: null, title: "5", urgent: "true" }),
      }),
    );

    expect([fromDoor.status, fromBrowser.status, asJson.status]).toEqual([200, 200, 200]);
    expect(bodies).toEqual([
      { title: "5", urgent: "true" },
      { title: "5", urgent: "true" },
      { memo: null, title: "5", urgent: "true" },
    ]);
  });
});
