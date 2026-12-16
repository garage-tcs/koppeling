#!/usr/bin/env bun
/**
 * bin/walk.ts: how an agent meets the fixture programs through the door.
 *
 *     bun run walk
 *
 * Starts both fixture doors in memory, connects an MCP client to each, and for
 * every phrasing in tests/fixtures/phrasings.txt prints what `find` answers
 * and what `list` answers for the area of find's first operation (the area an
 * agent would open next), or the areas when find found nothing. Then, through
 * a door that carries files, one upload and one download as an agent makes
 * them: the write's upload place, the POST of the bytes, the read's download
 * link and its GET. Plain text, one block per phrasing and one per file step,
 * read in full by a person rather than by a test.
 */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";

import { instructionsFor, type Directory } from "../src/directory";
import { reporter } from "../src/events";
import { Pages } from "../src/pages";
import { mcpServer } from "../src/tools";
import {
  apiCaller,
  apiDirectory,
  warehouseAdmin,
  warehouseDirectory,
} from "../tests/fixtures/doors";
import { glossary } from "../tests/fixtures/warehouse";
import {
  descriptorOf,
  files,
  filesDoor,
  formOf,
  posted,
  warehouseProgram,
} from "../tests/support/files";
import { identityProvider } from "../tests/support/identity";

async function connect<Actor>(directory: Directory<Actor>, words: string, actor: Actor) {
  const session = {
    directory,
    actor,
    claims: walker,
    report: reporter(undefined),
    pages: new Pages(),
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcpServer(session, instructionsFor(words, directory)).connect(serverSide);
  const client = new Client({ name: "walk", version: "1" });
  await client.connect(clientSide);
  return client;
}

const walker = { sub: "walk", name: "bin/walk.ts", via: "bin/walk.ts" };
const warehouse = warehouseDirectory();
const api = apiDirectory();
const doors = [
  { name: "warehouse", client: await connect(warehouse, glossary, warehouseAdmin) },
  { name: "api", client: await connect(api, "", apiCaller) },
];

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

const Found = z.object({
  operations: z.array(
    z.object({
      name: z.string(),
      area: z.string(),
      kind: z.string(),
      summary: z.string(),
    }),
  ),
  message: z.string().optional(),
});

const phrasings = (
  await Bun.file(new URL("../tests/fixtures/phrasings.txt", import.meta.url)).text()
)
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean);

const out: string[] = [];
for (const phrasing of phrasings) {
  out.push(`== ${phrasing}`);
  for (const door of doors) {
    const answer = await door.client.callTool({ name: "find", arguments: { words: phrasing } });
    const found = Found.parse(answer.structuredContent);
    out.push(`-- ${door.name}: find`);
    const operations = found.operations;
    if (operations.length === 0) out.push(`   ${found.message ?? ""}`);
    operations.forEach((operation, rank) =>
      out.push(`   ${rank + 1}. ${operation.name} (${operation.kind}) ${operation.summary}`),
    );
    const area = operations[0]?.area;
    const listed = await door.client.callTool({
      name: "list",
      arguments: area === undefined ? {} : { area },
    });
    out.push(`-- ${door.name}: list ${area ?? "(no area)"}`);
    out.push(
      ...textOf(listed)
        .split("\n")
        .map((line) => `   ${line}`),
    );
  }
  out.push("");
}
for (const door of doors) await door.client.close();

const Place = z.object({ upload: z.object({ url: z.string() }) });
const Link = z.object({ download: z.object({ url: z.string() }) });
const provider = await identityProvider();
try {
  const fileDoor = filesDoor(warehouseProgram, provider);
  const client = await fileDoor.client();
  const { scan, photos } = files();
  const input = {
    orderId: 1001,
    scan: await descriptorOf(scan),
    photos: await Promise.all(photos.map(descriptorOf)),
  };
  out.push("== files: upload", `-- write documents.upload ${JSON.stringify(input)}`);
  const write = await client.callTool({
    name: "write",
    arguments: { name: "documents.upload", input },
  });
  out.push(`   ${JSON.stringify(write.structuredContent)}`);
  const { url: place } = Place.parse(write.structuredContent).upload;
  const form = formOf([
    ["scan", scan],
    ...photos.map((photo, index): [string, File] => [`photos.${index}`, photo]),
  ]);
  const uploaded = await fileDoor.door.file(await posted(place, form));
  out.push(`-- POST upload place`, `   ${uploaded.status} ${await uploaded.text()}`, "");

  out.push("== files: download", `-- read documents.scan {"documentId":7000}`);
  const read = await client.callTool({
    name: "read",
    arguments: { name: "documents.scan", input: { documentId: 7000 } },
  });
  out.push(`   ${JSON.stringify(read.structuredContent)}`);
  const { url: link } = Link.parse(read.structuredContent).download;
  const downloaded = await fileDoor.door.file(new Request(link));
  out.push(
    `-- GET download link`,
    `   ${downloaded.status}`,
    ...[...downloaded.headers].map(([name, value]) => `   ${name}: ${value}`),
    `   ${await downloaded.text()}`,
  );
  await client.close();
} finally {
  provider[Symbol.dispose]();
}
process.stdout.write(`${out.join("\n")}\n`);
