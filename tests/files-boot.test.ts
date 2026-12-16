/**
 * Every shape of file the door cannot carry fails the boot, naming the
 * operation, before any person reaches it; and so does a door given files it
 * cannot use, or file operations and no files.
 */
import { describe, expect, test } from "bun:test";

import { initTRPC } from "@trpc/server";
import { Elysia, t } from "elysia";
import { z } from "zod";

import { catalogue, type Declared, type Kind } from "../src/catalogue";
import { formInput } from "../src/form";
import { fromElysia, fromTrpcRouter, koppeling, type FilesOptions } from "../src/index";
import type { JsonSchema } from "../src/json";
import { credential } from "./fixtures/api";
import { FILES_URL, memoryClaims, SECRET } from "./support/files";
import { ISSUER, JWKS_URL, RESOURCE } from "./support/identity";

const FILE = { type: "string", format: "binary" };

/** One operation, declared as an adapter would, taking `input` and answering `output`. */
function declared(kind: Kind, input: JsonSchema, output?: JsonSchema): Declared<null> {
  return {
    name: "documents.scan",
    area: "documents",
    kind,
    description: "De pakbon van een order.",
    written: true,
    destructive: false,
    idempotent: kind === "read",
    input: { schema: input },
    omittedInput: {},
    output: output === undefined ? undefined : { schema: output },
    run: async () => ({ value: null }),
  };
}

describe("a catalogue refuses each file shape the door cannot carry", () => {
  const rows: readonly (readonly [string, Declared<null>, string])[] = [
    [
      "a read that takes a file",
      declared("read", { type: "object", properties: { scan: FILE } }),
      'Operation "documents.scan" is a read that takes a file',
    ],
    [
      "a write that answers a file",
      declared("write", { type: "object", properties: {} }, FILE),
      'Operation "documents.scan" is a write that answers a file',
    ],
    [
      "an operation that takes and answers a file",
      declared("write", { type: "object", properties: { scan: FILE } }, FILE),
      'Operation "documents.scan" both takes and answers a file',
    ],
    [
      "an output with a file beside JSON",
      declared(
        "read",
        { type: "object", properties: {} },
        { type: "object", properties: { scan: FILE, pages: { type: "integer" } } },
      ),
      'Operation "documents.scan" answers a file beside JSON at output.properties.scan',
    ],
    [
      "a file in a list of objects",
      declared("write", {
        type: "object",
        properties: {
          pages: { type: "array", items: { type: "object", properties: { scan: FILE } } },
        },
      }),
      'Operation "documents.scan" takes a file at input.properties.pages.items.properties.scan, where the door carries none',
    ],
    [
      "a file as the whole input",
      declared("write", FILE),
      'Operation "documents.scan" takes a file at input, where the door carries none',
    ],
    [
      "a file at a key holding a dot",
      declared("write", { type: "object", properties: { "scan.pdf": FILE } }),
      'Operation "documents.scan" takes a file at ["scan.pdf"], under a key no part\'s name carries',
    ],
    [
      "a file at an empty key",
      declared("write", { type: "object", properties: { "": { type: "array", items: FILE } } }),
      'Operation "documents.scan" takes a file at [""], under a key no part\'s name carries',
    ],
  ];

  for (const [shape, operation, message] of rows) {
    test(shape, () => {
      expect(() => catalogue([operation], [])).toThrow(message);
    });
  }

  test("a write taking files at properties, and a read answering a file whole, are carried", () => {
    const { operations } = catalogue(
      [
        {
          ...declared("write", {
            type: "object",
            properties: { scan: FILE, photos: { type: "array", items: FILE } },
          }),
          name: "documents.upload",
        },
        declared("read", { type: "object", properties: {} }, FILE),
      ],
      [],
    );
    const write = operations.find(({ kind }) => kind === "write");
    const read = operations.find(({ kind }) => kind === "read");
    expect(write?.files).toEqual({
      carries: "takes",
      form: [],
      positions: [
        { key: "scan", many: false },
        { key: "photos", many: true },
      ],
    });
    expect(read?.files).toEqual({ carries: "answers" });
  });
});

