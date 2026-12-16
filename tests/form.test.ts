/**
 * koppeling/form: toFormData builds the one form a tRPC mutation that takes
 * files is sent, and formInput reads it back into the input it was built
 * from, in process and across HTTP; the built entry stands alone in a host.
 */
import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check } from "@gokayo43/dev-config/property";
import {
  array,
  asyncProperty,
  constantFrom,
  dictionary,
  json,
  oneof,
  record,
  string,
  stringMatching,
  uint8Array,
  type Arbitrary,
} from "fast-check";

import { formInput, toFormData, type StandardSchemaV1 } from "../src/form";
import { toJson } from "../src/json";

/** A schema that accepts whatever the form decodes to, so the form's own reading is what is graded. */
const anything: StandardSchemaV1<unknown, unknown> = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) },
};

const read = (form: FormData) => formInput(anything)["~standard"].validate(form);

/** A value with each file replaced by its name, type and bytes, to compare files by what they hold. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- reads whatever the form decoded to, which is what the case grades
async function plain(value: unknown): Promise<unknown> {
  if (value instanceof File) {
    return {
      name: value.name,
      type: value.type,
      bytes: [...new Uint8Array(await value.arrayBuffer())],
    };
  }
  if (Array.isArray(value)) return Promise.all(value.map(plain));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await plain(item)])),
    );
  }
  return value;
}

const files = (names: Arbitrary<string>, types: Arbitrary<string>) =>
  record({ name: names, type: types, bytes: uint8Array({ maxLength: 64 }) }).map(
    ({ name, type, bytes }) => new File([bytes], name, { type }),
  );

/**
 * Inputs of any shape the form carries: at each key a part's name carries
 * (not empty, and no `.`, `"`, `\` or control character), a file, a list of
 * files, or any JSON.
 */
