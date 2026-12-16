import { JWTPayload, JWTVerifyGetKey } from "jose";
import { AnyElysia } from "elysia";
import { AnyTRPCRouter, inferRouterContext } from "@trpc/server";
//#region src/json.d.ts
/** A JSON value: what crosses the door in either direction. */
type Json = null | boolean | number | string | readonly Json[] | JsonObject;
interface JsonObject {
  readonly [key: string]: Json;
}
/** A JSON Schema, which is itself a JSON object. */
type JsonSchema = JsonObject;
//#endregion
//#region src/files.d.ts
/**
 * What an operation runs with: its JSON input, with a `File` at each file
 * position once the bytes arrived.
 */
type Input = Json | File | readonly Input[] | {
  readonly [key: string]: Input;
};
/**
 * A place in an operation's input that holds a file: a property, named by the
 * keys that lead to it, holding one file, or (`many`) a list of them.
 */
interface FilePosition {
  readonly path: readonly string[];
  readonly many: boolean;
}
/** What one operation does with files: the positions it takes them at, and whether it answers one. */
interface Files {
  readonly takes: readonly FilePosition[];
  readonly answers: boolean;
}
//#endregion
//#region src/catalogue.d.ts
/** `read` changes nothing; `write` changes data, so the person is asked first. */
type Kind = "read" | "write";
/**
 * What a program answered: its value, the file it answered, its own refusal
 * sentence with whatever structured details it gave (a list of the values it
 * accepts), or a failure after the program was reached, when whatever it was
 * asked to change may have changed.
 */
type Outcome = {
  readonly value: Json;
} | {
  readonly file: AnsweredFile;
} | {
  readonly refusal: string;
  readonly details?: Json;
} | {
  readonly failed: unknown;
};
/** A file a program answered: its name, its media type, and its bytes as they come. */
interface AnsweredFile {
  readonly name: string;
  readonly type: string;
  readonly bytes: ReadableStream<Uint8Array>;
}
/** One callable thing a program declares, as the door offers it. */
interface Operation<Actor> {
  readonly name: string;
  /** The part of the program it belongs to: by default its name's first segment. */
  readonly area: string;
  readonly kind: Kind;
  /**
   * The program's own words, or, where it wrote none, one line the door
   * derived from the name's words and the input's fields.
   */
  readonly description: string;
  /** Whether `description` is the program's own words rather than the door's line. */
  readonly written: boolean;
  /** Whether running it may destroy data: delete, or overwrite what cannot be had back. */
  readonly destructive: boolean;
  /** Whether running it again with the same input changes nothing more. */
  readonly idempotent: boolean;
  /** Every object that names its keys is closed: a call carrying any other key is refused. */
  readonly input: JsonSchema;
  /**
   * What the operation runs with when a call leaves its input out: `undefined`
   * where the program takes no input or accepts an omitted one, `{}` where it
   * takes an object and nothing else.
   */
  readonly omittedInput: Json | undefined;
  readonly output: JsonSchema | undefined;
  /** The file positions its input has, and whether its output is a file. */
  readonly files: Files;
  /**
   * Runs the operation once, as `actor`, through the program's own code path,
   * giving up when `signal` aborts. A throw is a failure before the program
   * was reached, so nothing changed.
   */
  readonly run: (actor: Actor, input: Input | undefined, signal: AbortSignal) => Promise<Outcome>;
}
/**
 * What a program may say to the door about one operation, as a tRPC
 * procedure's `meta.koppeling` or an Elysia route's `detail.koppeling`, each
 * overriding what the door would derive; `false` there withholds the
 * operation instead.
 */
interface KoppelingMeta {
  readonly description?: string;
  readonly destructive?: boolean;
  readonly idempotent?: boolean;
}
/** One operation the boot report names, and why. */
interface Note {
  readonly name: string;
  readonly reason: string;
}
/** A program's operations, derived from the program itself at boot. */
interface Catalogue<Actor> {
  /** In name order. */
  readonly operations: readonly Operation<Actor>[];
  /** What the program declares that the door does not offer. */
  readonly skipped: readonly Note[];
  /** Operations offered whose input or output the door could not write as JSON Schema. */
  readonly undescribed: readonly Note[];
}
//#endregion
//#region src/adapters/elysia.d.ts
declare module "elysia" {
  interface DocumentDecoration {
    /**
     * What the route says to the koppeling, over what the door derives; `false`
     * keeps the route from it, and the door names it in its boot report.
     */
    koppeling?: false | KoppelingMeta;
  }
}
interface ElysiaOptions<Actor> {
  /** The headers that make the app's own auth accept a request as `actor`. */
  readonly credential: (actor: Actor) => {
    readonly [header: string]: string;
  };
  /** The path prefix the door serves, such as `/api/v1`; the whole app when absent. */
  readonly mount?: string;
  /**
   * The area a route belongs to, from its name's segments (its path under the
   * mount, a `:param` by its name); the first segment when absent. The
   * operation's name does not change.
   */
  readonly area?: (segments: readonly string[]) => string;
}
/**
 * The catalogue of an Elysia 1.4 app's routes under `mount`: each named by its
 * path's segments and its method, and run through `app.handle` with the
 * actor's credential, so the route's own auth and validation run as for any
 * client. WebSocket routes, the routes the program withholds from the door
 * (`detail.koppeling: false`) and those it hides from its own documentation
 * (`detail.hide`) are skipped and named in the boot report.
 */
export declare function fromElysia<Actor>(app: AnyElysia, options: ElysiaOptions<Actor>): Catalogue<Actor>;
//#endregion
//#region src/adapters/trpc.d.ts
interface TrpcOptions<Router extends AnyTRPCRouter, Actor> {
  /** The router's context for one call as `actor`: the same context the UI's requests get. */
  readonly contextFor: (actor: Actor) => inferRouterContext<Router> | Promise<inferRouterContext<Router>>;
}
/**
 * The catalogue of a tRPC v11 router: every query and mutation, named by its
 * path. A mutation is destructive and not idempotent, a query neither
 * destroys nor repeats anything, unless `meta.koppeling` says otherwise.
 * Subscriptions and the procedures the program withholds from the door
 * (`meta.koppeling: false`) are skipped and named in the boot report.
 *
 * A mutation that takes files has `formInput(schema)` as its one input, so
 * its screen and the door send it the same form: the door builds that form
 * with `toFormData`. A file it takes sits at a property of its input, or as
 * the items of a list there, since the form is flat; anything else fails the
 * boot, naming the procedure. A file it answers is a `File`.
 */
