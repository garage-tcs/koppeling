import type { Kind } from "./catalogue";
import { copy } from "./copy";
import { namesPart } from "./form";
import { isJsonArray, isJsonObject, type Json, type JsonObject, type JsonSchema } from "./json";

/**
 * What an operation runs with: its JSON input, with a `File` at each file
 * position once the bytes arrived.
 */
export type Input = Json | File | readonly Input[] | { readonly [key: string]: Input };

/** An object of {@link Input}, not a list and not a file. */
export function isRecord(value: Input | undefined): value is { readonly [key: string]: Input } {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof File)
  );
}

export const isList = (value: Input | undefined): value is readonly Input[] => Array.isArray(value);

/**
 * A file position: a key of an operation's form holding one file, or
 * (`many`) a list of them.
 */
export interface FilePosition {
  readonly key: string;
  readonly many: boolean;
}

/**
 * What one operation does with files: nothing, take them at its positions, or
 * answer one as its whole output, never both.
 */
export type Files =
  | { readonly carries: "none" }
  | {
      readonly carries: "takes";
      /** Where its form sits in its input: the input itself (`[]`), or a key of it (`["body"]`). */
      readonly form: readonly string[];
      readonly positions: readonly [FilePosition, ...FilePosition[]];
    }
  | { readonly carries: "answers" };

/** The files of an operation that takes them. */
export type Takes = Extract<Files, { readonly carries: "takes" }>;

/**
 * How an agent names a file it will send: its name, its length in bytes, the
 * lowercase hex SHA-256 of its bytes, and its media type where it knows it.
 */
interface Descriptor {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly type?: string;
}

/**
 * One file of an upload: the position's key it goes to, and its index in a
 * list there; the multipart part it comes in (the form's place, the key and
 * the index joined with `.`); and what the agent said it is.
 */
export interface Part extends Descriptor {
  readonly key: string;
  readonly index?: number;
  readonly part: string;
}

/**
 * The one fact that makes a value a file: JSON Schema's binary string, as
 * TypeBox's `t.File()`, zod 4's `z.file()` and an Effect schema annotated
 * `{ type: "string", format: "binary" }` all write it.
 */
export const isFileSchema = (schema: Json | undefined): boolean =>
  isJsonObject(schema) && schema["type"] === "string" && schema["format"] === "binary";

const SHA256 = /^[0-9a-f]{64}$/;

/** The schema `describe` shows at a file position, with the program's own description first. */
function descriptorSchema(position: JsonSchema): JsonSchema {
  const own = position["description"];
  return {
    type: "object",
    description: [typeof own === "string" ? own : "", copy.descriptor].filter(Boolean).join(" "),
    properties: {
      name: { type: "string", minLength: 1 },
      size: { type: "integer", minimum: 0 },
      sha256: { type: "string", pattern: SHA256.source },
      type: { type: "string" },
    },
    required: ["name", "size", "sha256"],
    additionalProperties: false,
  };
}

/**
 * The file positions of a form's schema, each with its file schema, to tell
 * it from a file anywhere else: a property whose schema is a file, or a list
 * whose items are, the form's own or an `allOf` part's (as a procedure or
 * route with several input schemas writes them).
 */
function positionsIn(form: JsonSchema): { position: FilePosition; file: JsonSchema }[] {
  const parts = form["allOf"];
  const own = form["properties"];
  return [
    ...(isJsonArray(parts) ? parts.filter(isJsonObject) : []).flatMap(positionsIn),
    ...Object.entries(isJsonObject(own) ? own : {}).flatMap(([key, child]) => {
      if (!isJsonObject(child)) return [];
      const items = child["items"];
      if (isFileSchema(child)) return [{ position: { key, many: false }, file: child }];
      return child["type"] === "array" && isJsonObject(items) && isFileSchema(items)
        ? [{ position: { key, many: true }, file: items }]
        : [];
    }),
  ];
}

/** The file positions of a form's schema, as {@link filesOf} reads them at the form's place. */
export const formPositions = (form: JsonSchema): FilePosition[] =>
  positionsIn(form).map(({ position }) => position);

/** Whether a file sits anywhere in `schema`. */
export const holdsFile = (schema: JsonSchema): boolean => filesIn(schema, "input").length > 0;

/** Where in `schema` a file sits, as `input.a.items`, for every file schema in it. */
function filesIn(schema: Json, at: string): { readonly at: string; readonly file: JsonObject }[] {
  if (isJsonArray(schema)) return schema.flatMap((item, index) => filesIn(item, `${at}[${index}]`));
  if (!isJsonObject(schema)) return [];
  if (isFileSchema(schema)) return [{ at, file: schema }];
  return Object.entries(schema).flatMap(([key, child]) => filesIn(child, `${at}.${key}`));
}

/**
 * What `operation` does with files, read from its input and output schemas,
 * and its input as `describe` shows it: each file position a descriptor. A
 * file position is one key below `form`, the place of the operation's form in
 * its input: the input itself, or a key of it. Every shape the door cannot
 * carry throws, naming the operation: a read that takes a file, a write that
 * answers one, an operation that does both, an output that mixes a file with
 * JSON, a file anywhere but at a position, and a position under a key no
 * part's name carries.
 */
