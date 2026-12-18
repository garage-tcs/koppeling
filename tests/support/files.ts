/**
 * A door that carries files, built in a case over either fixture program,
 * with what a file scenario needs around it: the claim port's in-memory
 * adapter, the program's documents, every event, and the requests an agent
 * makes of an upload place or a download link.
 */
import type { Client } from "@modelcontextprotocol/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createLocalJWKSet } from "jose";
import { z } from "zod";

import { toFormData } from "../../src/form";
import {
  fromElysia,
  fromTrpcRouter,
  koppeling,
  type ActorDecision,
  type Catalogue,
  type Json,
  type KoppelingEvent,
} from "../../src/index";
import { isJsonObject } from "../../src/json";
import { credential, documentsApp, type ApiActor } from "../fixtures/api";
import { documents, type Documents } from "../fixtures/documents";
import { apiCaller, warehouseAdmin } from "../fixtures/doors";
import { contextFor, documentsRouter, type WarehouseActor } from "../fixtures/warehouse";
import { clientOf } from "./client";
import { ISSUER, RESOURCE, type identityProvider } from "./identity";

export const FILES_URL = "https://wms.example/api/mcp/file";
export const SECRET = "een geheim van ruim tweeëndertig bytes, voor de suite";
export const MAX_BYTES = 100_000;

type Provider = Awaited<ReturnType<typeof identityProvider>>;

/**
 * The claim port's in-memory adapter: true the first time an id is seen,
 * false ever after; `claimed` opens at the first claim.
 */
export function memoryClaims() {
  const seen = new Set<string>();
  const claimed = Promise.withResolvers<void>();
  return {
    seen,
    claimed: claimed.promise,
    claim: (id: string) => {
      claimed.resolve();
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    },
  };
}

/** The fields of one document upload as an agent fills them, each file a descriptor. */
export interface UploadFields {
  readonly orderId: number;
  readonly note?: string;
  readonly scan?: Json;
  readonly photos?: Json;
}

/** One fixture program's documents, as the file scenarios meet them through the door. */
export interface Program<Actor> {
  readonly name: string;
  readonly catalogue: (store: Documents) => Catalogue<Actor>;
  readonly actor: Actor;
  readonly upload: string;
  readonly scan: string;
  readonly raw: string;
  /** The `write` input of an upload of `fields`. */
  readonly uploadInput: (fields: UploadFields) => Json;
  /** The `read` input of a document's scan. */
  readonly scanInput: (documentId: number) => Json;
  /** The schema of the upload's fields, within its input's schema. */
  readonly fields: (input: Json) => Json | undefined;
  /** The part a file at `key` of the upload comes in. */
  readonly part: (key: string) => string;
  /**
   * The type a `.jpg` file whose descriptor names none reaches the program as.
   * An Elysia route reads the multipart body through Bun, whose parser (1.4.4)
   * takes a file's type from its name's extension alone.
   */
  readonly untypedJpeg: string;
  /** A client's own upload of `upload`, to the program's own HTTP handler over `store`. */
  readonly direct: (store: Documents, upload: DirectUpload) => Promise<Response>;
}

/** One document upload as a client of the program sends it, its files as files. */
interface DirectUpload {
  readonly orderId: number;
  readonly note?: string;
  readonly scan: File;
  readonly photos: readonly File[];
}

const withoutUndefined = (fields: UploadFields): Json =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

export const warehouseProgram: Program<WarehouseActor> = {
  name: "tRPC",
  catalogue: (store) => fromTrpcRouter(documentsRouter(store), { contextFor }),
  actor: warehouseAdmin,
  upload: "documents.upload",
  scan: "documents.scan",
  raw: "documents.raw",
  uploadInput: withoutUndefined,
  fields: (input) => input,
  scanInput: (documentId) => ({ documentId }),
  part: (key) => key,
  untypedJpeg: "application/octet-stream",
  direct: (store, upload) =>
    fetchRequestHandler({
      router: documentsRouter(store),
      endpoint: "/trpc",
      req: new Request("https://wms.example/trpc/documents.upload", {
        method: "POST",
        body: toFormData({ ...upload, photos: [...upload.photos] }),
      }),
      createContext: () => contextFor(warehouseAdmin),
    }),
};

export const apiProgram: Program<ApiActor> = {
  name: "Elysia",
  catalogue: (store) => fromElysia(documentsApp(store), { credential, mount: "/api/v1" }),
  actor: apiCaller,
  upload: "documents.post",
  scan: "documents.id.scan.get",
  raw: "documents.id.raw.get",
  uploadInput: (fields) => ({ body: withoutUndefined(fields) }),
  fields: (input) =>
    isJsonObject(input) && isJsonObject(input["properties"])
      ? input["properties"]["body"]
      : undefined,
  scanInput: (documentId) => ({ params: { id: documentId } }),
  part: (key) => `body.${key}`,
  untypedJpeg: "image/jpeg",
  direct: (store, upload) => {
    // A browser's form: every field as text, each photo a part of one name.
    const form = new FormData();
    form.append("orderId", String(upload.orderId));
    if (upload.note !== undefined) form.append("note", upload.note);
    form.append("scan", upload.scan);
    for (const photo of upload.photos) form.append("photos", photo);
    return documentsApp(store).handle(
      new Request("https://api.example/api/v1/documents", {
        method: "POST",
        headers: credential(apiCaller),
        body: form,
      }),
    );
  },
};