export declare function fromTrpcRouter<Router extends AnyTRPCRouter, Actor>(router: Router, options: TrpcOptions<Router, Actor>): Catalogue<Actor>;
//#endregion
//#region node_modules/effect/dist/dts/Types.d.ts
/**
 * Invariant helper.
 *
 * @since 2.0.0
 * @category models
 */
type Invariant<A> = (_: A) => A;
/**
 * @since 3.9.0
 * @category models
 */
declare namespace Invariant {
  /**
   * @since 3.9.0
   * @category models
   */
  type Type<A> = A extends Invariant<infer U> ? U : never;
}
/**
 * Covariant helper.
 *
 * @since 2.0.0
 * @category models
 */
type Covariant<A> = (_: never) => A;
/**
 * @since 3.9.0
 * @category models
 */
declare namespace Covariant {
  /**
   * @since 3.9.0
   * @category models
   */
  type Type<A> = A extends Covariant<infer U> ? U : never;
}
/**
 * Contravariant helper.
 *
 * @since 2.0.0
 * @category models
 */
type Contravariant<A> = (_: A) => void;
/**
 * @since 3.9.0
 * @category models
 */
declare namespace Contravariant {
  /**
   * @since 3.9.0
   * @category models
   */
  type Type<A> = A extends Contravariant<infer U> ? U : never;
}
//#endregion
//#region node_modules/effect/dist/dts/Hash.d.ts
/**
 * @since 2.0.0
 * @category symbols
 */
declare const symbol$1: unique symbol;
/**
 * @since 2.0.0
 * @category models
 */
interface Hash {
  [symbol$1](): number;
}
//#endregion
//#region node_modules/effect/dist/dts/Equal.d.ts
/**
 * @since 2.0.0
 * @category symbols
 */
declare const symbol: unique symbol;
/**
 * @since 2.0.0
 * @category models
 */
interface Equal extends Hash {
  [symbol](that: Equal): boolean;
}
//#endregion
//#region node_modules/effect/dist/dts/Pipeable.d.ts
/**
 * @since 2.0.0
 * @category Models
 */
interface Pipeable {
  pipe<A>(this: A): A;
  pipe<A, B = never>(this: A, ab: (_: A) => B): B;
  pipe<A, B = never, C = never>(this: A, ab: (_: A) => B, bc: (_: B) => C): C;
  pipe<A, B = never, C = never, D = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D): D;
  pipe<A, B = never, C = never, D = never, E = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E): E;
  pipe<A, B = never, C = never, D = never, E = never, F = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F): F;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G): G;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H): H;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I): I;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J): J;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K): K;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L): L;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M): M;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N): N;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O): O;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never, P = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O, op: (_: O) => P): P;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never, P = never, Q = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O, op: (_: O) => P, pq: (_: P) => Q): Q;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never, P = never, Q = never, R = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O, op: (_: O) => P, pq: (_: P) => Q, qr: (_: Q) => R): R;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never, P = never, Q = never, R = never, S = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O, op: (_: O) => P, pq: (_: P) => Q, qr: (_: Q) => R, rs: (_: R) => S): S;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never, P = never, Q = never, R = never, S = never, T = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O, op: (_: O) => P, pq: (_: P) => Q, qr: (_: Q) => R, rs: (_: R) => S, st: (_: S) => T): T;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never, P = never, Q = never, R = never, S = never, T = never, U = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O, op: (_: O) => P, pq: (_: P) => Q, qr: (_: Q) => R, rs: (_: R) => S, st: (_: S) => T, tu: (_: T) => U): U;
  pipe<A, B = never, C = never, D = never, E = never, F = never, G = never, H = never, I = never, J = never, K = never, L = never, M = never, N = never, O = never, P = never, Q = never, R = never, S = never, T = never, U = never>(this: A, ab: (_: A) => B, bc: (_: B) => C, cd: (_: C) => D, de: (_: D) => E, ef: (_: E) => F, fg: (_: F) => G, gh: (_: G) => H, hi: (_: H) => I, ij: (_: I) => J, jk: (_: J) => K, kl: (_: K) => L, lm: (_: L) => M, mn: (_: M) => N, no: (_: N) => O, op: (_: O) => P, pq: (_: P) => Q, qr: (_: Q) => R, rs: (_: R) => S, st: (_: S) => T, tu: (_: T) => U): U;
}
//#endregion
//#region node_modules/effect/dist/dts/Unify.d.ts
/**
 * @since 2.0.0
 */
/**
 * @since 2.0.0
 */
declare const unifySymbol: unique symbol;
/**
 * @since 2.0.0
 */
type unifySymbol = typeof unifySymbol;
/**
 * @since 2.0.0
 */
declare const typeSymbol: unique symbol;
/**
 * @since 2.0.0
 */
type typeSymbol = typeof typeSymbol;
/**
 * @since 2.0.0
 */
declare const ignoreSymbol: unique symbol;
/**
 * @since 2.0.0
 */
type ignoreSymbol = typeof ignoreSymbol;
//#endregion
//#region node_modules/effect/dist/dts/Utils.d.ts
/**
 * @since 3.0.6
 */
declare const YieldWrapTypeId: unique symbol;
/**
 * @since 3.0.6
 */
declare class YieldWrap<T> {
  #private;
  constructor(value: T);
  /**
   * @since 3.0.6
   */
  [YieldWrapTypeId](): T;
}
//#endregion
//#region node_modules/effect/dist/dts/Option.d.ts
/**
 * The `Option` data type represents optional values. An `Option<A>` can either
 * be `Some<A>`, containing a value of type `A`, or `None`, representing the
 * absence of a value.
 *
 * **When to Use**
 *
 * You can use `Option` in scenarios like:
 *
 * - Using it for initial values
 * - Returning values from functions that are not defined for all possible
 *   inputs (referred to as “partial functions”)
 * - Managing optional fields in data structures
 * - Handling optional function arguments
 *
 * @category Models
 * @since 2.0.0
 */
type Option<A> = None$1<A> | Some$1<A>;
/**
 * @category Symbols
 * @since 2.0.0
 */
declare const TypeId$2: unique symbol;
/**
 * @category Symbols
 * @since 2.0.0
 */
type TypeId$2 = typeof TypeId$2;
/**
 * @category Models
 * @since 2.0.0
 */
interface None$1<out A> extends Pipeable, Inspectable {
  readonly _tag: "None";
  readonly _op: "None";
  readonly [TypeId$2]: {
    readonly _A: Covariant<A>;
  };
  [typeSymbol]?: unknown;
  [unifySymbol]?: OptionUnify<this>;
  [ignoreSymbol]?: OptionUnifyIgnore;
}
/**
 * @category Models
 * @since 2.0.0
 */
