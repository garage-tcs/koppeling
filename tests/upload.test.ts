/**
 * What door.file takes of a request before anything runs: parts exactly the
 * sealed ones, a body exactly its declared length, a seal that is whole and
 * unexpired, the method its kind names, and a person the host can still
 * decide. Every refusal after the claim spends the place and changes nothing.
 */
import { expect, setSystemTime, test } from "bun:test";

import { check } from "@gokayo43/dev-config/property";
import { asyncProperty, constantFrom, nat, record, uint8Array } from "fast-check";
import { z } from "zod";

import { copy } from "../src/copy";
import { PART_ALLOWANCE } from "../src/file-door";
import { SEAL_SECONDS } from "../src/seal";
import {
  descriptorOf,
  downloadLink,
  encoded,
  files,
  filesDoor,
  formOf,
  posted,
  uploadPlace,
  warehouseProgram,
} from "./support/files";
import { identityProvider } from "./support/identity";

/** A door with one upload place minted for a scan and two photos, and the files it was minted for. */
async function placed(provider: Awaited<ReturnType<typeof identityProvider>>) {
  const door = filesDoor(warehouseProgram, provider);
  const { scan, photos } = files();
  const client = await door.client();
  const place = await uploadPlace(client, "documents.upload", {
    orderId: 1001,
    scan: await descriptorOf(scan),
    photos: await Promise.all(photos.map(descriptorOf)),
  });
  await client.close();
  const sealed: (readonly [string, File])[] = [
    ["scan", scan],
    ...photos.map((photo, index): [string, File] => [`photos.${index}`, photo]),
  ];
  return { door, place, sealed };
}

const CHANGES = [
  "added",
  "dropped",
  "renamed",
  "twice",
  "longer",
  "shorter",
  "byte",
  "text",
] as const;

/** The sealed parts with one part changed as `change` says. */
function changed(
  sealed: readonly (readonly [string, File])[],
  change: (typeof CHANGES)[number],
  pick: number,
  extra: Uint8Array<ArrayBuffer>,
): (readonly [string, string | File])[] {
  const at = pick % sealed.length;
  const [name, file] = sealed[at] ?? ["scan", new File([], "")];
  const others = sealed.filter((_, index) => index !== at);
  switch (change) {
    case "added":
      return [...sealed, ["bijlage", new File([extra], "bijlage.bin")]];
    case "dropped":
      return others;
    case "renamed":
      return [...others, [`${name}x`, file]];
    case "twice":
      return [...sealed, [name, file]];
    case "longer":
      return [
        ...others,
        [name, new File([file, extra.length > 0 ? extra : new Uint8Array([0])], file.name)],
      ];
    case "shorter":
      return [
        ...others,
        [
          name,
          new File([file.slice(0, Math.max(0, file.size - 1 - (extra.length % 3)))], file.name),
        ],
      ];
    case "byte":
      return [
        ...others,
        [name, new File([file.slice(0, file.size - 1), new Uint8Array([0xff])], file.name)],
      ];
    case "text":
      return [...others, [name, "pakbon"]];
  }
}

test("a form whose parts are not exactly the sealed ones, byte for byte, spends the place and runs nothing", async () => {
  using provider = await identityProvider();
  await check(
    asyncProperty(
      record({
        change: constantFrom(...CHANGES),
        pick: nat(),
        extra: uint8Array({ maxLength: 16 }).map((bytes) => new Uint8Array(bytes)),
      }),
      async ({ change, pick, extra }) => {
        const { door, place, sealed } = await placed(provider);
        const form = new FormData();
        for (const [name, value] of changed(sealed, change, pick, extra)) form.append(name, value);

        const answer = await door.door.file(await posted(place.url, form));
        const retried = await door.door.file(await posted(place.url, formOf(sealed)));

        expect(answer.status).toBe(400);
        const { error } = z.object({ error: z.string() }).parse(await answer.json());
        expect(error.endsWith(copy.uploadSpent)).toBe(true);
        expect(retried.status).toBe(409);
        expect(door.store.received).toEqual([]);
        expect(door.events).toEqual([]);
      },
    ),
    { numRuns: 40 },
  );
});

test("each way a form's parts differ is named", async () => {
  using provider = await identityProvider();
  const size = files().scan.size;
  const rows = [
    ["added", [copy.partUnknown("bijlage")]],
    ["dropped", [copy.partMissing("scan")]],
    ["renamed", [copy.partUnknown("scanx"), copy.partMissing("scan")]],
    ["twice", [copy.partTwice("scan")]],
    ["longer", [copy.partSize("scan", size + 1, size)]],
    ["shorter", [copy.partSize("scan", size - 2, size)]],
    ["byte", [copy.partSha("scan")]],
    ["text", [copy.partNotFile("scan")]],
  ] as const;
  for (const [change, problems] of rows) {
    const { door, place, sealed } = await placed(provider);
    const form = new FormData();
    for (const [name, value] of changed(sealed, change, 0, new Uint8Array([1]))) {
      form.append(name, value);
    }
    expect(await (await door.door.file(await posted(place.url, form))).json()).toEqual({
      error: `${copy.partsMismatch(["scan", "photos.0", "photos.1"], problems)} ${copy.uploadSpent}`,
    });
  }
});

