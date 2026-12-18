/**
 * A seal stands for one exact call at one door until it expires: it opens to
 * the call it was made of, and to nothing else; it never outlives its token
 * or fifteen minutes; and no change to it, no other door and no other secret
 * opens it.
 */
import { expect, test } from "bun:test";

import { check } from "@gokayo43/dev-config/property";
import { Clock, Effect, Either } from "effect";
import {
  asyncProperty,
  constant,
  constantFrom,
  integer,
  json,
  nat,
  oneof,
  record,
  string,
  stringMatching,
  tuple,
} from "fast-check";

import { toJson } from "../src/json";
import { SEAL_SECONDS, seals, URL_BOUND } from "../src/seal";
import { FILES_URL, SECRET } from "./support/files";
import { RESOURCE } from "./support/identity";

/** 2026-12-16T09:00:00Z, the instant every seal here is made at. */
const MINTED = Date.UTC(2026, 11, 16, 9);
const MINTED_SECONDS = MINTED / 1000;

/**
 * A clock stopped at `when`, in milliseconds. A seal reads the time and never
 * waits, so no case needs the TestClock, whose `setTime` first polls every
 * fiber across real `setTimeout` turns, which a loaded box stretches.
 */
const stoppedAt = (when: number): Clock.Clock => ({
  [Clock.ClockTypeId]: Clock.ClockTypeId,
  unsafeCurrentTimeMillis: () => when,
  currentTimeMillis: Effect.succeed(when),
  unsafeCurrentTimeNanos: () => BigInt(when) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(when) * 1_000_000n),
  sleep: () => Effect.dieMessage("A seal waits for nothing"),
});

/** Runs `effect` with the clock at `when`, in milliseconds. */
const at = <A, E>(when: number, effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.withClock(stoppedAt(when))));

const door = seals({ url: FILES_URL, secret: SECRET }, RESOURCE);

/** Seals `call` at {@link MINTED} at `sealing`'s door, answering the seal itself. */
async function sealOf(call: Call, sealing = door) {
  const link = await at(MINTED, sealing.link(call));
  if (link === undefined) throw new Error("a short call made no link");
  return { seal: link.url.slice(`${FILES_URL}/`.length), expires: link.expires, url: link.url };
}

/** How opening `seal` at `when` went: the call it holds, or why it did not open. */
const opened = (seal: string, when: number, opening = door) =>
  at(when, Effect.either(opening.open(seal)));

type Call = Parameters<typeof door.link>[0];

/** Every call an agent can make: any name, either kind, any JSON input, a token that expires or not. */
const calls = record({
  operation: stringMatching(/^[a-z][a-z.-]{0,40}$/),
  kind: constantFrom("read" as const, "write" as const),
  input: oneof(
    constant(undefined),
    json({ maxDepth: 3 }).map((text) => toJson(JSON.parse(text))),
  ),
  claims: record(
    {
      sub: string({ minLength: 1, maxLength: 20 }),
      // From already expired to well past the seal's own fifteen minutes.
      exp: integer({ min: MINTED_SECONDS - 60, max: MINTED_SECONDS + 2 * SEAL_SECONDS }),
    },
    { requiredKeys: ["sub"] },
  ),
});

/** When a seal of `call` made at {@link MINTED} expires, in seconds: its token's expiry, or fifteen minutes. */
const expiryOf = (call: Call) =>
  Math.min(call.claims.exp ?? Number.POSITIVE_INFINITY, MINTED_SECONDS + SEAL_SECONDS);

/** A generated call, as {@link calls} makes them. */
interface Generated extends Call {
  readonly claims: { sub: string; exp?: number };
}

const writeFor = (exp?: number): Generated => ({
  operation: "documents.upload",
  kind: "write",
  input: { orderId: 1001, scan: { name: "pakbon.pdf", size: 3, sha256: "a".repeat(64) } },
  claims: exp === undefined ? { sub: "person-1" } : { sub: "person-1", exp },
});