interface Some$1<out A> extends Pipeable, Inspectable {
  readonly _tag: "Some";
  readonly _op: "Some";
  readonly value: A;
  readonly [TypeId$2]: {
    readonly _A: Covariant<A>;
  };
  [typeSymbol]?: unknown;
  [unifySymbol]?: OptionUnify<this>;
  [ignoreSymbol]?: OptionUnifyIgnore;
}
/**
 * @category Models
 * @since 2.0.0
 */
interface OptionUnify<A extends {
  [typeSymbol]?: any;
}> {
  Option?: () => A[typeSymbol] extends Option<infer A0> | (infer _) ? Option<A0> : never;
}
/**
 * @since 2.0.0
 */
declare namespace Option {
  /**
   * Extracts the type of the value contained in an `Option`.
   *
   * **Example** (Getting the Value Type of an Option)
   *
   * ```ts
   * import { Option } from "effect"
   *
   * // Declare an Option holding a string
   * declare const myOption: Option.Option<string>
   *
   * // Extract the type of the value within the Option
   * //
   * //      ┌─── string
   * //      ▼
   * type MyType = Option.Option.Value<typeof myOption>
   * ```
   *
   * @since 2.0.0
   * @category Type-level Utils
   */
  type Value<T extends Option<any>> = [T] extends [Option<infer _A>] ? _A : never;
}
/**
 * @category Models
 * @since 2.0.0
 */
interface OptionUnifyIgnore {}
//#endregion
//#region node_modules/effect/dist/dts/Context.d.ts
/**
 * @since 2.0.0
 * @category symbol
 */
declare const TagTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category symbol
 */
type TagTypeId = typeof TagTypeId;
/**
 * @since 3.5.9
 * @category models
 */
interface Tag$2<in out Id, in out Value> extends Pipeable, Inspectable, ReadonlyTag<Id, Value> {
  readonly _op: "Tag";
  readonly Service: Value;
  readonly Identifier: Id;
  readonly [TagTypeId]: {
    readonly _Service: Invariant<Value>;
    readonly _Identifier: Invariant<Id>;
  };
  of(self: Value): Value;
  context(self: Value): Context$1<Id>;
  readonly stack?: string | undefined;
  readonly key: string;
  [typeSymbol]?: unknown;
  [unifySymbol]?: TagUnify<this>;
  [ignoreSymbol]?: TagUnifyIgnore;
}
/**
 * @since 3.5.9
 * @category models
 */
interface ReadonlyTag<in out Id, out Value> extends Pipeable, Inspectable, Effect<Value, never, Id> {
  readonly _op: "Tag";
  readonly Service: Value;
  readonly Identifier: Id;
  readonly [TagTypeId]: {
    readonly _Service: Covariant<Value>;
    readonly _Identifier: Invariant<Id>;
  };
  readonly stack?: string | undefined;
  readonly key: string;
}
/**
 * @since 2.0.0
 * @category models
 */
interface TagClassShape<Id, Shape> {
  readonly [TagTypeId]: TagTypeId;
  readonly Type: Shape;
  readonly Id: Id;
}
/**
 * @since 2.0.0
 * @category models
 */
interface TagClass<Self, Id extends string, Type> extends Tag$2<Self, Type> {
  new (_: never): TagClassShape<Id, Type>;
  readonly key: Id;
}
/**
 * @category models
 * @since 2.0.0
 */
interface TagUnify<A extends {
  [typeSymbol]?: any;
}> {
  Tag?: () => Extract<A[typeSymbol], Tag$2<any, any>>;
}
/**
 * @category models
 * @since 2.0.0
 */
interface TagUnifyIgnore {}
/**
 * @since 2.0.0
 */
declare namespace Tag$2 {
  /**
   * @since 2.0.0
   */
  type Service<T extends Tag$2<any, any> | TagClassShape<any, any>> = T extends Tag$2<any, any> ? T["Service"] : T extends TagClassShape<any, infer A> ? A : never;
  /**
   * @since 2.0.0
   */
  type Identifier<T extends Tag$2<any, any> | TagClassShape<any, any>> = T extends Tag$2<any, any> ? T["Identifier"] : T extends TagClassShape<any, any> ? T : never;
}
declare const TypeId$1: unique symbol;
/**
 * @since 2.0.0
 * @category symbol
 */
type TypeId$1 = typeof TypeId$1;
/**
 * @since 2.0.0
 * @category models
 */
interface Context$1<in Services> extends Equal, Pipeable, Inspectable {
  readonly [TypeId$1]: {
    readonly _Services: Contravariant<Services>;
  };
  readonly unsafeMap: Map<string, any>;
}
/**
 * @example
 * ```ts
 * import * as assert from "node:assert"
 * import { Context, Layer } from "effect"
 *
 * class MyTag extends Context.Tag("MyTag")<
 *  MyTag,
 *  { readonly myNum: number }
 * >() {
 *  static Live = Layer.succeed(this, { myNum: 108 })
 * }
 * ```
 *
 * @since 2.0.0
 * @category constructors
 */
declare const Tag$2: <const Id extends string>(id: Id) => <Self, Shape>() => TagClass<Self, Id, Shape>;
//#endregion
//#region node_modules/effect/dist/dts/Sink.d.ts
/**
 * @since 2.0.0
 * @category symbols
 */
declare const SinkTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category symbols
 */
type SinkTypeId = typeof SinkTypeId;
/**
 * A `Sink<A, In, L, E, R>` is used to consume elements produced by a `Stream`.
 * You can think of a sink as a function that will consume a variable amount of
 * `In` elements (could be 0, 1, or many), might fail with an error of type `E`,
 * and will eventually yield a value of type `A` together with a remainder of
 * type `L` (i.e. any leftovers).
 *
 * @since 2.0.0
 * @category models
 */
interface Sink<out A, in In = unknown, out L = never, out E = never, out R = never> extends Sink.Variance<A, In, L, E, R>, Pipeable {}
/**
 * @since 2.0.0
 * @category models
 */
declare module "./Effect.js" {
  interface Effect<A, E, R> extends Sink<A, unknown, never, E, R> {}
  interface EffectUnifyIgnore {
    Sink?: true;
  }
}
/**
 * @since 2.0.0
 */
declare namespace Sink {
  /**
   * @since 2.0.0
   * @category models
   */
  interface Variance<out A, in In, out L, out E, out R> {
    readonly [SinkTypeId]: VarianceStruct<A, In, L, E, R>;
  }
  /**
   * @since 2.0.0
   * @category models
   */
  interface VarianceStruct<out A, in In, out L, out E, out R> {
    _A: Covariant<A>;
    _In: Contravariant<In>;
    _L: Covariant<L>;
    _E: Covariant<E>;
    _R: Covariant<R>;
  }
}
//#endregion
//#region node_modules/effect/dist/dts/STM.d.ts
/**
 * @since 2.0.0
 * @category symbols
 */