/** The door over `program`'s documents, with files, deciding each person by `decide`. */
export function filesDoor<Actor>(
  program: Program<Actor>,
  provider: Provider,
  given: {
    readonly store?: Documents;
    readonly claims?: { readonly claim: (id: string, expires: Date) => boolean | Promise<boolean> };
    readonly resource?: string;
    readonly secret?: string;
  } = {},
) {
  const store = given.store ?? documents();
  const events: KoppelingEvent[] = [];
  const claims = given.claims ?? memoryClaims();
  const asked: { decide: () => ActorDecision<Actor> } = {
    decide: () => ({ actor: program.actor }),
  };
  const door = koppeling({
    catalogue: program.catalogue(store),
    glossary: "",
    resource: { url: given.resource ?? RESOURCE, scopes: ["koppeling"] },
    identity: {
      issuer: ISSUER,
      keys: createLocalJWKSet(provider.jwks()),
      authorizationServer: ISSUER,
    },
    actorFor: () => asked.decide(),
    log: (event) => events.push(event),
    files: {
      url: FILES_URL,
      secret: given.secret ?? SECRET,
      maxBytes: MAX_BYTES,
      claim: (id, expires) => claims.claim(id, expires),
    },
  });
  return {
    door,
    store,
    events,
    claims,
    /** Decides every person from now on as `decide` says. */
    decide(decide: () => ActorDecision<Actor>) {
      asked.decide = decide;
    },
    /** An MCP client of this door, bearing a fresh token. */
    async client() {
      return clientOf(
        door.handle,
        await provider.token({ name: "Beheerder Een", via: "Claude" }),
        "modern",
      );
    },
  };
}

/** The JSON a door.file answer carries. */
export const json = async (response: Response): Promise<{ status: number; body: unknown }> => ({
  status: response.status,
  body: await response.json(),
});

/**
 * Waits at a latch the door's own seam opens, then lets the door's promises
 * settle, without moving time: the point a fake-timed case moves the clock
 * from, once the door's time limit is set.
 */
export async function reached(latch: Promise<void>) {
  await latch;
  for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
}

/** A file's descriptor, as an agent writes it; its type left out where the file has none. */
export async function descriptorOf(
  file: File,
): Promise<{ name: string; size: number; sha256: string; type?: string }> {
  return {
    name: file.name,
    size: file.size,
    sha256: await sha256(file),
    ...(file.type === "" ? {} : { type: file.type }),
  };
}

export async function sha256(file: Blob): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const Upload = z.object({
  upload: z.object({
    url: z.string(),
    method: z.literal("POST"),
    expires: z.string(),
    parts: z.array(
      z.object({ part: z.string(), name: z.string(), size: z.number(), sha256: z.string() }),
    ),
  }),
  message: z.string(),
});

const Download = z.object({
  download: z.object({ url: z.string(), method: z.literal("GET"), expires: z.string() }),
  message: z.string(),
});

/** The upload place a `write` answered. */
export async function uploadPlace(client: Client, name: string, input: Json) {
  const answer = await client.callTool({ name: "write", arguments: { name, input } });
  return Upload.parse(answer.structuredContent).upload;
}

/** The download link a `read` answered. */
export async function downloadLink(client: Client, name: string, input: Json) {
  const answer = await client.callTool({ name: "read", arguments: { name, input } });
  return Download.parse(answer.structuredContent).download;
}

/** A form's bytes as a client sends them, and the content type naming its boundary. */
export async function encoded(form: FormData) {
  const response = new Response(form);
  // Bun writes the boundary into the content type only until the body is read.
  const type = response.headers.get("content-type") ?? "";
  return { bytes: new Uint8Array(await response.arrayBuffer()), type };
}

/** A form of one file part per `[part, file]`, as `curl -F part=@file` sends it. */
export function formOf(parts: readonly (readonly [string, Blob])[]): FormData {
  const form = new FormData();
  for (const [part, file] of parts) form.append(part, file);
  return form;
}

/** The POST of `form` to an upload place, with its exact length unless `headers` say otherwise. */
export async function posted(
  url: string,
  form: FormData,
  headers: { readonly [name: string]: string | null } = {},
): Promise<Request> {
  const { bytes, type } = await encoded(form);
  const sent = new Headers({ "content-type": type, "content-length": String(bytes.length) });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) sent.delete(name);
    else sent.set(name, value);
  }
  return new Request(url, { method: "POST", headers: sent, body: bytes });
}

/** The scan and photos every scenario sends, with invented bytes. */
export function files() {
  return {
    scan: new File(["%PDF-1.7 pakbon 1001"], "pakbon 1001.pdf", {
      type: "application/pdf",
    }),
    photos: [
      new File([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], "schade-voor.jpg", {
        type: "image/jpeg",
      }),
      new File([new Uint8Array([0xff, 0xd8, 0xff, 4, 5])], "schade-achter.jpg"),
    ],
  };
}
