import { Data, Duration, Effect } from "effect";

import type { Admitted, PersonUnreachable } from "./admission";
import type { Operation } from "./catalogue";
import { strayKeys } from "./closed";
import { copy } from "./copy";
import { attachment } from "./disposition";
import { personOf, type Report } from "./events";
import { filled, partsOf, type Part } from "./files";
import type { Json } from "./json";
import { READ, runOnce, unknownOperation, WRITE, type Ran } from "./run";
import type { Sealed, Seals } from "./seal";

/** What the host passes to let its door carry files. */
export interface FilesOptions {
  /** Where the host mounts `door.file`: each upload place and download link is this URL, a `/`, and a seal. */
  readonly url: string;
  /** The secret every seal's key is derived from: at least 32 bytes, shared by every serving slot. */
  readonly secret: string;
  /** The most bytes the host holds in memory for one call: one upload's files together, or one file answered. */
  readonly maxBytes: number;
  /**
   * Claims an upload place's id, once: `true` the first time an id is seen,
   * `false` ever after, on whichever instance; `expires` is when the id may
   * be forgotten. A host backs it with its own database, such as an insert a
   * unique key refuses the second time.
   */
  readonly claim: (id: string, expires: Date) => boolean | Promise<boolean>;
}

/**
 * How long an upload's body may take to arrive once the door starts reading
 * it, apart from the run's own limit: a client that trickles its bytes would
 * otherwise hold the request, and the memory it fills, open without end.
 */
export const RECEIVE_TIME_LIMIT = Duration.seconds(120);

/**
 * What one multipart part may take beyond its file's bytes: its boundary line
 * (at most 70 characters by RFC 2046, with its dashes and line break), its
 * `Content-Disposition` naming the part and a file name of up to 255 bytes
 * percent-encoded (about 900 bytes), its `Content-Type` (at most 127 + 127
 * characters by RFC 6838) and its line breaks, which come to about 1,300
 * bytes, and the closing boundary once; rounded up for a client's extra
 * headers.
 */
export const PART_ALLOWANCE = 2_048;

/** The door refused a use of a link: its status, sentence and anything beside them. */
class Refusal extends Data.TaggedError("Refusal")<{
  readonly status: number;
  readonly sentence: string;
  readonly details?: Json;
  readonly headers?: { readonly [name: string]: string };
}> {}

/** The host's `actorFor`, `allows` or `claim` failed: reported, and answered with the door's sentence. */
class HostFailed extends Data.TaggedError("HostFailed")<{
  readonly operation: string | null;
  readonly cause: unknown;
  readonly sentence: string;
}> {}

/** A refusal after the upload place was claimed: it says the place is spent. */
const spent = (status: number, sentence: string, details?: Json) =>
  new Refusal({
    status,
    sentence: `${sentence} ${copy.uploadSpent}`,
    ...(details === undefined ? {} : { details }),
  });

interface FileDoor<Actor> {
  readonly files: FilesOptions;
  readonly seals: Seals;
  readonly report: Report;
  readonly admit: (claims: Sealed["claims"]) => Effect.Effect<Admitted<Actor>, PersonUnreachable>;
}

/**
 * `door.file`: a GET of a download link runs its read and answers the file,
 * each time until the link expires; a POST to an upload place receives its
 * files and runs its write, once ever. Before either reads a body or runs
 * anything, the person the seal names is admitted again, as an MCP call with
 * their token would be now, and the sealed call is judged again by the
 * catalogue that runs.
 */