const inputs = (file: Arbitrary<File>) =>
  dictionary(
    string({ unit: "grapheme", minLength: 1, maxLength: 8 }).map((key) =>
      // oxlint-disable-next-line no-control-regex -- control characters are what a key may not hold
      key.replaceAll(/[."\\\x00-\x1F\x7F]/g, "_"),
    ),
    oneof(
      file,
      array(file, { minLength: 1, maxLength: 3 }),
      json({ maxDepth: 2 }).map((text) => toJson(JSON.parse(text))),
    ),
    { maxKeys: 5 },
  );

test("formInput reads toFormData's form back into the input it was built from", async () => {
  await check(
    asyncProperty(
      inputs(files(string({ maxLength: 12 }), constantFrom("", "application/pdf", "x/made-up"))),
      async (input) => {
        const decoded = await read(toFormData(input));
        expect("value" in decoded).toBe(true);
        expect(await plain("value" in decoded ? decoded.value : undefined)).toEqual(
          await plain(input),
        );
      },
    ),
    {
      reach: {
        enters: (input) =>
          Object.entries(input).map(([key, value]) =>
            value instanceof File
              ? key === "input"
                ? "a file at the key the JSON part has"
                : "a file"
              : Array.isArray(value) &&
                  value.length > 0 &&
                  value.every((item) => item instanceof File)
                ? "a list of files"
                : "JSON",
          ),
        cases: {
          "a file": [{ scan: new File(["%PDF"], "pakbon.pdf", { type: "application/pdf" }) }],
          "a list of files": [{ photos: [new File(["a"], "a.jpg"), new File(["b"], "b.jpg")] }],
          "a file at the key the JSON part has": [{ input: new File(["x"], "invoer.txt") }],
          JSON: [{ orderId: 1001, photos: [], note: null }],
        },
      },
    },
  );
});

test("the form reads the same after it crossed HTTP, for files a client's parser keeps as they are", async () => {
  // Bun 1.4.4's multipart parser writes a file name's `"` as `%22` and takes a
  // file's type from its name's extension alone, whatever the part declares,
  // so each name here is plain and ends in its type's extension.
  await check(
    asyncProperty(
      inputs(
        constantFrom(["pdf", "application/pdf"], ["png", "image/png"]).chain(([extension, type]) =>
          files(
            stringMatching(new RegExp(`^[a-z0-9 _-]{1,12}\\.${extension}$`)),
            constantFrom(type),
          ),
        ),
      ),
      async (input) => {
        const sent = new Response(toFormData(input));
        const type = sent.headers.get("content-type") ?? "";
        const arrived = await new Response(await sent.arrayBuffer(), {
          headers: { "content-type": type },
        }).formData();
        const decoded = await formInput(anything)["~standard"].validate(arrived);
        expect(await plain("value" in decoded ? decoded.value : undefined)).toEqual(
          await plain(input),
        );
      },
    ),
  );
});

test("toFormData refuses a file the form has no part for", () => {
  const file = new File(["x"], "pakbon.pdf");
  expect(() => toFormData({ order: { scan: file } })).toThrow(
    'toFormData: a file at "scan" sits below the input\'s own keys',
  );
  expect(() => toFormData({ photos: [file, "geen bestand"] })).toThrow(
    'toFormData: a file at "0" sits below the input\'s own keys',
  );
  // Each key is one a part's name loses on its way through Bun's parser (or
  // ours), so a file there would never arrive under it.
  for (const key of [
    "scan.pdf",
    "",
    'pakbon "1"',
    "pakbon\n1",
    "pakbon\r1",
    "pakbon\\",
    "pak\u0000bon",
  ]) {
    for (const value of [file, [file]]) {
      expect(() => toFormData({ [key]: value })).toThrow(
        `toFormData: the file at ${JSON.stringify(key)} sits under a key no part's name carries`,
      );
    }
  }
});

test("formInput refuses a form toFormData would not have built, saying why", async () => {
  const file = new File(["x"], "pakbon.pdf");
  const formOf = (parts: readonly (readonly [string, string | File])[]) => {
    const form = new FormData();
    for (const [name, value] of parts) form.append(name, value);
    return form;
  };
  const rows: readonly (readonly [unknown, string])[] = [
    [{ scan: file }, "The input is no FormData: build it with toFormData from koppeling/form."],
    [formOf([["scan", file]]), 'The form has no text part "input".'],
    [
      formOf([
        ["input", "{}"],
        ["note", "x"],
      ]),
      'The form has a text part "note"; it has one text part, "input".',
    ],
    [
      formOf([
        ["input", "{}"],
        ["input", "{}"],
      ]),
      'The form has a text part "input"; it has one text part, "input".',
    ],
    [formOf([["input", "{"]]), 'The form\'s "input" part is no JSON.'],
    [formOf([["input", "[]"]]), 'The form\'s "input" part is no JSON object.'],
    [
      formOf([
        ["input", '{"scan":1}'],
        ["scan", file],
      ]),
      'The form gives "scan" twice.',
    ],
    [
      formOf([
        ["input", "{}"],
        ["scan", file],
        ["scan", file],
      ]),
      'The form gives "scan" twice.',
    ],
    [
      formOf([
        ["input", '{"photos":[]}'],
        ["photos.0", file],
      ]),
      'The form gives "photos" twice.',
    ],
    [
      formOf([
        ["input", "{}"],
        ["photos.1", file],
      ]),
      'The form\'s files of "photos" skip an index.',
    ],
    [
      formOf([
        ["input", "{}"],
        ["photos.0", file],
        ["photos.0", file],
      ]),
      'The form has the file part "photos.0" twice.',
    ],
    [
      formOf([
        ["input", "{}"],
        ["photos.01", file],
      ]),
      'The form has a file part "photos.01", which names no key.',
    ],
  ];
  for (const [form, message] of rows) {
    expect(await formInput(anything)["~standard"].validate(form)).toEqual({
      issues: [{ message }],
    });
  }
});

test("the built koppeling/form runs in a host that installed nothing else", async () => {
  const host = await mkdtemp(join(tmpdir(), "koppeling-form-"));
  try {
    const installed = join(host, "node_modules", "koppeling");
    await mkdir(join(installed, "dist"), { recursive: true });
    const root = join(import.meta.dir, "..");
    await cp(join(root, "dist", "form.js"), join(installed, "dist", "form.js"));
    await cp(join(root, "package.json"), join(installed, "package.json"));
    await writeFile(
      join(host, "host.ts"),
      `
import { formInput, toFormData } from "koppeling/form";
const schema = { "~standard": { version: 1, vendor: "host", validate: (value) => ({ value }) } };
const read = await formInput(schema)["~standard"].validate(
  toFormData({ orderId: 1001, scan: new File(["%PDF"], "pakbon.pdf") }),
);
console.log(JSON.stringify({ orderId: read.value.orderId, scan: read.value.scan.name }));
`,
    );
    const child = Bun.spawn([process.execPath, "--no-install", "host.ts"], {
      cwd: host,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(error).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ orderId: 1001, scan: "pakbon.pdf" });
  } finally {
    await rm(host, { recursive: true, force: true });
  }
}, 30_000);