declare const STMTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category symbols
 */
type STMTypeId = typeof STMTypeId;
/**
 * `STM<A, E, R>` represents an effect that can be performed transactionally,
 *  resulting in a failure `E` or a value `A` that may require an environment
 *  `R` to execute.
 *
 * Software Transactional Memory is a technique which allows composition of
 * arbitrary atomic operations.  It is the software analog of transactions in
 * database systems.
 *
 * The API is lifted directly from the Haskell package Control.Concurrent.STM
 * although the implementation does not resemble the Haskell one at all.
 *
 * See http://hackage.haskell.org/package/stm-2.5.0.0/docs/Control-Concurrent-STM.html
 *
 * STM in Haskell was introduced in:
 *
 * Composable memory transactions, by Tim Harris, Simon Marlow, Simon Peyton
 * Jones, and Maurice Herlihy, in ACM Conference on Principles and Practice of
 * Parallel Programming 2005.
 *
 * See https://www.microsoft.com/en-us/research/publication/composable-memory-transactions/
 *
 * See also:
 *  Lock Free Data Structures using STMs in Haskell, by Anthony Discolo, Tim
 *  Harris, Simon Marlow, Simon Peyton Jones, Satnam Singh) FLOPS 2006: Eighth
 *  International Symposium on Functional and Logic Programming, Fuji Susono,
 *  JAPAN, April 2006
 *
 *  https://www.microsoft.com/en-us/research/publication/lock-free-data-structures-using-stms-in-haskell/
 *
 * The implemtation is based on the ZIO STM module, while JS environments have
 * no race conditions from multiple threads STM provides greater benefits for
 * synchronization of Fibers and transactional data-types can be quite useful.
 *
 * @since 2.0.0
 * @category models
 */
interface STM<out A, out E = never, out R = never> extends Effect<A, E, R>, STM.Variance<A, E, R>, Pipeable {
  [typeSymbol]?: unknown;
  [unifySymbol]?: STMUnify<this>;
  [ignoreSymbol]?: STMUnifyIgnore;
  [Symbol.iterator](): EffectGenerator<STM<A, E, R>>;
}
/**
 * @since 2.0.0
 * @category models
 */
interface STMUnify<A extends {
  [typeSymbol]?: any;
}> extends EffectUnify<A> {
  STM?: () => A[typeSymbol] extends STM<infer A0, infer E0, infer R0> | (infer _) ? STM<A0, E0, R0> : never;
}
/**
 * @category models
 * @since 2.0.0
 */
interface STMUnifyIgnore extends EffectUnifyIgnore {
  Effect?: true;
}
/**
 * @since 2.0.0
 * @category models
 */
declare module "./Context.js" {
  interface Tag<Id, Value> extends STM<Value, never, Id> {}
  interface Reference<Id, Value> extends STM<Value> {}
}
/**
 * @since 2.0.0
 * @category models
 */
declare module "./Either.js" {
  interface Left<E, A> extends STM<A, E> {
    readonly _tag: "Left";
  }
  interface Right<E, A> extends STM<A, E> {
    readonly _tag: "Right";
  }
}
/**
 * @since 2.0.0
 * @category models
 */
declare module "./Option.js" {
  interface None<A> extends STM<A, NoSuchElementException> {
    readonly _tag: "None";
  }
  interface Some<A> extends STM<A, NoSuchElementException> {
    readonly _tag: "Some";
  }
}
/**
 * @since 2.0.0
 */
declare namespace STM {
  /**
   * @since 2.0.0
   * @category models
   */
  interface Variance<out A, out E, out R> {
    readonly [STMTypeId]: {
      readonly _A: Covariant<A>;
      readonly _E: Covariant<E>;
      readonly _R: Covariant<R>;
    };
  }
}
//#endregion
//#region node_modules/effect/dist/dts/Stream.d.ts
/**
 * @since 2.0.0
 * @category symbols
 */
declare const StreamTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category symbols
 */
type StreamTypeId = typeof StreamTypeId;
/**
 * A `Stream<A, E, R>` is a description of a program that, when evaluated, may
 * emit zero or more values of type `A`, may fail with errors of type `E`, and
 * uses an context of type `R`. One way to think of `Stream` is as a
 * `Effect` program that could emit multiple values.
 *
 * `Stream` is a purely functional *pull* based stream. Pull based streams offer
 * inherent laziness and backpressure, relieving users of the need to manage
 * buffers between operators. As an optimization, `Stream` does not emit
 * single values, but rather an array of values. This allows the cost of effect
 * evaluation to be amortized.
 *
 * `Stream` forms a monad on its `A` type parameter, and has error management
 * facilities for its `E` type parameter, modeled similarly to `Effect` (with
 * some adjustments for the multiple-valued nature of `Stream`). These aspects
 * allow for rich and expressive composition of streams.
 *
 * @since 2.0.0
 * @category models
 */
interface Stream<out A, out E = never, out R = never> extends Stream.Variance<A, E, R>, Pipeable {
  [typeSymbol]?: unknown;
  [unifySymbol]?: StreamUnify<this>;
  [ignoreSymbol]?: StreamUnifyIgnore;
}
/**
 * @since 2.0.0
 * @category models
 */
interface StreamUnify<A extends {
  [typeSymbol]?: any;
}> extends EffectUnify<A> {
  Stream?: () => A[typeSymbol] extends Stream<infer A0, infer E0, infer R0> | (infer _) ? Stream<A0, E0, R0> : never;
}
/**
 * @category models
 * @since 2.0.0
 */
interface StreamUnifyIgnore extends EffectUnifyIgnore {
  Effect?: true;
}
/**
 * @since 2.0.0
 * @category models
 */
declare module "./Effect.js" {
  interface Effect<A, E, R> extends Stream<A, E, R> {}
}
/**
 * @since 2.0.0
 */
