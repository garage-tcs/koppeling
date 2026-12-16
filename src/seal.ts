import { Clock, Data, Effect } from "effect";
import { base64url, EncryptJWT, errors, jwtDecrypt, type JWTPayload } from "jose";

import type { Kind } from "./catalogue";
import { isJsonObject, toJson, type Json } from "./json";

/** How long a seal lives at most: its token's own expiry cuts it shorter. */
export const SEAL_SECONDS = 15 * 60;

/**
 * The longest upload place or download link the door mints. Browsers, proxies
 * and the HTTP libraries an agent's sandbox uses refuse URLs past about 8 KB,
 * and the seal carries the call's whole input.
 */
export const URL_BOUND = 8_000;

const SECRET_MIN_BYTES = 32;

/** One call a seal stands for: what runs, with what, as whom. */
interface Call {
  readonly operation: string;
  readonly kind: Kind;
  /** The input as the agent gave it, each file position holding its descriptor. */
  readonly input: Json | undefined;
  /** The verified claims of the token the call came with. */
  readonly claims: JWTPayload;
}

/** A seal opened: its call, its id, and when it stops opening. */
export interface Sealed extends Call {
  readonly id: string;
  readonly expires: Date;
}

/** Where a sealed call is used, and until when. */
interface Link {
  readonly url: string;
  readonly expires: Date;
}

/** A seal that does not open: past its expiry, or altered, cut short or made elsewhere. */
class SealRefused extends Data.TaggedError("SealRefused")<{ readonly expired: boolean }> {}

export interface Seals {
  /** The link of `call` sealed now, or undefined where it is longer than {@link URL_BOUND}. */
  readonly link: (call: Call) => Effect.Effect<Link | undefined>;
  readonly open: (seal: string) => Effect.Effect<Sealed, SealRefused>;
}

const ENCRYPTION = { alg: "dir", enc: "A256GCM" } as const;

/**
 * The seals of the door at `door` (its `resource.url`): compact JWEs under a
 * key derived from `secret` with HKDF, with the door's URL as the context, so
 * a seal opens at no other door and a changed secret voids every seal
 * outstanding. A secret shorter than 32 bytes throws.
 */
export function seals(
  files: { readonly url: string; readonly secret: string },
  door: string,
): Seals {
  const secret = new TextEncoder().encode(files.secret);
  if (secret.length < SECRET_MIN_BYTES) {
    throw new Error(
      `files.secret is ${secret.length} bytes long; it must be at least ${SECRET_MIN_BYTES}`,
    );
  }
  const base = files.url.replace(/\/+$/, "");
  let derived: Promise<Uint8Array> | undefined;
  const key = () =>
    Effect.promise(() => {
      derived ??= deriveKey(secret, door);
      return derived;
    });

  const link = (call: Call) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const lifetime = Math.floor(now / 1000) + SEAL_SECONDS;
      const exp = Math.min(call.claims.exp ?? lifetime, lifetime);
      const sealed = yield* key().pipe(
        Effect.flatMap((secretKey) =>
          Effect.promise(() =>
            new EncryptJWT({
              operation: call.operation,
              kind: call.kind,
              ...(call.input === undefined ? {} : { input: call.input }),
              claims: call.claims,
            })
              .setProtectedHeader(ENCRYPTION)
              .setJti(crypto.randomUUID())
              .setExpirationTime(exp)
              .encrypt(secretKey),
          ),
        ),
      );
      const url = `${base}/${sealed}`;
      return url.length > URL_BOUND ? undefined : { url, expires: new Date(exp * 1000) };
    });

  const open = (seal: string) =>
    Effect.gen(function* () {
      if (!canonical(seal)) return yield* new SealRefused({ expired: false });
      const now = yield* Clock.currentTimeMillis;
      const secretKey = yield* key();
      const { payload } = yield* Effect.tryPromise({
        try: () =>
          jwtDecrypt(seal, secretKey, {
            currentDate: new Date(now),
            keyManagementAlgorithms: [ENCRYPTION.alg],
            contentEncryptionAlgorithms: [ENCRYPTION.enc],
            requiredClaims: ["jti", "exp"],
          }),
        catch: (cause) => new SealRefused({ expired: cause instanceof errors.JWTExpired }),
      });
      return yield* sealedOf(payload);
    });

  return { link, open };
}

/**
 * Whether each of a compact JWE's five parts is base64url as the door writes
 * it. A part's last character carries bits no byte uses, so without this a
 * seal spelled another way would open as the same seal.
 */
function canonical(seal: string): boolean {
  const parts = seal.split(".");
  if (parts.length !== 5) return false;
  try {
    return parts.every((part) => base64url.encode(base64url.decode(part)) === part);
  } catch {
    // A part that is no base64url at all.
    return false;
  }
}

/**
 * The call a decrypted payload holds. Only this door's key opens a seal, so a
 * payload of another shape is a seal from a build that wrote another one.
 */
function sealedOf(payload: JWTPayload): Effect.Effect<Sealed, SealRefused> {
  const { operation, kind, input, claims, jti, exp } = payload;
  const claimed = toJson(claims);
  if (
    typeof operation !== "string" ||
    (kind !== "read" && kind !== "write") ||
    !isJsonObject(claimed) ||
    typeof jti !== "string" ||
    typeof exp !== "number"
  ) {
    return Effect.fail(new SealRefused({ expired: false }));
  }
  return Effect.succeed({
    operation,
    kind,
    input: input === undefined ? undefined : toJson(input),
    claims: claimed,
    id: jti,
    expires: new Date(exp * 1000),
  });
}

/** 32 bytes for A256GCM from `secret` by HKDF-SHA-256, bound to the door at `door`. */
async function deriveKey(secret: Uint8Array<ArrayBuffer>, door: string): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: new TextEncoder().encode(door),
    },
    material,
    256,
  );
  return new Uint8Array(bits);
}