describe("an adapter refuses a file its program's own client could not send", () => {
  const trpc = initTRPC.context<{ user: null }>().create();
  const fromRouter = (router: Parameters<typeof fromTrpcRouter>[0]) =>
    fromTrpcRouter(router, { contextFor: () => ({ user: null }) });

  test("a tRPC mutation taking a file whose input is not formInput(schema) alone", () => {
    const router = trpc.router({
      upload: trpc.procedure.input(z.object({ scan: z.file() })).mutation(() => null),
    });
    expect(() => fromRouter(router)).toThrow(
      'tRPC procedure "upload" takes a file, so its input is formInput(schema) from koppeling/form, alone',
    );
  });

  test("a tRPC formInput with a file below the top level", () => {
    const router = trpc.router({
      upload: trpc.procedure
        .input(formInput(z.object({ order: z.object({ scan: z.file() }) })))
        .mutation(() => null),
    });
    expect(() => fromRouter(router)).toThrow(
      'Operation "upload" takes a file at input.properties.order.properties.scan, where the door carries none: a file sits at a property of input, or as the items of a list property there',
    );
  });

  test.each([
    [
      "below the top level of its body",
      () =>
        new Elysia().post("/documents", () => null, {
          body: t.Object({ order: t.Object({ scan: t.File() }) }),
        }),
      'Operation "documents.post" takes a file at input.properties.body.properties.order.properties.scan',
    ],
    [
      "in its query",
      () => new Elysia().post("/documents", () => null, { query: t.Object({ scan: t.File() }) }),
      'Operation "documents.post" takes a file at input.properties.query.properties.scan',
    ],
    [
      "in its params",
      () =>
        new Elysia().post("/documents/:scan", () => null, {
          params: t.Object({ scan: t.File() }),
        }),
      'Operation "documents.scan.post" takes a file at input.properties.params.properties.scan',
    ],
    [
      "as its whole body",
      () => new Elysia().post("/documents", () => null, { body: t.File() }),
      'Operation "documents.post" takes a file at input.properties.body',
    ],
  ] as const)("an Elysia route with a file %s", (_, app, at) => {
    // Each of these booted and handed out an upload place no use could deliver.
    expect(() => fromElysia(app(), { credential, mount: "" })).toThrow(
      `${at}, where the door carries none: a file sits at a property of input.body, or as the items of a list property there`,
    );
  });

  test("an Elysia field beside a file that form text cannot fill", () => {
    const app = new Elysia().post("/documents", () => null, {
      body: t.Object({ orderId: t.Number(), scan: t.File() }),
    });
    expect(() => fromElysia(app, { credential, mount: "" })).toThrow(
      "body.orderId sits beside a file, so it comes as form text, which Elysia turns into no number, boolean or list; declare it t.Numeric, t.BooleanString, t.ArrayString or t.ObjectString",
    );
  });

  test("an Elysia route whose fields beside a file read from text boots", () => {
    const app = new Elysia().post("/documents", () => null, {
      body: t.Object({
        orderId: t.Numeric(),
        urgent: t.BooleanString(),
        tags: t.ArrayString(t.String()),
        address: t.ObjectString({ street: t.String() }),
        meta: t.Object({ by: t.String() }),
        note: t.String(),
        scan: t.File(),
      }),
    });
    expect(fromElysia(app, { credential, mount: "" }).operations).toHaveLength(1);
  });
});

describe("a koppeling refuses files it cannot use", () => {
  const fileRead = catalogue([declared("read", { type: "object", properties: {} }, FILE)], []);
  const boot = (files?: Partial<FilesOptions>) =>
    koppeling({
      catalogue: fileRead,
      glossary: "",
      resource: { url: RESOURCE, scopes: ["koppeling"] },
      identity: { issuer: ISSUER, jwksUrl: JWKS_URL, authorizationServer: ISSUER },
      actorFor: () => ({ actor: null }),
      log: () => {},
      ...(files === undefined
        ? {}
        : {
            files: {
              url: FILES_URL,
              secret: SECRET,
              maxBytes: 1_000,
              claim: memoryClaims().claim,
              ...files,
            },
          }),
    });

  test.each([
    [
      "no files beside an operation that carries one",
      undefined,
      'Operation "documents.scan" answers a file, and the koppeling was given no files: pass files to koppeling()',
    ],
    ["a secret shorter than 32 bytes", { secret: "kort" }, "files.secret is 4 bytes long"],
    ["no absolute URL", { url: "/api/mcp/file" }, 'files.url "/api/mcp/file" is no absolute URL'],
    ["no bytes", { maxBytes: 0 }, "files.maxBytes is 0"],
    ["a part of a byte", { maxBytes: 1.5 }, "files.maxBytes is 1.5"],
  ] as const)("%s", (_, files, message) => {
    expect(() => boot(files)).toThrow(message);
  });

  test("files beside an operation that carries one boot", () => {
    expect(typeof boot({}).file).toBe("function");
  });
});