declare namespace Stream {
  /**
   * @since 2.0.0
   * @category models
   */
  interface Variance<out A, out E, out R> {
    readonly [StreamTypeId]: VarianceStruct<A, E, R>;
  }
  /**
   * @since 3.4.0
   * @category models
   */
  interface VarianceStruct<out A, out E, out R> {
    readonly _A: Covariant<A>;
    readonly _E: Covariant<E>;
    readonly _R: Covariant<R>;
  }
  /**
   * @since 3.4.0
   * @category type-level
   */
  type Success<T extends Stream<any, any, any>> = [T] extends [Stream<infer _A, infer _E, infer _R>] ? _A : never;
  /**
   * @since 3.4.0
   * @category type-level
   */
  type Error<T extends Stream<any, any, any>> = [T] extends [Stream<infer _A, infer _E, infer _R>] ? _E : never;
  /**
   * @since 3.4.0
   * @category type-level
   */
  type Context<T extends Stream<any, any, any>> = [T] extends [Stream<infer _A, infer _E, infer _R>] ? _R : never;
  /**
   * @since 2.0.0
   * @category models
   * @deprecated use Types.TupleOf instead
   */
  type DynamicTuple<T, N extends number> = N extends N ? number extends N ? Array<T> : DynamicTupleOf<T, N, []> : never;
  /**
   * @since 2.0.0
   * @category models
   * @deprecated use Types.TupleOf instead
   */
  type DynamicTupleOf<T, N extends number, R extends Array<unknown>> = R["length"] extends N ? R : DynamicTupleOf<T, N, [T, ...R]>;
}
//#endregion
//#region node_modules/effect/dist/dts/Channel.d.ts
/**
 * @since 2.0.0
 * @category symbols
 */
declare const ChannelTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category symbols
 */
type ChannelTypeId = typeof ChannelTypeId;
/**
 * A `Channel` is a nexus of I/O operations, which supports both reading and
 * writing. A channel may read values of type `InElem` and write values of type
 * `OutElem`. When the channel finishes, it yields a value of type `OutDone`. A
 * channel may fail with a value of type `OutErr`.
 *
 * Channels are the foundation of Streams: both streams and sinks are built on
 * channels. Most users shouldn't have to use channels directly, as streams and
 * sinks are much more convenient and cover all common use cases. However, when
 * adding new stream and sink operators, or doing something highly specialized,
 * it may be useful to use channels directly.
 *
 * Channels compose in a variety of ways:
 *
 *  - **Piping**: One channel can be piped to another channel, assuming the
 *    input type of the second is the same as the output type of the first.
 *  - **Sequencing**: The terminal value of one channel can be used to create
 *    another channel, and both the first channel and the function that makes
 *    the second channel can be composed into a channel.
 *  - **Concatenating**: The output of one channel can be used to create other
 *    channels, which are all concatenated together. The first channel and the
 *    function that makes the other channels can be composed into a channel.
 *
 * @since 2.0.0
 * @category models
 */
interface Channel<out OutElem, in InElem = unknown, out OutErr = never, in InErr = unknown, out OutDone = void, in InDone = unknown, out Env = never> extends Channel.Variance<OutElem, InElem, OutErr, InErr, OutDone, InDone, Env>, Pipeable {
  [typeSymbol]?: unknown;
  [unifySymbol]?: ChannelUnify<this>;
  [ignoreSymbol]?: ChannelUnifyIgnore;
}
/**
 * @since 2.0.0
 * @category models
 */
interface ChannelUnify<A extends {
  [typeSymbol]?: any;
}> extends EffectUnify<A> {
  Channel?: () => A[typeSymbol] extends Channel<infer OutElem, infer InElem, infer OutErr, infer InErr, infer OutDone, infer InDone, infer Env> | (infer _) ? Channel<OutElem, InElem, OutErr, InErr, OutDone, InDone, Env> : never;
}
/**
 * @category models
 * @since 2.0.0
 */
interface ChannelUnifyIgnore extends EffectUnifyIgnore {
  Channel?: true;
}
/**
 * @since 2.0.0
 * @category models
 */
declare module "./Effect.js" {
  interface Effect<A, E, R> extends Channel<never, unknown, E, unknown, A, unknown, R> {}
  interface EffectUnifyIgnore {
    Channel?: true;
  }
}
/**
 * @since 2.0.0
 */
declare namespace Channel {
  /**
   * @since 2.0.0
   * @category models
   */
  interface Variance<out OutElem, in InElem, out OutErr, in InErr, out OutDone, in InDone, out Env> {
    readonly [ChannelTypeId]: VarianceStruct<OutElem, InElem, OutErr, InErr, OutDone, InDone, Env>;
  }
  /**
   * @since 2.0.0
   * @category models
   */
  interface VarianceStruct<out OutElem, in InElem, out OutErr, in InErr, out OutDone, in InDone, out Env> {
    _Env: Covariant<Env>;
    _InErr: Contravariant<InErr>;
    _InElem: Contravariant<InElem>;
    _InDone: Contravariant<InDone>;
    _OutErr: Covariant<OutErr>;
    _OutElem: Covariant<OutElem>;
    _OutDone: Covariant<OutDone>;
  }
}
//#endregion
//#region node_modules/effect/dist/dts/Cause.d.ts
/**
 * A unique symbol identifying the `NoSuchElementException` type.
 *
 * **Details**
 *
 * This provides a symbol that identifies a `NoSuchElementException`. It helps
 * differentiate cases where a required element is missing within a data
 * structure.
 *
 * @see {@link NoSuchElementException} Create or work with a `NoSuchElementException`
 *
 * @since 2.0.0
 * @category Symbols
 */
declare const NoSuchElementExceptionTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category Symbols
 */
type NoSuchElementExceptionTypeId = typeof NoSuchElementExceptionTypeId;
/**
 * A unique symbol identifying the `UnknownException` type.
 *
 * **Details**
 *
 * This provides a symbol that identifies an `UnknownException`. It is typically
 * used for generic or unexpected errors that do not fit other specific
 * exception categories.
 *
 * @see {@link UnknownException} Create or work with an `UnknownException`
 *
 * @since 2.0.0
 * @category Symbols
 */
declare const UnknownExceptionTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category Symbols
 */
type UnknownExceptionTypeId = typeof UnknownExceptionTypeId;
/**
 * Represents an error object that can be yielded in `Effect.gen`.
 *
 * @since 2.0.0
 * @category Models
 */
interface YieldableError extends Pipeable, Inspectable, Error {
  readonly [EffectTypeId]: Effect.VarianceStruct<never, this, never>;
  readonly [StreamTypeId]: Stream.VarianceStruct<never, this, never>;
  readonly [SinkTypeId]: Sink.VarianceStruct<never, unknown, never, this, never>;
  readonly [ChannelTypeId]: Channel.VarianceStruct<never, unknown, this, unknown, never, unknown, never>;
  [Symbol.iterator](): EffectGenerator<Effect<never, this, never>>;
}
/**
 * Creates an error that occurs at runtime, extendable for other exception
 * types.
 *
 * @since 2.0.0
 * @category Errors
 */
declare const YieldableError: new (message?: string | undefined) => YieldableError;
/**
 * An error that occurs when an expected element is missing.
 *
 * **Details**
 *
 * This interface indicates scenarios like looking up an item in a collection
 * or searching for data that should be present but isn't. It helps your code
 * signal a more specific issue rather than a general error.
 *
 * @since 2.0.0
 * @category Models
 */
