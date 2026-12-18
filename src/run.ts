import { Data, Duration, Effect } from "effect";
import type { JWTPayload } from "jose";

import { refusal, type Answer } from "./answer";
import { bytesOf } from "./bytes";
import type { AnsweredFile, Kind, Operation, Outcome } from "./catalogue";
import { strayKeys } from "./closed";
import { copy } from "./copy";
import { neighbours, type Directory } from "./directory";
import type { FilesOptions } from "./door";
import { personOf, type Report } from "./events";
import { partsOf, type Input, type Part } from "./files";
import type { Json, JsonObject } from "./json";
import { pageKey, paged, type Pages, type Produced } from "./pages";
import type { Seals } from "./seal";

/**
 * How long one operation may take before the door gives up on it. A program
 * that streams (an event stream) or hangs would otherwise hold the call, and
 * the agent waiting on it, open without end.
 */
export const OPERATION_TIME_LIMIT = Duration.seconds(60);

/** One request's person and what the door answers through. */
export interface Session<Actor> {
  readonly directory: Directory<Actor>;
  readonly actor: Actor;
  readonly claims: JWTPayload;
  readonly report: Report;
  /** The door's long answers, kept for their next pages. */
  readonly pages: Pages;
  /** Where the door's host passed `files`: how the door carries them. */
  readonly files?: FileCarriage;
}

/** How a door carries files: the host's `files`, checked at boot, and the seals made with its secret. */
export interface FileCarriage extends Omit<FilesOptions, "secret"> {
  readonly seals: Seals;
}

/** The refusal for a name no operation has: the names it most likely meant, or the areas. */
export function unknownOperation(directory: Directory<never>, name: string): Answer {
  const near = neighbours(directory, name);
  return refusal(
    near.length > 0
      ? copy.unknownOperation(name, near)
      : copy.unknownOperationArea(name, [...directory.areas.keys()]),
  );
}

/**
 * What a run that reached the program and then failed or was late came to,
 * decided once per kind: a write's program may have made its change; a read
 * changed nothing.
 */
export interface Stakes<Uncertain extends "failure" | "unknown"> {
  readonly uncertain: Uncertain;
  /** The sentence for a program that was reached and then failed. */
  readonly failedOnceReached: string;
  readonly timedOut: string;
}

export const READ: Stakes<"failure"> = {
  uncertain: "failure",
  failedOnceReached: copy.internalError,
  timedOut: copy.readTimedOut,
};

export const WRITE: Stakes<"unknown"> = {
  uncertain: "unknown",
  failedOnceReached: copy.writeUncertain,
  timedOut: copy.writeTimedOut,
};

/** What one run came to: its answer, the program's refusal, or the door's own sentence. */
export type Ran<A, Uncertain extends "failure" | "unknown"> =
  | { readonly outcome: "value"; readonly value: A }
  | { readonly outcome: "refusal"; readonly refusal: string; readonly details?: Json }
  | { readonly outcome: "failure" | Uncertain; readonly sentence: string };

/** Who a run is for, and what it reports to. */
export interface Runner<Actor> {
  readonly actor: Actor;
  readonly report: Report;
}

class NotReached extends Data.TaggedError("NotReached")<{ readonly cause: unknown }> {}
class TimedOut extends Data.TaggedError("TimedOut") {}

/** A run that reached the program and then failed: what it threw, or what it answered wrongly. */
class FailedOnceReached extends Data.TaggedError("FailedOnceReached")<{
  readonly cause: unknown;
}> {}

/**
 * Runs `operation` once, as `runner`'s actor, settled as `stakes` says a run
 * of its kind settles, and expecting its answer as JSON, or as a file. A file
 * with its length comes back with its bytes unread; one without it is read
 * into memory to learn its length, and past `heldBytes` bytes is a failure. A
 * failure, or an answer of the other kind, which the operation did not
 * declare, is reported and comes back as the door's own sentence, so a
 * database's words never reach the person. A run is given up on once it is
 * past {@link OPERATION_TIME_LIMIT} before the program answered, or, for a
 * file without its length, before its bytes were read.
 */
