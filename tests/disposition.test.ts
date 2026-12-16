/**
 * A download names its file in `Content-Disposition` so that any name, a
 * quote, a line break or any script in it, comes back whole and never
 * breaks the header; and a route's own header is read back the same way.
 */
import { expect, test } from "bun:test";

import { check } from "@gokayo43/dev-config/property";
import { constantFrom, oneof, property, string } from "fast-check";

import { attachment, filenameOf } from "../src/disposition";

test("any file name comes back whole from its header, which stays one printable ASCII header", () => {
  check(
    property(
      oneof(
        string({ unit: "grapheme", maxLength: 40 }),
        string({
          unit: constantFrom('"', "\\", ";", "'", "%", "\r", "\n", "é", "€", "a", " "),
          maxLength: 12,
        }),
      ),
      (name) => {
        const header = attachment(name);
        expect(header).toMatch(/^[\x20-\x7E]+$/);
        expect(new Headers({ "content-disposition": header }).get("content-disposition")).toBe(
          header,
        );
        expect(filenameOf(header)).toBe(name);
      },
    ),
    {
      reach: {
        enters: (name) => [
          name === ""
            ? "no name"
            : /^[\x20\x21\x23-\x5B\x5D-\x7E]+$/.test(name)
              ? "a plain name"
              : "a name beyond quoted ASCII",
        ],
        cases: {
          "no name": [""],
          "a plain name": ["pakbon 1001.pdf"],
          "a name beyond quoted ASCII": ['pakbon "kopie"\r\n€.pdf'],
        },
      },
    },
  );
});

test("a route's own header is read as its sender wrote it", () => {
  const rows: readonly (readonly [string | null, string])[] = [
    [null, ""],
    ["attachment", ""],
    ['attachment; filename="pakbon 1001.pdf"', "pakbon 1001.pdf"],
    ["attachment; filename=pakbon.pdf", "pakbon.pdf"],
    ['attachment; filename="pakbon \\"kopie\\".pdf"', 'pakbon "kopie".pdf'],
    ["inline; filename*=utf-8''%E2%82%AC%20pakbon.pdf", "€ pakbon.pdf"],
    // The UTF-8 name wins over the ASCII fallback beside it, in either order.
    ["attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf; filename=\"resume.pdf\"", "résumé.pdf"],
    ["attachment; filename=\"resume.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf", "résumé.pdf"],
    // An escape that is no UTF-8 leaves the plain name.
    ["attachment; filename=\"resume.pdf\"; filename*=UTF-8''r%E9sum%E9.pdf", "resume.pdf"],
  ];
  for (const [header, name] of rows) expect(filenameOf(header)).toBe(name);
});
