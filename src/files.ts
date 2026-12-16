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

/** A list of {@link Input}. */
export const isList = (value: Input | undefined): value is readonly Input[] => Array.isArray(value);

/**
 * A place in an operation's input that holds a file: a property, named by the
 * keys that lead to it, holding one file, or (`many`) a list of them.
 */
export interface FilePosition {
  readonly path: readonly string[];
  readonly many: boolean;
}

/** What one operation does with files: the positions it takes them at, and whether it answers one. */
export interface Files {
  readonly takes: readonly FilePosition[];
  readonly answers: boolean;
}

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
 * One file of an upload: where it goes in the input (a position's keys, and a
 * list's index after them), the multipart part it comes in (those joined with
 * `.`), and what the agent said it is.
 */
export interface Part extends Descriptor {
  readonly at: readonly (string | number)[];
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
 * The file positions of an input schema, found along its objects' properties
 * (an `allOf` part's included, as a procedure with several inputs writes
 * them): a property whose schema is a file, or a list whose items are. Each
 * position's file schema is returned beside it, to tell it from a file
 * anywhere else.
 */
function positionsOf(schema: JsonSchema, path: readonly string[] = []) {
  const found: { position: FilePosition; file: JsonSchema }[] = [];
  const parts = schema["allOf"];
  for (const part of isJsonArray(parts) ? parts.filter(isJsonObject) : []) {
    found.push(...positionsOf(part, path));
  }
  const properties = schema["properties"];
  for (const [key, child] of Object.entries(isJsonObject(properties) ? properties : {})) {
    if (!isJsonObject(child)) continue;
    const items = child["items"];
    if (isFileSchema(child))
      found.push({ position: { path: [...path, key], many: false }, file: child });
    else if (child["type"] === "array" && isJsonObject(items) && isFileSchema(items)) {
      found.push({ position: { path: [...path, key], many: true }, file: items });
    } else found.push(...positionsOf(child, [...path, key]));
  }
  return found;
}

/** The file positions of an input schema, as {@link filesOf} finds them. */
export const filePositions = (schema: JsonSchema): FilePosition[] =>
  positionsOf(schema).map(({ position }) => position);

/** Where in `schema` a file sits, as `input.a.items`, for every file schema in it. */
function filesIn(schema: Json, at: string): { readonly at: string; readonly file: JsonObject }[] {
  if (isJsonArray(schema)) return schema.flatMap((item, index) => filesIn(item, `${at}[${index}]`));
  if (!isJsonObject(schema)) return [];
  if (isFileSchema(schema)) return [{ at, file: schema }];
  return Object.entries(schema).flatMap(([key, child]) => filesIn(child, `${at}.${key}`));
}

/**
 * What `operation` does with files, read from its input and output schemas,
 * and its input as `describe` shows it: each file position a descriptor.
 * Every shape the door cannot carry throws, naming the operation: a read that
 * takes a file, a write that answers one, an operation that does both, an
 * output that mixes a file with JSON, and a file anywhere but at a position,
 * or at a position under a key no part's name carries.
 */
export function filesOf(
  operation: { readonly name: string; readonly kind: Kind },
  input: JsonSchema,
  output: JsonSchema | undefined,
): { readonly files: Files; readonly shown: JsonSchema } {
  const owner = `Operation "${operation.name}"`;
  const found = positionsOf(input);
  const answers = isFileSchema(output);
  const takes = found.map(({ position }) => position);
  if (takes.length > 0 && answers) throw new Error(`${owner} both takes and answers a file`);
  if (takes.length > 0 && operation.kind === "read") {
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
      `${owner} takes a file at ${elsewhere.map(({ at }) => at).join(", ")}, where the door carries none: a file sits at a property of an object, or as the items of a list there`,
    );
  }
  const unnamed = takes.find(({ path }) => !path.every(namesPart));
  if (unnamed !== undefined) {
    throw new Error(
      `${owner} takes a file at ${JSON.stringify(unnamed.path)}, under a key no part's name carries: it is empty, or holds a ".", a quote, a backslash or a control character`,
    );
  }
  return {
    files: { takes, answers },
    shown: takes.length > 0 ? withDescriptors(input, placed) : input,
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

/** The value at `path` in `input`, or undefined where any step is missing. */
function valueAt(input: Input | undefined, path: readonly string[]): Input | undefined {
  let value = input;
  for (const key of path) value = isRecord(value) ? value[key] : undefined;
  return value;
}

/**
 * The parts an upload of `input` comes in, one per descriptor at each of
 * `positions`, or the sentence that names the first descriptor that is not
 * one. A position left out takes no part.
 */
export function partsOf(
  positions: readonly FilePosition[],
  input: Json | undefined,
): { readonly parts: readonly Part[] } | { readonly refusal: string } {
  const parts: Part[] = [];
  for (const { path, many } of positions) {
    const given = valueAt(input, path);
    if (given === undefined) continue;
    if (!many) {
      const read = descriptor(path, given);
      if ("refusal" in read) return read;
      parts.push(read);
      continue;
    }
    if (!isList(given)) return { refusal: copy.notADescriptorList(path.join(".")) };
    for (const [index, item] of given.entries()) {
      const read = descriptor([...path, index], item);
      if ("refusal" in read) return read;
      parts.push(read);
    }
  }
  return { parts };
}

function descriptor(
  at: readonly (string | number)[],
  given: Input,
): Part | { readonly refusal: string } {
  const part = at.join(".");
  const bad = (field: keyof typeof copy.descriptorFields) => ({
    refusal: copy.badDescriptor(part, copy.descriptorFields[field]),
  });
  if (!isRecord(given)) return bad("whole");
  const { name, size, sha256, type } = given;
  if (typeof name !== "string" || name === "") return bad("name");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return bad("size");
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) return bad("sha256");
  if (type !== undefined && typeof type !== "string") return bad("type");
  return { at, part, name, size, sha256, ...(type === undefined ? {} : { type }) };
}

/** `input` with each of `arrived`'s files in place of the descriptor at its part's place. */
export function filled(
  input: Json | undefined,
  arrived: readonly { readonly at: readonly (string | number)[]; readonly file: File }[],
): Input | undefined {
  let value: Input | undefined = input;
  for (const { at, file } of arrived) value = withFileAt(value, at, file);
  return value;
}

/** `value` with `file` at `at`, which {@link partsOf} read from that same value. */
function withFileAt(value: Input | undefined, at: readonly (string | number)[], file: File): Input {
  const [step, ...rest] = at;
  if (step === undefined) return file;
  if (typeof step === "number" && isList(value)) {
    return value.map((item, index) => (index === step ? withFileAt(item, rest, file) : item));
  }
  if (typeof step === "string" && isRecord(value)) {
    return { ...value, [step]: withFileAt(value[step], rest, file) };
  }
  throw new Error(`A part's place ${at.join(".")} is not in the input it was read from`);
}