export function runOnce<Actor, Uncertain extends "failure" | "unknown">(
  runner: Runner<Actor>,
  operation: Operation<Actor>,
  input: Input | undefined,
  stakes: Stakes<Uncertain>,
  expects: { readonly json: true },
): Effect.Effect<Ran<Json, Uncertain>>;
export function runOnce<Actor, Uncertain extends "failure" | "unknown">(
  runner: Runner<Actor>,
  operation: Operation<Actor>,
  input: Input | undefined,
  stakes: Stakes<Uncertain>,
  expects: { readonly heldBytes: number },
): Effect.Effect<Ran<SizedFile, Uncertain>>;
export function runOnce<Actor, Uncertain extends "failure" | "unknown">(
  runner: Runner<Actor>,
  operation: Operation<Actor>,
  input: Input | undefined,
  stakes: Stakes<Uncertain>,
  expects: { readonly json: true } | { readonly heldBytes: number },
): Effect.Effect<Ran<Json | SizedFile, Uncertain>> {
  const failed = (cause: unknown, reached: boolean) =>
    runner
      .report({ kind: "failure", operation: operation.name, cause })
      .pipe(
        Effect.as<Ran<Json | SizedFile, Uncertain>>(
          reached
            ? { outcome: stakes.uncertain, sentence: stakes.failedOnceReached }
            : { outcome: "failure", sentence: copy.internalError },
        ),
      );
  const answered = (outcome: Outcome) => {
    if ("refusal" in outcome) {
      return Effect.succeed<Ran<Json | SizedFile, Uncertain>>({
        outcome: "refusal",
        refusal: outcome.refusal,
        ...(outcome.details === undefined ? {} : { details: outcome.details }),
      });
    }
    if ("failed" in outcome) return Effect.fail(new FailedOnceReached({ cause: outcome.failed }));
    if ("value" in outcome) {
      return "json" in expects
        ? Effect.succeed<Ran<Json | SizedFile, Uncertain>>({
            outcome: "value",
            value: outcome.value,
          })
        : Effect.fail(
            new FailedOnceReached({
              cause: new Error("declares a file as its output and answered JSON"),
            }),
          );
    }
    if ("json" in expects) {
      return discarded(outcome.file, "answered a file, which it does not declare as its output");
    }
    return sized(outcome.file, expects.heldBytes).pipe(
      Effect.map((file): Ran<Json | SizedFile, Uncertain> => ({ outcome: "value", value: file })),
    );
  };
  return Effect.tryPromise({
    try: (signal) => operation.run(runner.actor, input, signal),
    catch: (cause) => new NotReached({ cause }),
  }).pipe(
    Effect.flatMap(answered),
    Effect.timeoutFail({ duration: OPERATION_TIME_LIMIT, onTimeout: () => new TimedOut() }),
    Effect.catchTags({
      NotReached: ({ cause }) => failed(cause, false),
      FailedOnceReached: ({ cause }) => failed(cause, true),
      TimedOut: () =>
        Effect.succeed<Ran<Json | SizedFile, Uncertain>>({
          outcome: stakes.uncertain,
          sentence: stakes.timedOut,
        }),
    }),
  );
}

/** A file a read answered, with its length in bytes: what the door sends as a download. */
export interface SizedFile extends AnsweredFile {
  readonly size: number;
}

/**
 * `file` with its length: as it came where the program gave one, its bytes
 * unread; read whole until the run is given up on where it gave none, no
 * further than `most`, since the door holds such a file to learn its length.
 * A length past `most`, or one that is no whole number of bytes, is a failure.
 */
