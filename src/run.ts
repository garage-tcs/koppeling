import { Data, Duration, Effect } from "effect";
import type { JWTPayload } from "jose";

import { refusal, type Answer } from "./answer";
import type { AnsweredFile, Kind, Operation, Outcome } from "./catalogue";
import { strayKeys } from "./closed";
import { copy } from "./copy";
import { neighbours, type Directory } from "./directory";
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
  /** Where the door's host passed `files`: what a call that carries a file is answered with. */
  readonly files?: FileCalls;
}

/** The door's files as a call meets them: the most bytes one call's files hold, and its seals. */
interface FileCalls {
  readonly maxBytes: number;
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
 * of its kind settles, and expecting its answer as JSON, or as a file of at
 * most `fileBytes` bytes. A failure, or an answer of the other kind, which the
 * operation did not declare, is reported and comes back as the door's own
 * sentence, so a database's words never reach the person; a run past
 * {@link OPERATION_TIME_LIMIT}, the file's bytes included, is given up on.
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
  expects: { readonly fileBytes: number },
): Effect.Effect<Ran<File, Uncertain>>;
export function runOnce<Actor, Uncertain extends "failure" | "unknown">(
  runner: Runner<Actor>,
  operation: Operation<Actor>,
  input: Input | undefined,
  stakes: Stakes<Uncertain>,
  expects: { readonly json: true } | { readonly fileBytes: number },
): Effect.Effect<Ran<Json | File, Uncertain>> {
  const failed = (cause: unknown, reached: boolean) =>
    runner
      .report({ kind: "failure", operation: operation.name, cause })
      .pipe(
        Effect.as<Ran<Json | File, Uncertain>>(
          reached
            ? { outcome: stakes.uncertain, sentence: stakes.failedOnceReached }
            : { outcome: "failure", sentence: copy.internalError },
        ),
      );
  const answered = (outcome: Outcome) => {
    if ("refusal" in outcome) {
      return Effect.succeed<Ran<Json | File, Uncertain>>({
        outcome: "refusal",
        refusal: outcome.refusal,
        ...(outcome.details === undefined ? {} : { details: outcome.details }),
      });
    }
    if ("failed" in outcome) return Effect.fail(new FailedOnceReached({ cause: outcome.failed }));
    if ("value" in outcome) {
      return "json" in expects
        ? Effect.succeed<Ran<Json | File, Uncertain>>({ outcome: "value", value: outcome.value })
        : Effect.fail(
            new FailedOnceReached({
              cause: new Error("declares a file as its output and answered JSON"),
            }),
          );
    }
    if ("json" in expects) {
      return Effect.promise(() => outcome.file.bytes.cancel()).pipe(
        Effect.zipRight(
          Effect.fail(
            new FailedOnceReached({
              cause: new Error("answered a file, which it does not declare as its output"),
            }),
          ),
        ),
      );
    }
    return Effect.tryPromise({
      try: (signal) => held(outcome.file, expects.fileBytes, signal),
      catch: (cause) => new FailedOnceReached({ cause }),
    }).pipe(Effect.map((file): Ran<Json | File, Uncertain> => ({ outcome: "value", value: file })));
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
        Effect.succeed<Ran<Json | File, Uncertain>>({
          outcome: stakes.uncertain,
          sentence: stakes.timedOut,
        }),
    }),
  );
}

/**
 * A file answer's bytes, read until `signal` aborts and no further than
 * `most`: a program that answers more is a failure, since the door holds a
 * file whole before it answers it.
 */
async function held(file: AnsweredFile, most: number, signal: AbortSignal): Promise<File> {
  const reader = file.bytes.getReader();
  const cancel = () => void reader.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      // Bun hands a stream's chunks on as they were enqueued, a string included.
      const part: unknown = chunk.value;
      const bytes = typeof part === "string" ? new TextEncoder().encode(part) : part;
      if (!(bytes instanceof Uint8Array)) {
        throw new TypeError("A file answer's chunk that is neither text nor bytes");
      }
      length += bytes.length;
      if (length > most) {
        await reader.cancel();
        throw new Error(`answered a file longer than files.maxBytes, ${most} bytes`);
      }
      chunks.push(bytes);
    }
    return new File(chunks, file.name, { type: file.type });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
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
  const offered = session.directory.byName.get(name);
  if (offered === undefined) return Effect.succeed(unknownOperation(session.directory, name));
  const { operation, awaits } = offered;
  if (awaits.length > 0) return Effect.succeed(refusal(copy.scopeAwaited(awaits)));
  if (operation.kind !== tool) return Effect.succeed(refusal(copy.wrongTool(name, operation.kind)));
  const input = given === undefined ? operation.omittedInput : given;
  const person = { operation: name, ...personOf(session.claims) };
  const strays = strayKeys(operation.input, input);
  if (strays.length) {
    const refused = refusal(
      copy.strayKeys(strays),
      strays.map(({ at, unknown, allowed }) => ({ at, unknown, allowed })),
    );
    return session.report({ kind: tool, ...person, outcome: "failure" }).pipe(Effect.as(refused));
  }
  const carried = carriedParts(operation, input);
  if ("refusal" in carried) return Effect.succeed(refusal(carried.refusal));
  if (operation.files.answers || carried.parts.length > 0) {
    return minted(session, operation, input, carried.parts);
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
 * upload place its bytes go to, once each descriptor is one and their sizes
 * together fit the door's bound; a read with the link its file comes from.
 * The call is sealed into the place's or link's URL, whole, so a call too long
 * for a URL is refused.
 */
/**
 * The files a call's input names by their descriptors. A write whose input
 * names none has no bytes to carry, so it runs as any write does.
 */
function carriedParts<Actor>(operation: Operation<Actor>, input: Json | undefined) {
  return operation.files.takes.length === 0 ? { parts: [] } : partsOf(operation.files.takes, input);
}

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