export function fileDoor<Actor>(door: FileDoor<Actor>): (request: Request) => Promise<Response> {
  const prefix = `${new URL(door.files.url).pathname.replace(/\/+$/, "")}/`;

  const use = (request: Request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname;
      const seal = path.startsWith(prefix) ? path.slice(prefix.length) : "";
      if (seal === "" || seal.includes("/")) {
        return yield* new Refusal({ status: 404, sentence: copy.sealInvalid });
      }
      const sealed = yield* door.seals
        .open(seal)
        .pipe(
          Effect.mapError(({ expired }) =>
            expired
              ? new Refusal({ status: 410, sentence: copy.sealExpired })
              : new Refusal({ status: 404, sentence: copy.sealInvalid }),
          ),
        );
      const method = sealed.kind === "write" ? "POST" : "GET";
      if (request.method !== method) {
        return yield* new Refusal({
          status: 405,
          sentence: copy.wrongMethod(method),
          headers: { Allow: method },
        });
      }
      const { actor, operation } = yield* judged(sealed);
      const runner = { actor, report: door.report };
      const person = { operation: operation.name, ...personOf(sealed.claims) };
      if (sealed.kind === "read") {
        const ran = yield* runOnce(runner, operation, sealed.input, READ, {
          fileBytes: door.files.maxBytes,
        });
        yield* door.report({ kind: "read", ...person, outcome: ran.outcome });
        return ran.outcome === "value" ? download(ran.value) : answered(ran);
      }
      const input = yield* received(request, sealed, operation);
      const ran = yield* runOnce(runner, operation, input, WRITE, { json: true });
      yield* door.report({ kind: "write", ...person, outcome: ran.outcome });
      return ran.outcome === "value" ? Response.json({ result: ran.value }) : answered(ran);
    }).pipe(
      Effect.catchTags({
        Refusal: ({ status, sentence, details, headers }) =>
          Effect.succeed(
            Response.json(
              { error: sentence, ...(details === undefined ? {} : { details }) },
              { status, ...(headers === undefined ? {} : { headers }) },
            ),
          ),
        HostFailed: ({ operation, cause, sentence }) =>
          door
            .report({ kind: "failure", operation, cause })
            .pipe(Effect.as(Response.json({ error: sentence }, { status: 503 }))),
      }),
    );

  /**
   * The sealed call judged now: its person admitted again, and its operation
   * offered to them with the sealed kind, carrying files as it did, and the
   * sealed input free of keys it does not name.
   */
  const judged = (sealed: Sealed) =>
    Effect.gen(function* () {
      const admitted = yield* door
        .admit(sealed.claims)
        .pipe(
          Effect.mapError(
            ({ cause }) =>
              new HostFailed({ operation: null, cause, sentence: copy.personUnreachable }),
          ),
        );
      if ("refusal" in admitted) {
        return yield* new Refusal({ status: 403, sentence: admitted.refusal });
      }
      if ("signIn" in admitted) {
        return yield* new Refusal({ status: 403, sentence: admitted.signIn });
      }
      const offered = admitted.directory.byName.get(sealed.operation);
      if (offered === undefined) {
        return yield* new Refusal({
          status: 404,
          sentence: unknownOperation(admitted.directory, sealed.operation).text,
        });
      }
      const { operation, awaits } = offered;
      if (awaits.length > 0) {
        return yield* new Refusal({ status: 403, sentence: copy.scopeAwaited(awaits) });
      }
      const carries =
        sealed.kind === "write" ? operation.files.takes.length > 0 : operation.files.answers;
      if (operation.kind !== sealed.kind || !carries) {
        return yield* new Refusal({ status: 409, sentence: copy.operationChanged });
      }
      const strays = strayKeys(operation.input, sealed.input);
      if (strays.length > 0) {
        return yield* new Refusal({
          status: 422,
          sentence: copy.strayKeys(strays),
          details: strays.map(({ at, unknown, allowed }) => ({ at, unknown, allowed })),
        });
      }
      return { actor: admitted.actor, operation };
    });

  /**
   * An upload's files, received and checked, in the sealed input: the request
   * is checked to be a form no longer than the sealed files with their parts,
   * then the place is claimed, then the body is read, counted and bounded in
   * time, and its parts must be exactly the sealed ones, byte for byte.
   */
  const received = (request: Request, sealed: Sealed, operation: Operation<Actor>) =>
    Effect.gen(function* () {
      const read = partsOf(operation.files.takes, sealed.input);
      if ("refusal" in read || read.parts.length === 0) {
        return yield* new Refusal({ status: 409, sentence: copy.operationChanged });
      }
      const { parts } = read;
      const type = request.headers.get("content-type") ?? "";
      if (!/^multipart\/form-data\s*;/i.test(type)) {
        return yield* new Refusal({ status: 415, sentence: copy.notMultipart });
      }
      const declared = request.headers.get("content-length") ?? "";
      if (!/^\d+$/.test(declared)) {
        return yield* new Refusal({ status: 411, sentence: copy.lengthRequired });
      }
      const length = Number(declared);
      const bound = parts.reduce((sum, { size }) => sum + size + PART_ALLOWANCE, 0);
      if (length > bound) {
        return yield* new Refusal({ status: 413, sentence: copy.uploadTooLarge(bound) });
      }
      const first = yield* Effect.tryPromise({
        try: async () => door.files.claim(sealed.id, sealed.expires),
        catch: (cause) =>
          new HostFailed({ operation: operation.name, cause, sentence: copy.claimUnreachable }),
      });
      if (!first) return yield* new Refusal({ status: 409, sentence: copy.alreadyUsed });
      const bytes = yield* Effect.tryPromise({
        try: (signal) => bodyOf(request, length, signal),
        catch: () => spent(400, copy.uploadUnreadable),
      }).pipe(
        Effect.timeoutFail({
          duration: RECEIVE_TIME_LIMIT,
          onTimeout: () => spent(408, copy.receiveTimedOut),
        }),
      );
      if (bytes === undefined) return yield* spent(400, copy.bodyNotLength);
      const form = yield* Effect.tryPromise({
        try: () => new Response(bytes, { headers: { "content-type": type } }).formData(),
        catch: () => spent(400, copy.bodyUnparsable),
      });
      const entries: [string, string | File][] = [];
      form.forEach((value, name) => entries.push([name, value]));
      const arrived = yield* Effect.promise(() => matched(entries, parts));
      if ("problems" in arrived) {
        return yield* spent(
          400,
          copy.partsMismatch(
            parts.map(({ part }) => part),
            arrived.problems,
          ),
        );
      }
      return filled(sealed.input, arrived.files);
    });

  return (request) => Effect.runPromise(use(request));
}