function sized(file: AnsweredFile, most: number): Effect.Effect<SizedFile, FailedOnceReached> {
  const { size } = file;
  if (size === undefined) {
    return Effect.tryPromise({
      try: (signal) => bytesOf(file.bytes, signal, most),
      catch: (cause) => new FailedOnceReached({ cause }),
    }).pipe(
      Effect.flatMap((bytes) =>
        bytes === undefined
          ? Effect.fail(
              new FailedOnceReached({
                cause: new Error(
                  `answered a file without its length, longer than files.maxBytes, ${most} bytes`,
                ),
              }),
            )
          : Effect.succeed({
              name: file.name,
              type: file.type,
              size: bytes.length,
              bytes: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(bytes);
                  controller.close();
                },
              }),
            }),
      ),
    );
  }
  if (Number.isSafeInteger(size) && size >= 0) return Effect.succeed({ ...file, size });
  return discarded(file, `answered a file whose size is ${size}, no whole number of bytes`);
}

/** A failure for a file the door will not send, its stream cancelled so the program stops making it. */
function discarded(file: AnsweredFile, why: string) {
  return Effect.promise(() => file.bytes.cancel()).pipe(
    Effect.zipRight(Effect.fail(new FailedOnceReached({ cause: new Error(why) }))),
  );
}

/**
 * What the catalogue that runs now says of a call of the named operation
 * through the tool of `kind`: why it may not run (no such operation for the
 * person, a scope their login awaits, another kind, keys its input does not
 * name), or the operation and the input it runs with, an omitted input as
 * its `omittedInput`. An MCP call and a use of a seal are both judged here.
 */
export type Verdict<Actor> =
  | { readonly verdict: "unknown"; readonly sentence: string }
  | { readonly verdict: "awaits"; readonly scopes: readonly string[] }
  | { readonly verdict: "otherKind"; readonly kind: Kind }
  | {
      readonly verdict: "strays";
      readonly operation: Operation<Actor>;
      readonly sentence: string;
      readonly details: Json;
    }
  | {
      readonly verdict: "runs";
      readonly operation: Operation<Actor>;
      readonly input: Json | undefined;
    };

export function verdict<Actor>(
  directory: Directory<Actor>,
  kind: Kind,
  name: string,
  given: Json | undefined,
): Verdict<Actor> {
  const offered = directory.byName.get(name);
  if (offered === undefined) {
    return { verdict: "unknown", sentence: unknownOperation(directory, name).text };
  }
  const { operation, awaits } = offered;
  if (awaits.length > 0) return { verdict: "awaits", scopes: awaits };
  if (operation.kind !== kind) return { verdict: "otherKind", kind: operation.kind };
  const input = given === undefined ? operation.omittedInput : given;
  const strays = strayKeys(operation.input, input);
  if (strays.length > 0) {
    return {
      verdict: "strays",
      operation,
      sentence: copy.strayKeys(strays),
      details: strays.map(({ at, unknown, allowed }) => ({ at, unknown, allowed })),
    };
  }
  return { verdict: "runs", operation, input };
}

/**
 * Runs the named operation once, as the session's person, through the tool
 * of its kind: a read through `read`, a write through `write`. The program's
 * refusal comes back as a tool error carrying its sentence. An operation the
 * person may run only once their login carries a scope is refused before
 * anything runs: the second layer behind the door's HTTP 403, which answers
 * such a call before it reaches here. An omitted input runs as the
 * operation's `omittedInput`. A failure is reported and
 * answered with the door's own sentence, so a database's words never reach
 * the person; for a write that reached the program, that sentence says the
 * change may have been made. Every run leaves one event of its kind: a
 * read event or a write event.
 *
 * A read's answer longer than a page comes in pages, `vervolg` naming the
 * next (`paged`); a write's comes whole, since a write is never run again.
 *
 * A call that carries a file runs nothing and reports nothing here: it is
 * answered with where its bytes go or come from (`minted`).
 */
