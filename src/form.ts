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
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Standard Schema's own signature: a parser takes any value
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly { readonly message: string }[] };

/**
 * A parser that takes the form {@link toFormData} builds, decodes it and
 * validates the result with `schema`, whose JSON Schema the koppeling reads
 * as this parser's own.
 */
export interface FormInput<Output> extends StandardSchemaV1<FormData, Output> {
  /** The schema the decoded input is validated with. */
  readonly schema: StandardSchemaV1<unknown, Output>;
}

/** The vendor a {@link FormInput} names itself by, for a reader in another bundle. */
const VENDOR = "koppeling";

/** The text part holding the JSON of every field that is no file. */
const INPUT = "input";

/** A file part's name: a key without `.`, then a list's index where it is one of a list. */
const PART = /^([^.]+)(?:\.(0|[1-9]\d*))?$/;

/**
 * The input parser of a tRPC mutation that takes files: the mutation receives
 * the form, and its procedure the input `schema` validated, each file a
 * `File` at its place.
 */
export function formInput<Output>(schema: StandardSchemaV1<unknown, Output>): FormInput<Output> {
  return {
    schema,
    "~standard": {
      version: 1,
      vendor: VENDOR,
      validate: (value) => {
        const decoded = decode(value);
        return "issues" in decoded ? decoded : schema["~standard"].validate(decoded.value);
      },
    },
  };
}

/**
 * Whether `value` is a parser {@link formInput} made, in this bundle or another.
 * Internal to koppeling: exported for the door's own bundle, which imports this
 * file, and no screen builds on it.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a program's parser, in whichever schema language
export function isFormInput(value: unknown): value is FormInput<unknown> {
  if (typeof value !== "object" || value === null || !("schema" in value)) return false;
  const standard = "~standard" in value ? value["~standard"] : undefined;
  return (
    typeof standard === "object" &&
    standard !== null &&
    "vendor" in standard &&
    standard.vendor === VENDOR
  );
}

/**
 * The form of `input`: each `File` at one of its keys as a file part, each
 * non-empty list of nothing but `File`s as one part per file, and everything
 * else as the JSON of the `input` part. A file anywhere else, or under a key
 * {@link namesPart} refuses, throws, since the form has no place for it.
 */
export function toFormData(input: Fields): FormData {
  const fields: [string, unknown][] = [];
  const files: [string, File][] = [];
  for (const [key, value] of Object.entries(input)) {
    const parts: [string, File][] | undefined = isFile(value)
      ? [[key, value]]
      : Array.isArray(value) && value.length > 0 && value.every(isFile)
        ? value.map((file, index) => [`${key}.${index}`, file])
        : undefined;
    if (parts === undefined) {
      fields.push([key, value]);
      continue;
    }
    if (!namesPart(key)) {
      throw new TypeError(
        `toFormData: the file at ${JSON.stringify(key)} sits under a key no part's name carries: it is empty, or holds a ".", a quote, a backslash or a control character`,
      );
    }
    files.push(...parts);
  }
  const form = new FormData();
  form.append(INPUT, JSON.stringify(Object.fromEntries(fields), noBlob));
  for (const [name, file] of files) form.append(name, file);
  return form;
}

/**
 * Whether a file at `key` has a part to come in: a key that is not empty and
 * holds no `.`, which joins a list's index on, and no `"`, `\` or control
 * character, which a client's multipart writer escapes or passes on in ways a
 * server's parser does not read back (Bun 1.4.4 reads `"` as `%22`, a line
 * break as `%0D%0A`, ends a name at NUL, and loses one that ends in `\`). A
 * parser drops a part named "". Internal to koppeling: exported for the door's
 * own bundle, which imports this file, and no screen builds on it.
 */
// oxlint-disable-next-line no-control-regex -- control characters are what it refuses
export const namesPart = (key: string): boolean => key !== "" && !/[."\\\x00-\x1F\x7F]/.test(key);

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- one value of the input JSON.stringify walks
const isFile = (value: unknown): value is File => value instanceof File;

/** JSON.stringify's replacer that refuses a file the form has no part for, which it would write as `{}`. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- JSON.stringify's replacer signature
function noBlob(key: string, value: unknown): unknown {
  if (value instanceof Blob) {
    throw new TypeError(
      `toFormData: a file at "${key}" sits below the input's own keys, where the form has no part for it`,
    );
  }
  return value;
}

/** A form decoded into the input its fields and files make. */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- an input of any schema's shape, which that schema validates next
type Fields = { readonly [key: string]: unknown };

type Issues = ReturnType<typeof issue>;

const issue = (message: string) => ({ issues: [{ message }] }) as const;

/** What a form holds: its one text part, and its files by key, a list's by index. */
interface Read {
  readonly text: string;
  readonly single: readonly (readonly [string, File])[];
  readonly lists: ReadonlyMap<string, ReadonlyMap<number, File>>;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- whatever the mutation was sent
function decode(value: unknown): { readonly value: Fields } | Issues {
  if (!(value instanceof FormData)) {
    return issue("The input is no FormData: build it with toFormData from koppeling/form.");
  }
  const read = readForm(value);
  if ("issues" in read) return read;
  let fields: unknown;
  try {
    fields = JSON.parse(read.text);
  } catch {
    return issue(`The form's "${INPUT}" part is no JSON.`);
  }
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
    return issue(`The form's "${INPUT}" part is no JSON object.`);
  }
  const entries: [string, unknown][] = Object.entries(fields);
  const taken = new Set(entries.map(([key]) => key));
  for (const [key, file] of read.single) {
    if (taken.has(key)) return issue(`The form gives "${key}" twice.`);
    taken.add(key);
    entries.push([key, file]);
  }
  for (const [key, list] of read.lists) {
    if (taken.has(key)) return issue(`The form gives "${key}" twice.`);
    const files = Array.from({ length: list.size }, (_, index) => list.get(index));
    if (!files.every(isFile)) return issue(`The form's files of "${key}" skip an index.`);
    entries.push([key, files]);
  }
  return { value: Object.fromEntries(entries) };
}

function readForm(form: FormData): Read | Issues {
  const parts: [string, string | File][] = [];
  form.forEach((entry, name) => parts.push([name, entry]));
  let text: string | undefined;
  const single: [string, File][] = [];
  const lists = new Map<string, Map<number, File>>();
  for (const [name, entry] of parts) {
    if (typeof entry === "string") {
      if (name !== INPUT || text !== undefined) {
        return issue(`The form has a text part "${name}"; it has one text part, "${INPUT}".`);
      }
      text = entry;
      continue;
    }
    const [, key, index] = PART.exec(name) ?? [];
    if (key === undefined) return issue(`The form has a file part "${name}", which names no key.`);
    if (index === undefined) {
      single.push([key, entry]);
      continue;
    }
    const list = lists.get(key) ?? new Map<number, File>();
    if (list.has(Number(index))) return issue(`The form has the file part "${name}" twice.`);
    lists.set(key, list.set(Number(index), entry));
  }
  if (text === undefined) return issue(`The form has no text part "${INPUT}".`);
  return { text, single, lists };
}