interface NoSuchElementException extends YieldableError {
  readonly _tag: "NoSuchElementException";
  readonly [NoSuchElementExceptionTypeId]: NoSuchElementExceptionTypeId;
}
/**
 * A checked exception for handling unknown or unexpected errors.
 *
 * **Details**
 *
 * This interface captures errors that don't fall under known categories. It is
 * especially helpful for wrapping low-level or third-party library errors that
 * might provide little or no context, such as from a rejected promise.
 *
 * @since 2.0.0
 * @category Models
 */
interface UnknownException extends YieldableError {
  readonly _tag: "UnknownException";
  readonly [UnknownExceptionTypeId]: UnknownExceptionTypeId;
  readonly error: unknown;
}
/**
 * Creates an error indicating a missing element.
 *
 * **Details**
 *
 * This function constructs a `NoSuchElementException`. It helps you clearly
 * communicate that a required element is unavailable.
 *
 * @since 2.0.0
 * @category Errors
 */
declare const NoSuchElementException: new (message?: string | undefined) => NoSuchElementException;
/**
 * Creates an instance of `UnknownException`, an error object used to handle
 * unknown errors such as those from rejected promises.
 *
 * **Details**
 *
 * This function constructs an `UnknownException` with flexible behavior for
 * managing the error message and cause.
 *
 * The required `error` argument is passed as the `cause` to the global `Error`
 * constructor, ensuring that the original cause is preserved in the error chain
 * for debugging purposes. This ensures that the origin stack trace is
 * preserved.
 *
 * The `error` argument is always stored in the `error` property of the
 * `UnknownException` instance for reference, regardless of its type.
 *
 * Additionally, if you provide a `message` argument, it is used as the error
 * message. If no `message` is provided, the error message defaults to `"An
 * unknown error occurred"`.
 *
 * **When to Use**
 *
 * Use this function when you need to handle unexpected or unknown errors in
 * your application, particularly when the source of the error might not provide
 * a clear message. This is useful for wrapping generic errors thrown from
 * promises or external APIs.
 *
 * @since 2.0.0
 * @category Errors
 */
declare const UnknownException: new (error: unknown, message?: string | undefined) => UnknownException;
//#endregion
//#region node_modules/effect/dist/dts/Effect.d.ts
/**
 * @since 2.0.0
 * @category Symbols
 */
declare const EffectTypeId: unique symbol;
/**
 * @since 2.0.0
 * @category Symbols
 */
type EffectTypeId = typeof EffectTypeId;
/**
 * The `Effect` interface defines a value that describes a workflow or job,
 * which can succeed or fail.
 *
 * **Details**
 *
 * The `Effect` interface represents a computation that can model a workflow
 * involving various types of operations, such as synchronous, asynchronous,
 * concurrent, and parallel interactions. It operates within a context of type
 * `R`, and the result can either be a success with a value of type `A` or a
 * failure with an error of type `E`. The `Effect` is designed to handle complex
 * interactions with external resources, offering advanced features such as
 * fiber-based concurrency, scheduling, interruption handling, and scalability.
 * This makes it suitable for tasks that require fine-grained control over
 * concurrency and error management.
 *
 * To execute an `Effect` value, you need a `Runtime`, which provides the
 * environment necessary to run and manage the computation.
 *
 * @since 2.0.0
 * @category Models
 */
interface Effect<out A, out E = never, out R = never> extends Effect.Variance<A, E, R>, Pipeable {
  readonly [typeSymbol]?: unknown;
  readonly [unifySymbol]?: EffectUnify<this>;
  readonly [ignoreSymbol]?: EffectUnifyIgnore;
  [Symbol.iterator](): EffectGenerator<Effect<A, E, R>>;
}
/**
 * @since 3.0.0
 * @category Models
 */
interface EffectGenerator<T extends Effect<any, any, any>> {
  next(...args: ReadonlyArray<any>): IteratorResult<YieldWrap<T>, Effect.Success<T>>;
}
/**
 * @since 2.0.0
 * @category Models
 */
interface EffectUnify<A extends {
  [typeSymbol]?: any;
}> extends EitherUnify<A>, OptionUnify<A>, TagUnify<A> {
  Effect?: () => A[typeSymbol] extends Effect<infer A0, infer E0, infer R0> | (infer _) ? Effect<A0, E0, R0> : never;
}
/**
 * @category Models
 * @since 2.0.0
 */
interface EffectUnifyIgnore {
  Tag?: true;
  Option?: true;
  Either?: true;
}
/**
 * @since 2.0.0
 * @category Models
 */
declare module "./Context.js" {
  interface Tag<Id, Value> extends Effect<Value, never, Id> {
    [Symbol.iterator](): EffectGenerator<Tag$1<Id, Value>>;
  }
  interface Reference<Id, Value> extends Effect<Value> {
    [Symbol.iterator](): EffectGenerator<Reference<Id, Value>>;
  }
  interface TagUnifyIgnore {
    Effect?: true;
    Either?: true;
    Option?: true;
  }
}
/**
 * @since 2.0.0
 * @category Models
 */
declare module "./Either.js" {
  interface Left<E, A> extends Effect<A, E> {
    readonly _tag: "Left";
    [Symbol.iterator](): EffectGenerator<Left<E, A>>;
  }
  interface Right<E, A> extends Effect<A, E> {
    readonly _tag: "Right";
    [Symbol.iterator](): EffectGenerator<Right<E, A>>;
  }
  interface EitherUnifyIgnore {
    Effect?: true;
    Tag?: true;
    Option?: true;
  }
}
/**
 * @since 2.0.0
 * @category Models
 */
declare module "./Option.js" {
  interface None<A> extends Effect<A, NoSuchElementException> {
    readonly _tag: "None";
    [Symbol.iterator](): EffectGenerator<None<A>>;
  }
  interface Some<A> extends Effect<A, NoSuchElementException> {
    readonly _tag: "Some";
    [Symbol.iterator](): EffectGenerator<Some<A>>;
  }
  interface OptionUnifyIgnore {
    Effect?: true;
    Tag?: true;
    Either?: true;
  }
}
/**
 * @since 2.0.0
 */
