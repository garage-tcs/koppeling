//#region src/form.d.ts
/**
 * koppeling/form: the one form a tRPC mutation that takes files is sent as,
 * by the program's screen and by the koppeling alike. A multipart form: one
 * text part `input` holding the JSON of the fields that are no file, and one
 * file part per file, named by its key, or by its key and its index in a list
 * joined with `.` (`file`, `photos.0`). It imports nothing, so a screen's
 * bundle carries it alone.
 */
/** Standard Schema v1 (standardschema.dev), the interface tRPC reads a parser through. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: {
      readonly input: Input;
      readonly output: Output;
    } | undefined;
  };
}
export type StandardResult<Output> = {
  readonly value: Output;
  readonly issues?: undefined;
} | {
  readonly issues: readonly {
    readonly message: string;
  }[];
};
/**
 * A parser that takes the form {@link toFormData} builds, decodes it and
 * validates the result with `schema`, whose JSON Schema the koppeling reads
 * as this parser's own.
 */
export interface FormInput<Output> extends StandardSchemaV1<FormData, Output> {
  /** The schema the decoded input is validated with. */
  readonly schema: StandardSchemaV1<unknown, Output>;
}
/**
 * The input parser of a tRPC mutation that takes files: the mutation receives
 * the form, and its procedure the input `schema` validated, each file a
 * `File` at its place.
 */
export declare function formInput<Output>(schema: StandardSchemaV1<unknown, Output>): FormInput<Output>;
/**
 * Whether `value` is a parser {@link formInput} made, in this bundle or another.
 * Internal to koppeling: exported for the door's own bundle, which imports this
 * file, and no screen builds on it.
 */
export declare function isFormInput(value: unknown): value is FormInput<unknown>;
/**
 * The form of `input`: each `File` at one of its keys as a file part, each
 * non-empty list of nothing but `File`s as one part per file, and everything
 * else as the JSON of the `input` part. A file anywhere else, or under a key
 * {@link namesPart} refuses, throws, since the form has no place for it.
 */
export declare function toFormData(input: Fields): FormData;
/**
 * Whether a file at `key` has a part to come in: a key that is not empty and
 * holds no `.`, which joins a list's index on, and no `"`, `\` or control
 * character, which a client's multipart writer escapes or passes on in ways a
 * server's parser does not read back (Bun 1.4.4 reads `"` as `%22`, a line
 * break as `%0D%0A`, ends a name at NUL, and loses one that ends in `\`). A
 * parser drops a part named "". Internal to koppeling: exported for the door's
 * own bundle, which imports this file, and no screen builds on it.
 */
export declare const namesPart: (key: string) => boolean;
/** A form decoded into the input its fields and files make. */
type Fields = {
  readonly [key: string]: unknown;
};
//#endregion
export {};