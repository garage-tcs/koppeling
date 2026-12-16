/**
 * A file's name in `Content-Disposition` (RFC 6266): written as an ASCII
 * `filename` and, where the name is more than that, a UTF-8 `filename*`
 * (RFC 8187), so a name with a quote, a line break or any other character
 * neither breaks the header nor adds one; and read back from either.
 */

/** RFC 8187's attr-char: what `filename*` carries unescaped. */
const ATTR_CHAR = /[A-Za-z0-9!#$&+\-.^_`|~]/;

/** What a quoted `filename` may hold as it is: printable ASCII but `"` and `\`. */
const QUOTABLE = /[\x20\x21\x23-\x5B\x5D-\x7E]/;

/** `Content-Disposition: attachment` naming `name`; without a name where it is empty. */
export function attachment(name: string): string {
  if (name === "") return "attachment";
  const ascii = Array.from(name, (character) => (QUOTABLE.test(character) ? character : "_")).join(
    "",
  );
  const plain = `attachment; filename="${ascii}"`;
  return ascii === name ? plain : `${plain}; filename*=UTF-8''${extended(name)}`;
}

function extended(name: string): string {
  return Array.from(new TextEncoder().encode(name), (byte) => {
    const character = String.fromCharCode(byte);
    return byte < 0x80 && ATTR_CHAR.test(character)
      ? character
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

/**
 * The file name a `Content-Disposition` header gives: its UTF-8 `filename*`
 * where it has one, else its `filename`; an empty name where it gives none.
 */
export function filenameOf(header: string | null): string {
  if (header === null) return "";
  const star = /;\s*filename\*\s*=\s*UTF-8'[^']*'([^;\s]+)/i.exec(header)?.[1];
  if (star !== undefined) {
    try {
      return decodeURIComponent(star);
    } catch {
      // An escape that is no UTF-8 leaves the plain filename to go by.
    }
  }
  const plain = /;\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(header);
  return plain?.[1]?.replaceAll(/\\(.)/g, "$1") ?? plain?.[2] ?? "";
}