export function call<Actor>(
  session: Session<Actor>,
  tool: Kind,
  name: string,
  given: Json | undefined,
  vervolg?: string,
): Effect.Effect<Answer> {
  const judged = verdict(session.directory, tool, name, given);
  if (judged.verdict !== "runs") return refused(session, tool, name, judged);
  const { operation, input } = judged;
  const person = { operation: name, ...personOf(session.claims) };
  const { files } = operation;
  if (files.carries === "answers") return minted(session, operation, input, []);
  if (files.carries === "takes") {
    // A write whose input names no file by its descriptor has no bytes to
    // carry, so it runs as any write does.
    const carried = partsOf(files, input);
    if ("refusal" in carried) return Effect.succeed(refusal(carried.refusal));
    if (carried.parts.length > 0) return minted(session, operation, input, carried.parts);
  }
  if (tool === "write") {
    return runOnce(session, operation, input, WRITE, JSON_ANSWER).pipe(
      Effect.tap(({ outcome }) => session.report({ kind: "write", ...person, outcome })),
      Effect.map((ran) => {
        const produced = producedOf(ran);
        return "final" in produced ? produced.final : produced.fitting;
      }),
    );
  }
  return paged(
    session.pages,
    pageKey(String(session.claims.sub), "read", name, input),
    vervolg,
    runOnce(session, operation, input, READ, JSON_ANSWER).pipe(
      Effect.tap(({ outcome }) => session.report({ kind: "read", ...person, outcome })),
      Effect.map(producedOf),
    ),
  );
}

const JSON_ANSWER = { json: true } as const;

/** A call the verdict refuses, answered as a tool error; one with stray keys reports a failure of its kind. */
function refused<Actor>(
  session: Session<Actor>,
  tool: Kind,
  name: string,
  judged: Exclude<Verdict<Actor>, { readonly verdict: "runs" }>,
): Effect.Effect<Answer> {
  switch (judged.verdict) {
    case "unknown":
      return Effect.succeed(refusal(judged.sentence));
    case "awaits":
      return Effect.succeed(refusal(copy.scopeAwaited(judged.scopes)));
    case "otherKind":
      return Effect.succeed(refusal(copy.wrongTool(name, judged.kind)));
    case "strays":
      return session
        .report({ kind: tool, operation: name, ...personOf(session.claims), outcome: "failure" })
        .pipe(Effect.as(refusal(judged.sentence, judged.details)));
  }
}

/** What a run gives the tools to answer: its value whole or in pages, or a final refusal. */
function producedOf(ran: Ran<Json, "failure" | "unknown">): Produced {
  if (ran.outcome === "value") {
    const whole = JSON.stringify(ran.value);
    return { whole, fitting: { text: whole, structured: { result: ran.value } } };
  }
  if (ran.outcome === "refusal") return { final: refusal(ran.refusal, ran.details) };
  return { final: refusal(ran.sentence) };
}

const answered = (structured: JsonObject): Answer => ({
  text: JSON.stringify(structured),
  structured,
});

/**
 * A call that carries a file, answered without running it: a write with the
 * upload place its bytes go to, once their sizes together fit the door's
 * bound; a read with the link its file comes from. The call is sealed into
 * the place's or link's URL, whole, so a call too long for a URL is refused.
 */
function minted<Actor>(
  session: Session<Actor>,
  operation: Operation<Actor>,
  input: Json | undefined,
  parts: readonly Part[],
): Effect.Effect<Answer> {
  const { files } = session;
  if (files === undefined) {
    return Effect.dieMessage(
      `Operation "${operation.name}" carries a file, and the door's host passed no files`,
    );
  }
  const total = parts.reduce((sum, { size }) => sum + size, 0);
  if (total > files.maxBytes) {
    return Effect.succeed(refusal(copy.filesTooLarge(total, files.maxBytes)));
  }
  const sealing = {
    operation: operation.name,
    kind: operation.kind,
    input,
    claims: session.claims,
  };
  return files.seals.link(sealing).pipe(
    Effect.map((link) => {
      if (link === undefined) return refusal(copy.fileCallTooLong);
      const expires = link.expires.toISOString();
      const host = new URL(link.url).host;
      return operation.kind === "write"
        ? answered({
            upload: {
              url: link.url,
              method: "POST",
              expires,
              parts: parts.map(({ part, name, size, sha256 }) => ({
                part,
                name,
                size,
                sha256,
              })),
            },
            message: copy.uploadPlace(host, expires),
          })
        : answered({
            download: { url: link.url, method: "GET", expires },
            message: copy.downloadLink(host, expires),
          });
    }),
  );
}