/**
 * The body's bytes, read until `signal` aborts: exactly `length` of them, or
 * undefined where the body is longer or shorter than that, reading no further
 * than one byte past it.
 */
async function bodyOf(
  request: Request,
  length: number,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  const reader = request.body?.getReader();
  if (reader === undefined) return length === 0 ? new Uint8Array(0) : undefined;
  const cancel = () => void reader.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(length);
  let at = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const part: unknown = chunk.value;
      if (!(part instanceof Uint8Array))
        throw new TypeError("A request body chunk that is no bytes");
      if (at + part.length > length) {
        await reader.cancel();
        return undefined;
      }
      bytes.set(part, at);
      at += part.length;
    }
    return at === length ? bytes : undefined;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * The files of a form's `entries`, one per sealed part, each carrying the name and type
 * the agent sealed; or what keeps the form's parts from being exactly the
 * sealed ones: a part added, missing, twice, not a file, or of another
 * length or SHA-256. The parts' own file names and types are not read.
 */
async function matched(
  entries: readonly (readonly [string, string | File])[],
  parts: readonly Part[],
): Promise<
  | { readonly files: readonly { readonly at: Part["at"]; readonly file: File }[] }
  | { readonly problems: readonly string[] }
> {
  const sealed = new Map(parts.map((part) => [part.part, part]));
  const given = new Map<string, (string | File)[]>();
  for (const [name, value] of entries) given.set(name, [...(given.get(name) ?? []), value]);
  const problems: string[] = [];
  const files: { at: Part["at"]; file: File }[] = [];
  for (const [name, values] of given) {
    const part = sealed.get(name);
    const [value] = values;
    if (part === undefined) problems.push(copy.partUnknown(name));
    else if (values.length > 1) problems.push(copy.partTwice(name));
    else if (!(value instanceof File)) problems.push(copy.partNotFile(name));
    else if (value.size !== part.size) problems.push(copy.partSize(name, value.size, part.size));
    else if ((await sha256(value)) !== part.sha256) problems.push(copy.partSha(name));
    else {
      files.push({
        at: part.at,
        file: new File([value], part.name, { type: part.type ?? "application/octet-stream" }),
      });
    }
  }
  for (const part of parts) if (!given.has(part.part)) problems.push(copy.partMissing(part.part));
  return problems.length > 0 ? { problems } : { files };
}

async function sha256(file: File): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A file a read answered, as a download: whole, as an attachment, never rendered on the host's origin. */
function download(file: File): Response {
  return new Response(file, {
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "Content-Length": String(file.size),
      "Content-Disposition": attachment(file.name),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "no-store",
    },
  });
}

/** A run that did not answer: the program's refusal as 422, the door's own sentence as 500. */
function answered(
  ran: Exclude<Ran<unknown, "failure" | "unknown">, { readonly outcome: "value" }>,
) {
  return ran.outcome === "refusal"
    ? Response.json(
        { error: ran.refusal, ...(ran.details === undefined ? {} : { details: ran.details }) },
        { status: 422 },
      )
    : Response.json({ error: ran.sentence }, { status: 500 });
}
