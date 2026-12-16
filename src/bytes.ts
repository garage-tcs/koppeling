/**
 * A stream's bytes, read until `signal` aborts, which cancels a stream that
 * never ends, each text chunk as its UTF-8. Given `most`, undefined once they
 * pass it, read no further than the chunk that passed it.
 */
export function bytesOf(
  stream: ReadableStream<Uint8Array | string>,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>>;
export function bytesOf(
  stream: ReadableStream<Uint8Array | string>,
  signal: AbortSignal,
  most: number,
): Promise<Uint8Array<ArrayBuffer> | undefined>;
export async function bytesOf(
  stream: ReadableStream<Uint8Array | string>,
  signal: AbortSignal,
  most = Number.POSITIVE_INFINITY,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const reader = stream.getReader();
  const cancel = () => void reader.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      // Bun hands a stream's chunks on as they were enqueued, whatever its
      // type says, a string included.
      const part: unknown = chunk.value;
      const bytes = typeof part === "string" ? new TextEncoder().encode(part) : part;
      if (!(bytes instanceof Uint8Array)) {
        throw new TypeError("A stream's chunk that is neither text nor bytes");
      }
      length += bytes.length;
      if (length > most) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(bytes);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  const whole = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.length;
  }
  return whole;
}