test("a seal opens to the call it was made of until it expires, and from then on is refused as expired", async () => {
  await check(
    asyncProperty(calls, integer({ min: -5, max: 2 * SEAL_SECONDS + 5 }), async (call, later) => {
      const { seal, expires } = await sealOf(call);
      const when = MINTED + later * 1000;
      const outcome = await opened(seal, when);

      expect(expires.getTime()).toBe(expiryOf(call) * 1000);
      if (when < expires.getTime()) {
        const { id, ...held } = Either.getOrThrow(outcome);
        expect(held).toEqual({ ...call, expires });
        expect(id).toMatch(/^[0-9a-f-]{36}$/);
      } else {
        expect(Either.isLeft(outcome) && outcome.left.expired).toBe(true);
      }
    }),
    {
      reach: {
        enters: (call, later) => [
          MINTED_SECONDS + later < expiryOf(call) ? "open" : "expired",
          call.claims.exp === undefined || call.claims.exp > MINTED_SECONDS + SEAL_SECONDS
            ? "cut by fifteen minutes"
            : "cut by its token",
        ],
        cases: {
          open: [writeFor(), 0],
          expired: [writeFor(MINTED_SECONDS + 60), 60],
          "cut by fifteen minutes": [writeFor(MINTED_SECONDS + 3 * SEAL_SECONDS), SEAL_SECONDS],
          "cut by its token": [writeFor(MINTED_SECONDS + 30), 29],
        },
      },
    },
  );
});

test("two seals of one call are two calls: each has its own id", async () => {
  const first = await opened((await sealOf(writeFor())).seal, MINTED);
  const second = await opened((await sealOf(writeFor())).seal, MINTED);
  expect(Either.getOrThrow(first).id).not.toBe(Either.getOrThrow(second).id);
});

const SEAL_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.";

test("a seal with any one character changed, cut short or lengthened opens to nothing", async () => {
  const { seal } = await sealOf(writeFor());
  await check(
    asyncProperty(
      nat({ max: seal.length - 1 }),
      nat({ max: SEAL_CHARACTERS.length - 2 }),
      constantFrom("changed", "cut", "lengthened"),
      async (position, pick, how) => {
        const others = SEAL_CHARACTERS.split("").filter(
          (character) => character !== seal[position],
        );
        const other = others[pick] ?? "";
        const altered =
          how === "changed"
            ? seal.slice(0, position) + other + seal.slice(position + 1)
            : how === "cut"
              ? seal.slice(0, position)
              : seal.slice(0, position) + other + seal.slice(position);
        const outcome = await opened(altered, MINTED);
        expect(Either.isLeft(outcome) && !outcome.left.expired).toBe(true);
      },
    ),
    {
      reach: {
        enters: (position, _, how) => [
          seal[position] === "." ? "a separator altered" : "a part altered",
          how,
        ],
        cases: {
          "a separator altered": [seal.indexOf("."), 0, "changed"],
          // The last character of the last part: some of its bits no byte uses.
          "a part altered": [seal.length - 1, 0, "changed"],
          changed: [1, 3, "changed"],
          cut: [seal.length - 1, 0, "cut"],
          lengthened: [seal.length - 1, 0, "lengthened"],
        },
      },
    },
  );
});

test("a seal opens at no other door, and under no other secret", async () => {
  await check(
    asyncProperty(
      calls,
      tuple(
        oneof(constant(RESOURCE), stringMatching(/^https:\/\/[a-z]{1,12}\.example\/[a-z/]{0,12}$/)),
        oneof(constant(SECRET), string({ minLength: 32, maxLength: 64 })),
      ).filter(([resource, secret]) => resource !== RESOURCE || secret !== SECRET),
      async (call, [resource, secret]) => {
        const { seal } = await sealOf(call);
        const elsewhere = seals({ url: FILES_URL, secret }, resource);
        const outcome = await opened(seal, MINTED, elsewhere);
        expect(Either.isLeft(outcome) && !outcome.left.expired).toBe(true);
      },
    ),
  );
});

test("a call is sealed exactly while its link stays within the URL bound", async () => {
  // The likeliest wrong bounds another length, or the seal rather than the whole URL.
  const linkOf = (note: number) =>
    at(MINTED, door.link({ ...writeFor(), input: { orderId: 1001, note: "x".repeat(note) } }));
  let fits = 0;
  let over = 2 * URL_BOUND;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if ((await linkOf(middle)) === undefined) over = middle;
    else fits = middle;
  }
  const longest = await linkOf(fits);

  expect(await linkOf(over)).toBeUndefined();
  // One more character of input lengthens the base64url seal by one or two.
  expect(longest?.url.length).toBeGreaterThan(URL_BOUND - 2);
  expect(longest?.url.length).toBeLessThanOrEqual(URL_BOUND);
});