declare namespace Effect {
  /**
   * @since 2.0.0
   * @category Models
   */
  interface Variance<out A, out E, out R> {
    readonly [EffectTypeId]: VarianceStruct<A, E, R>;
  }
  /**
   * @since 2.0.0
   * @category Models
   */
  interface VarianceStruct<out A, out E, out R> {
    readonly _V: string;
    readonly _A: Covariant<A>;
    readonly _E: Covariant<E>;
    readonly _R: Covariant<R>;
  }
  /**
   * @since 2.0.0
   * @category Effect Type Extractors
   */
  type Context<T extends Effect<any, any, any>> = [T] extends [Effect<infer _A, infer _E, infer _R>] ? _R : never;
  /**
   * @since 2.0.0
   * @category Effect Type Extractors
   */
  type Error<T extends Effect<any, any, any>> = [T] extends [Effect<infer _A, infer _E, infer _R>] ? _E : never;
  /**
   * @since 2.0.0
   * @category Effect Type Extractors
   */
  type Success<T extends Effect<any, any, any>> = [T] extends [Effect<infer _A, infer _E, infer _R>] ? _A : never;
  /**
   * @since 3.15.5
   * @category Effect Type Extractors
   */
  type AsEffect<T extends Effect<any, any, any>> = Effect<T extends Effect<infer _A, infer _E, infer _R> ? _A : never, T extends Effect<infer _A, infer _E, infer _R> ? _E : never, T extends Effect<infer _A, infer _E, infer _R> ? _R : never> extends (infer Q) ? Q : never;
}
/**
 * @since 2.0.0
 * @category Models
 */
declare namespace Tag$1 {
  /**
   * @since 2.0.0
   * @category Models
   */
  interface ProhibitedType {
    Service?: `property "Service" is forbidden`;
    Identifier?: `property "Identifier" is forbidden`;
    _op?: `property "_op" is forbidden`;
    of?: `property "of" is forbidden`;
    context?: `property "context" is forbidden`;
    key?: `property "key" is forbidden`;
    stack?: `property "stack" is forbidden`;
    name?: `property "name" is forbidden`;
    pipe?: `property "pipe" is forbidden`;
    use?: `property "use" is forbidden`;
  }
  /**
   * @since 2.0.0
   * @category Models
   */
  type AllowedType = (Record<PropertyKey, any> & ProhibitedType) | string | number | symbol;
  /**
   * @since 3.9.0
   * @category Models
   */
  type Proxy<Self, Type> = { [k in keyof Type as Type[k] extends ((...args: infer Args extends ReadonlyArray<any>) => infer Ret) ? ((...args: Readonly<Args>) => Ret) extends Type[k] ? k : never : k]: Type[k] extends ((...args: infer Args extends ReadonlyArray<any>) => Effect<infer A, infer E, infer R>) ? (...args: Readonly<Args>) => Effect<A, E, Self | R> : Type[k] extends ((...args: infer Args extends ReadonlyArray<any>) => Promise<infer A>) ? (...args: Readonly<Args>) => Effect<A, UnknownException, Self> : Type[k] extends ((...args: infer Args extends ReadonlyArray<any>) => infer A) ? (...args: Readonly<Args>) => Effect<A, never, Self> : Type[k] extends Effect<infer A, infer E, infer R> ? Effect<A, E, Self | R> : Effect<Type[k], never, Self>; };
}
/**
 * Creates a unique tag for a dependency, embedding the service's methods as
 * static properties.
 *
 * **Details**
 *
 * This function allows you to define a `Tag` for a service or dependency in
 * your application. The `Tag` not only acts as an identifier but also provides
 * direct access to the service's methods via static properties. This makes it
 * easier to access and use the service in your code without manually managing
 * contexts.
 *
 * In the example below, the fields of the service (in this case, the `notify`
 * method) are turned into static properties of the Notifications class, making
 * it easier to access them.
 *
 * **Example**
 *
 * ```ts
 * import { Effect } from "effect"
 *
 * class Notifications extends Effect.Tag("Notifications")<
 *   Notifications,
 *   { readonly notify: (message: string) => Effect.Effect<void> }
 * >() {}
 *
 * // Create an effect that depends on the Notifications service
 * const action = Notifications.notify("Hello, world!")
 * ```
 *
 * @since 2.0.0
 * @category Context
 */
declare const Tag$1: <const Id extends string>(id: Id) => <Self, Type extends Tag$1.AllowedType>() => TagClass<Self, Id, Type> & (Type extends Record<PropertyKey, any> ? Tag$1.Proxy<Self, Type> : {}) & {
  use: <X>(body: (_: Type) => X) => [X] extends [Effect<infer A, infer E, infer R>] ? Effect<A, E, R | Self> : [X] extends [PromiseLike<infer A>] ? Effect<A, UnknownException, Self> : Effect<X, never, Self>;
};
//#endregion
//#region node_modules/effect/dist/dts/Inspectable.d.ts
/**
 * @since 2.0.0
 * @category symbols
 */
declare const NodeInspectSymbol: unique symbol;
/**
 * @since 2.0.0
 * @category symbols
 */
type NodeInspectSymbol = typeof NodeInspectSymbol;
/**
 * @since 2.0.0
 * @category models
 */
interface Inspectable {
  toString(): string;
  toJSON(): unknown;
  [NodeInspectSymbol](): unknown;
}
//#endregion
//#region node_modules/effect/dist/dts/Either.d.ts
/**
 * @category models
 * @since 2.0.0
 */
type Either<A, E = never> = Left$1<E, A> | Right$1<E, A>;
/**
 * @category symbols
 * @since 2.0.0
 */
declare const TypeId: unique symbol;
/**
 * @category symbols
 * @since 2.0.0
 */
type TypeId = typeof TypeId;
/**
 * @category models
 * @since 2.0.0
 */
interface Left$1<out E, out A> extends Pipeable, Inspectable {
  readonly _tag: "Left";
  readonly _op: "Left";
  readonly left: E;
  readonly [TypeId]: {
    readonly _R: Covariant<A>;
    readonly _L: Covariant<E>;
  };
  [typeSymbol]?: unknown;
  [unifySymbol]?: EitherUnify<this>;
  [ignoreSymbol]?: EitherUnifyIgnore;
}
/**
 * @category models
 * @since 2.0.0
 */
interface Right$1<out E, out A> extends Pipeable, Inspectable {
  readonly _tag: "Right";
  readonly _op: "Right";
  readonly right: A;
  readonly [TypeId]: {
    readonly _R: Covariant<A>;
    readonly _L: Covariant<E>;
  };
  [typeSymbol]?: unknown;
  [unifySymbol]?: EitherUnify<this>;
  [ignoreSymbol]?: EitherUnifyIgnore;
}
/**
 * @category models
 * @since 2.0.0
 */
interface EitherUnify<A extends {
  [typeSymbol]?: any;
}> {
  Either?: () => A[typeSymbol] extends Either<infer R0, infer L0> | (infer _) ? Either<R0, L0> : never;
}
/**
 * @category models
 * @since 2.0.0
 */
interface EitherUnifyIgnore {}
/**
 * @since 2.0.0
 */