export function filesOf(
  operation: { readonly name: string; readonly kind: Kind },
  input: JsonSchema,
  output: JsonSchema | undefined,
  form: readonly string[],
): { readonly files: Files; readonly shown: JsonSchema } {
  const owner = `Operation "${operation.name}"`;
  const formSchema = form.reduce<JsonSchema | undefined>((schema, key) => {
    const own = schema?.["properties"];
    const child = isJsonObject(own) ? own[key] : undefined;
    return isJsonObject(child) ? child : undefined;
  }, input);
  const found = formSchema === undefined ? [] : positionsIn(formSchema);
  const answers = isFileSchema(output);
  if (found.length > 0 && answers) throw new Error(`${owner} both takes and answers a file`);
  if (found.length > 0 && operation.kind === "read") {
    throw new Error(`${owner} is a read that takes a file; only a write takes files`);
  }
  if (answers && operation.kind === "write") {
    throw new Error(`${owner} is a write that answers a file; only a read answers one`);
  }
  if (output !== undefined && !answers && filesIn(output, "output").length > 0) {
    throw new Error(
      `${owner} answers a file beside JSON at ${filesIn(output, "output")
        .map(({ at }) => at)
        .join(", ")}; a file is an output whole`,
    );
  }
  const placed = new Set(found.map(({ file }) => file));
  const elsewhere = filesIn(input, "input").filter(({ file }) => !placed.has(file));
  if (elsewhere.length > 0) {
    throw new Error(
      `${owner} takes a file at ${elsewhere.map(({ at }) => at).join(", ")}, where the door carries none: a file sits at a property of ${["input", ...form].join(".")}, or as the items of a list property there`,
    );
  }
  const positions = found.map(({ position }) => position);
  const unnamed = positions.find(({ key }) => !namesPart(key));
  if (unnamed !== undefined) {
    throw new Error(
      `${owner} takes a file at ${JSON.stringify([...form, unnamed.key])}, under a key no part's name carries: it is empty, or holds a ".", a quote, a backslash or a control character`,
    );
  }
  if (answers) return { files: { carries: "answers" }, shown: input };
  const [first, ...rest] = positions;
  if (first === undefined) return { files: { carries: "none" }, shown: input };
  return {
    files: { carries: "takes", form, positions: [first, ...rest] },
    shown: withDescriptors(input, placed),
  };
}

/** `schema` with each of `files` replaced by the descriptor an agent gives in its place. */
function withDescriptors(schema: JsonSchema, files: ReadonlySet<JsonSchema>): JsonSchema {
  const replace = (value: Json): Json => {
    if (isJsonArray(value)) return value.map(replace);
    if (!isJsonObject(value)) return value;
    if (files.has(value)) return descriptorSchema(value);
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]));
  };
  const shown = replace(schema);
  if (!isJsonObject(shown)) throw new Error("A schema replaced into no object");
  return shown;
}

/** The fields of the form `files` takes in `input`: none where it gives no object there. */
function formFields(files: Takes, input: Input | undefined): { readonly [key: string]: Input } {
  let value = input;
  for (const key of files.form) value = isRecord(value) ? value[key] : undefined;
  return isRecord(value) ? value : {};
}

/**
 * The parts an upload of `input` comes in, one per descriptor at each of the
 * positions `files` takes, or the sentence that names the first descriptor
 * that is not one. A position left out takes no part.
 */
export function partsOf(
  files: Takes,
  input: Json | undefined,
): { readonly parts: readonly Part[] } | { readonly refusal: string } {
  const fields = formFields(files, input);
  const parts: Part[] = [];
  for (const { key, many } of files.positions) {
    const given = fields[key];
    if (given === undefined) continue;
    const at = [...files.form, key].join(".");
    if (!many) {
      const read = descriptor(at, given);
      if ("refusal" in read) return read;
      parts.push({ ...read, key });
      continue;
    }
    if (!isList(given)) return { refusal: copy.notADescriptorList(at) };
    for (const [index, item] of given.entries()) {
      const read = descriptor(`${at}.${index}`, item);
      if ("refusal" in read) return read;
      parts.push({ ...read, key, index });
    }
  }
  return { parts };
}

function descriptor(
  part: string,
  given: Input,
): (Descriptor & { readonly part: string }) | { readonly refusal: string } {
  const bad = (field: keyof typeof copy.descriptorFields) => ({
    refusal: copy.badDescriptor(part, copy.descriptorFields[field]),
  });
  if (!isRecord(given)) return bad("whole");
  const { name, size, sha256, type } = given;
  if (typeof name !== "string" || name === "") return bad("name");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return bad("size");
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) return bad("sha256");
  if (type !== undefined && typeof type !== "string") return bad("type");
  return { part, name, size, sha256, ...(type === undefined ? {} : { type }) };
}

/**
 * `input` with each file of `arrived` in place of its descriptor: at its
 * key, or, for a list, the list's files in their parts' order. Every part
 * {@link partsOf} read arrived, so a list is its parts' files whole.
 */
export function filled(
  files: Takes,
  input: Json | undefined,
  arrived: readonly { readonly part: Part; readonly file: File }[],
): Input {
  const fields: { [key: string]: Input } = { ...formFields(files, input) };
  const lists = new Map<string, { readonly index: number; readonly file: File }[]>();
  for (const { part, file } of arrived) {
    if (part.index === undefined) fields[part.key] = file;
    else lists.set(part.key, [...(lists.get(part.key) ?? []), { index: part.index, file }]);
  }
  for (const [key, list] of lists) {
    fields[key] = list.toSorted((left, right) => left.index - right.index).map(({ file }) => file);
  }
  return placedAt(input, files.form, fields);
}

/** `value` with `placed` at `path`. */
function placedAt(value: Input | undefined, path: readonly string[], placed: Input): Input {
  const [key, ...rest] = path;
  if (key === undefined) return placed;
  const record = isRecord(value) ? value : {};
  return { ...record, [key]: placedAt(record[key], rest, placed) };
}
