/**
 * The one reader of a stream's bytes the door has: a file answer's, an
 * upload's body, and an Elysia route's text all come through it, bounded
 * where the caller gives a bound.
 */
import { expect, test } from "bun:test";

import { check } from "@gokayo43/dev-config/property";
import { array, asyncProperty, nat, oneof, string, uint8Array } from "fast-check";

import { bytesOf } from "../src/bytes";

/** A stream that enqueues `chunks` as they are, text included, as a host's stream may. */
const streamOf = (chunks: readonly (string | Uint8Array<ArrayBuffer>)[]) =>
  new ReadableStream<string | Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

test("a stream's chunks, text as UTF-8, come whole up to the bound and not at all past it", async () => {
  // Model: a Blob of the same chunks, which writes text as UTF-8 itself. The
  // likeliest wrongs read a text chunk as no bytes, or refuse at the bound.
  await check(
    asyncProperty(
      array(
        oneof(
          string({ unit: "binary" }),
          uint8Array({ maxLength: 8 }).map((bytes) => new Uint8Array(bytes)),
        ),
        { maxLength: 6 },
      ),
      nat({ max: 64 }),
      async (chunks, most) => {
        const whole = new Uint8Array(await new Blob(chunks).arrayBuffer());
        const signal = new AbortController().signal;

        expect(await bytesOf(streamOf(chunks), signal)).toEqual(whole);
        expect(await bytesOf(streamOf(chunks), signal, most)).toEqual(
          whole.length > most ? undefined : whole,
        );
      },
    ),
  );
});