declare namespace Either {
  /**
   * @since 2.0.0
   * @category type-level
   */
  type Left<T extends Either<any, any>> = [T] extends [Either<infer _A, infer _E>] ? _E : never;
  /**
   * @since 2.0.0
   * @category type-level
   */
  type Right<T extends Either<any, any>> = [T] extends [Either<infer _A, infer _E>] ? _A : never;
}
//#endregion
//#region src/file-door.d.ts
/** What the host passes to let its door carry files. */
interface FilesOptions {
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
//#endregion
//#region src/door.d.ts
/**
 * The identity provider whose tokens the door accepts: the portal, for every
 * koppeling. Its signing keys are fetched from `jwksUrl`, or handed over as
 * `keys` by a host that holds them itself; never both.
 */
type Identity = {
  /** The `iss` every token must carry: the provider's public origin. */
  readonly issuer: string;
  /** The authorization server the metadata document sends a client to for its sign-in. */
  readonly authorizationServer: string;
} & ({
  /**
   * Where the provider's signing keys are fetched; `<issuer>/.well-known/jwks.json`
   * when absent. Separate from `issuer` so a host beside the provider can fetch
   * them over its own network while tokens still name the public origin.
   */
  readonly jwksUrl?: string;
  readonly keys?: never;
} | {
  /**
   * The provider's signing keys as the host holds them (jose's
   * `createLocalJWKSet`, or a key set of its own), so the door fetches
   * nothing to verify a token. A host that is the provider passes its own.
   */
  readonly keys: JWTVerifyGetKey;
  readonly jwksUrl?: never;
});
/**
 * What a read came to: the operation's value, its refusal, or a failure (it
 * was not reached, failed, or passed the time limit). A read changes nothing,
 * so it has no `unknown`.
 */
type ReadOutcome = "value" | "refusal" | "failure";
/**
 * What a write came to: the operation's value, its refusal, a failure before
 * it was reached (nothing changed), or `unknown`: it was reached and its
 * answer was lost or late, so the change may have been made.
 */
type WriteOutcome = ReadOutcome | "unknown";
/** The operation a read or write event names, and its person and the program acting for them. */
interface OperationRun {
  readonly operation: string;
  readonly sub: string | null;
  readonly name: string | null;
  readonly via: string | null;
}
/**
 * What the door tells the host's logger. `read` and `write`: one per run of an
 * operation of that kind; a next page answered from the answer the door kept
 * runs nothing and reports nothing. `failure`: a failure the person was
 * answered with the door's own sentence for; its `operation` is null when the
 * sign-in failed (the key set, `actorFor` or `allows`).
 */
type KoppelingEvent = (OperationRun & {
  readonly kind: "read";
  readonly outcome: ReadOutcome;
}) | (OperationRun & {
  readonly kind: "write";
  readonly outcome: WriteOutcome;
}) | {
  readonly kind: "failure";
  readonly operation: string | null;
  readonly cause: unknown;
};
/**
 * Whether a person may use an operation. `true`: yes. `false`: the door hides
 * it from them. `{ scope }`: they may see it (the outline, `list` and `find`
 * show it, `describe` names the scope) but run it only once their login
 * carries `scope`, an OAuth scope or several split by one space; a `read` or
 * `write` of it is answered 403 `insufficient_scope` naming the scope, on which
 * their program signs in again asking for it, and nothing is run.
 */
type Admission = boolean | {
  readonly scope: string;
};
/**
 * Who a token's person is to the program, with the operations they may use
 * (every one when `allows` is absent); or the program's sentence for why they
 * may not come in (`refusal`, answered in MCP for their program to show); or
 * its sentence for why this token must go through the sign-in again before it
 * comes in (`signIn`, answered 401 `invalid_token`, on which their program
 * signs in again).
 */
type ActorDecision<Actor> = {
  readonly actor: Actor;
  /** What the person may do with `operation`; the door offers only what it admits. */
  readonly allows?: (operation: Operation<Actor>) => Admission;
} | {
  readonly refusal: string;
} | {
  readonly signIn: string;
};
interface KoppelingOptions<Actor> {
  readonly catalogue: Catalogue<Actor>;
  /** The program's own words, which the server's instructions open with. */
  readonly glossary: string;
  readonly resource: {
    /** This door's public URL: what every token's `aud` must be. */
    readonly url: string;
    readonly scopes: readonly string[];
  };
  readonly identity: Identity;
  readonly actorFor: (claims: JWTPayload) => ActorDecision<Actor> | Promise<ActorDecision<Actor>>;
  /** The host's logger for every read, every write and every failure; Effect's own logger when absent. */
  readonly log?: (event: KoppelingEvent) => void;
  /**
   * Where and how the door carries files, which an operation that takes or
   * answers one needs: without it such an operation fails the boot.
   */
  readonly files?: FilesOptions;
}
interface BootReport {
  /** How many operations each area offers. */
  readonly areas: {
    readonly [area: string]: number;
  };
  readonly skipped: readonly Note[];
  readonly undescribed: readonly Note[];
}
interface Koppeling {
  /** Answers one MCP request at the door's URL: a POST, and 405 for any other method. */
  readonly handle: (request: Request) => Promise<Response>;
  /**
   * Answers a use of an upload place (a POST) or a download link (a GET), at
   * `<files.url>/<seal>`; 404 for a door without `files`, which makes neither.
   */
  readonly file: (request: Request) => Promise<Response>;
  /** Answers the protected resource metadata document, at the URL a 401 names. */
  readonly metadata: (request: Request) => Response;
  readonly report: BootReport;
}
/**
 * The door: an MCP server over Streamable HTTP, stateless, that offers the
 * catalogue through five tools to whoever the bearer token names.
 */
export declare function koppeling<Actor>(options: KoppelingOptions<Actor>): Koppeling;
//#endregion
//#region src/glossary.d.ts
interface GlossaryOptions {
  /** The most characters the glossary may take, the closing line included. */
  readonly limit: number;
}
/**
 * A program's glossary (its CONTEXT.md) as the door's opening words: one line
 * per `##` section, its heading, the first sentence of its own text where it
 * has one, and the names of its `###` terms. Lines are kept in order while
 * they fit within `limit`; a closing line names the sections left out.
 */
export declare function glossaryFrom(markdown: string, options: GlossaryOptions): string;
//#endregion
export type { ActorDecision, Admission, AnsweredFile, BootReport, Catalogue, ElysiaOptions, FilePosition, Files, FilesOptions, GlossaryOptions, Identity, Input, Json, JsonObject, JsonSchema, Kind, Koppeling, KoppelingEvent, KoppelingMeta, KoppelingOptions, Note, Operation, Outcome, ReadOutcome, TrpcOptions, WriteOutcome };