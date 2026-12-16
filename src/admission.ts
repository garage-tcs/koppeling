import { Data, Effect } from "effect";
import type { JWTPayload } from "jose";

import type { Operation } from "./catalogue";
import { admitted, instructionsFor, type Directory } from "./directory";
import type { ActorDecision, Admission } from "./door";

/**
 * The host's `actorFor`, or its `allows`, failed: the token verified, but its
 * person could not be looked up.
 */
export class PersonUnreachable extends Data.TaggedError("PersonUnreachable")<{
  readonly cause: unknown;
}> {}

/**
 * Who a token's claims are at the door: their actor with the part of the
 * door they may use and its outline, or the host's sentence for why they may
 * not come in (`refusal`), or must sign in again first (`signIn`).
 */
export type Admitted<Actor> =
  | {
      readonly actor: Actor;
      readonly directory: Directory<Actor>;
      readonly instructions: string;
    }
  | { readonly refusal: string }
  | { readonly signIn: string };

/**
 * How the door admits a token's claims, asked through the host's `actorFor`
 * and `allows` each time: by an MCP request, and by a use of an upload place
 * or download link, judged as an MCP request with that token at that moment.
 */
export function admission<Actor>(
  operations: Directory<Actor>,
  glossary: string,
  actorFor: (claims: JWTPayload) => ActorDecision<Actor> | Promise<ActorDecision<Actor>>,
): (claims: JWTPayload) => Effect.Effect<Admitted<Actor>, PersonUnreachable> {
  const instructions = instructionsFor(glossary, operations);

  /** The part of the door a person may use, and its outline; the whole door without `allows`. */
  const personal = (allows: ((operation: Operation<Actor>) => Admission) | undefined) => {
    if (allows === undefined) return { directory: operations, instructions };
    const directory = admitted(operations, allows);
    return { directory, instructions: instructionsFor(glossary, directory) };
  };

  return (claims) =>
    Effect.gen(function* () {
      const decision = yield* Effect.tryPromise({
        try: async () => actorFor(claims),
        catch: (cause) => new PersonUnreachable({ cause }),
      });
      if ("refusal" in decision || "signIn" in decision) return decision;
      const part = yield* Effect.try({
        try: () => personal(decision.allows),
        catch: (cause) => new PersonUnreachable({ cause }),
      });
      return { actor: decision.actor, ...part };
    });
}
