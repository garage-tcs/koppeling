import { Data, Duration, Effect } from "effect";

import type { Admitted, PersonUnreachable } from "./admission";
import { bytesOf, counted } from "./bytes";
import type { Kind } from "./catalogue";
import { copy } from "./copy";
import { attachment } from "./disposition";
import { personOf, type Report } from "./events";
import { filled, partsOf, type Files, type Part, type Takes } from "./files";
import type { Json } from "./json";
import { READ, runOnce, verdict, WRITE, type FileCarriage, type Ran, type SizedFile } from "./run";
import type { Sealed } from "./seal";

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
  readonly carriage: FileCarriage;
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
  const prefix = `${new URL(door.carriage.url).pathname.replace(/\/+$/, "")}/`;

  const use = (request: Request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname;
      const seal = path.startsWith(prefix) ? path.slice(prefix.length) : "";
      if (seal === "" || seal.includes("/")) {
        return yield* new Refusal({ status: 404, sentence: copy.sealInvalid });
      }
      const sealed = yield* door.carriage.seals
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
      const { actor, operation, input: given, files } = yield* judged(sealed);
      const runner = { actor, report: door.report };
      const person = { operation: operation.name, ...personOf(sealed.claims) };
      if (files.carries === "answers") {
        const ran = yield* runOnce(runner, operation, given, READ, {
          heldBytes: door.carriage.maxBytes,
        });
        yield* door.report({ kind: "read", ...person, outcome: ran.outcome });
        if (ran.outcome !== "value") return answered(ran);
        return download(ran.value, (cause) =>
          Effect.runFork(door.report({ kind: "failure", operation: operation.name, cause })),
        );
      }
      const input = yield* received(request, sealed, given, files);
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
   * The sealed call judged now: its person admitted again, and the call
   * judged by the catalogue that runs as an MCP call with that token would be
   * (`verdict`), its operation still carrying files as the sealed kind does.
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
      const said = verdict(admitted.directory, sealed.kind, sealed.operation, sealed.input);
      switch (said.verdict) {
        case "unknown":
          return yield* new Refusal({ status: 404, sentence: said.sentence });
        case "awaits":
          return yield* new Refusal({ status: 403, sentence: copy.scopeAwaited(said.scopes) });
        case "otherKind":
          return yield* new Refusal({ status: 409, sentence: copy.operationChanged });
        case "strays": {
          if (carried(said.operation.files, sealed.kind) === undefined) {
            return yield* new Refusal({ status: 409, sentence: copy.operationChanged });
          }
          return yield* new Refusal({
            status: 422,
            sentence: said.sentence,
            details: said.details,
          });
        }
        case "runs": {
          const files = carried(said.operation.files, sealed.kind);
          if (files === undefined) {
            return yield* new Refusal({ status: 409, sentence: copy.operationChanged });
          }
          return { actor: admitted.actor, operation: said.operation, input: said.input, files };
        }
      }
    });

  /**
   * An upload's files, received and checked, in the sealed input: the request
   * is checked to be a form no longer than the sealed files with their parts,
   * then the place is claimed, then the body is read, counted and bounded in
   * time, and its parts must be exactly the sealed ones, byte for byte.
   */
  const received = (request: Request, sealed: Sealed, given: Json | undefined, files: Takes) =>
    Effect.gen(function* () {
      const read = partsOf(files, given);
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
        try: async () => door.carriage.claim(sealed.id, sealed.expires),
        catch: (cause) =>
          new HostFailed({ operation: sealed.operation, cause, sentence: copy.claimUnreachable }),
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
      return filled(files, given, arrived.files);
    });

  return (request) => Effect.runPromise(use(request));
}

/**
 * The operation's files if it still carries them as a call of `kind` does:
 * a write takes them, a read answers one.
 */
function carried(
  files: Files,
  kind: Kind,
): Exclude<Files, { readonly carries: "none" }> | undefined {
  const carries = kind === "write" ? "takes" : "answers";
  return files.carries === carries ? files : undefined;
}

/**
 * The body's bytes, read until `signal` aborts: exactly `length` of them, or
 * undefined where the body is longer or shorter than that, reading no further
 * than the chunk that passes it.
 */
async function bodyOf(
  request: Request,
  length: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (request.body === null) return length === 0 ? new Uint8Array(0) : undefined;
  const bytes = await bytesOf(request.body, signal, length);
  return bytes?.length === length ? bytes : undefined;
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
  | { readonly files: readonly { readonly part: Part; readonly file: File }[] }
  | { readonly problems: readonly string[] }
> {
  const sealed = new Map(parts.map((part) => [part.part, part]));
  const given = new Map<string, (string | File)[]>();
  for (const [name, value] of entries) given.set(name, [...(given.get(name) ?? []), value]);
  const problems: string[] = [];
  const files: { part: Part; file: File }[] = [];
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
        part,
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

/**
 * A file a read answered, as a download: its bytes as they come, exactly its
 * length of them or a body that fails, which `failed` hears of; as an
 * attachment, never rendered on the host's origin. `no-transform` because
 * Cloudflare otherwise rewrites the e-mail addresses an HTML file shows to
 * "[email protected]", which only its own script on its own site turns back.
 */
function download(file: SizedFile, failed: (cause: unknown) => void): Response {
  return new Response(counted(file.bytes, file.size, failed), {
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "Content-Length": String(file.size),
      "Content-Disposition": attachment(file.name),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "no-store, no-transform",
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