test("a body longer or shorter than its Content-Length spends the place and runs nothing", async () => {
  using provider = await identityProvider();
  for (const declared of [-1, 1]) {
    const { door, place, sealed } = await placed(provider);
    const { bytes, type } = await encoded(formOf(sealed));
    const request = new Request(place.url, {
      method: "POST",
      headers: { "content-type": type, "content-length": String(bytes.length + declared) },
      body: bytes,
    });

    const answer = await door.door.file(request);

    expect({ status: answer.status, body: await answer.json() }).toEqual({
      status: 400,
      body: { error: `${copy.bodyNotLength} ${copy.uploadSpent}` },
    });
    expect((await door.door.file(await posted(place.url, formOf(sealed)))).status).toBe(409);
    expect(door.store.received).toEqual([]);
  }
});

test("a link that is altered, under another path, expired or used with another method opens nothing", async () => {
  using provider = await identityProvider();
  const { door, place, sealed } = await placed(provider);
  door.store.saved.set(7000, { orderId: 1001, scan: files().scan, photos: [] });
  const client = await door.client();
  const link = await downloadLink(client, "documents.scan", { documentId: 7000 });
  await client.close();
  const seal = link.url.slice(link.url.lastIndexOf("/") + 1);
  const answer = async (request: Request) => {
    const response = await door.door.file(request);
    return {
      status: response.status,
      allow: response.headers.get("allow"),
      body: await response.json(),
    };
  };

  const refused = [
    await answer(new Request(`${link.url.slice(0, -1)}${link.url.endsWith("A") ? "B" : "A"}`)),
    await answer(new Request(`https://wms.example/api/mcp/elders/${seal}`)),
    await answer(new Request(`${link.url}/extra`)),
    await answer(new Request(link.url, { method: "HEAD" })),
    await answer(new Request(place.url)),
  ];
  setSystemTime(new Date(Date.now() + SEAL_SECONDS * 1000));
  try {
    refused.push(await answer(new Request(link.url)));
    refused.push(await answer(await posted(place.url, formOf(sealed))));
  } finally {
    setSystemTime();
  }

  expect(refused).toEqual([
    { status: 404, allow: null, body: { error: copy.sealInvalid } },
    { status: 404, allow: null, body: { error: copy.sealInvalid } },
    { status: 404, allow: null, body: { error: copy.sealInvalid } },
    { status: 405, allow: "GET", body: { error: copy.wrongMethod("GET") } },
    { status: 405, allow: "POST", body: { error: copy.wrongMethod("POST") } },
    { status: 410, allow: null, body: { error: copy.sealExpired } },
    { status: 410, allow: null, body: { error: copy.sealExpired } },
  ]);
  expect(door.events).toEqual([]);
});

test("a host that cannot decide the person runs nothing and reports its failure", async () => {
  using provider = await identityProvider();
  const { door, place, sealed } = await placed(provider);
  const cause = new Error("portaal onbereikbaar");
  door.decide(() => {
    throw cause;
  });

  const answer = await door.door.file(await posted(place.url, formOf(sealed)));

  expect({ status: answer.status, body: await answer.json() }).toEqual({
    status: 503,
    body: { error: copy.personUnreachable },
  });
  expect(door.events).toEqual([{ kind: "failure", operation: null, cause }]);
  // Refused before its claim, the place is still the person's.
  door.decide(() => ({ actor: warehouseProgram.actor }));
  expect((await door.door.file(await posted(place.url, formOf(sealed)))).status).toBe(200);
});

test("a body as long as its files with their parts allow is taken, and one byte more is refused before the claim", async () => {
  using provider = await identityProvider();
  const { door, place, sealed } = await placed(provider);
  const bound = sealed.reduce((sum, [, file]) => sum + file.size + PART_ALLOWANCE, 0);
  const { bytes, type } = await encoded(formOf(sealed));
  // A multipart body may open with a preamble its parser skips: here, padding to the bound.
  const padded = new Uint8Array(bound);
  padded.fill(0x2d, 0, bound - bytes.length - 2);
  padded.set([0x0d, 0x0a], bound - bytes.length - 2);
  padded.set(bytes, bound - bytes.length);
  const request = (length: number) =>
    new Request(place.url, {
      method: "POST",
      headers: { "content-type": type, "content-length": String(length) },
      body: padded,
    });

  const over = await door.door.file(request(bound + 1));
  const at = await door.door.file(request(bound));

  expect({ status: over.status, body: await over.json() }).toEqual({
    status: 413,
    body: { error: copy.uploadTooLarge(bound) },
  });
  expect(at.status).toBe(200);
  expect(door.store.received).toHaveLength(1);
});
