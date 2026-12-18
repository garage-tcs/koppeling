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
      const bytes = bytesIn(chunk.value);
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

/**
 * `stream`'s bytes as they come, exactly `size` of them: a stream that ends
 * short, runs long or fails errors the bytes passed on, and `failed` hears
 * why. The chunk that completes `size` goes on only once `stream` has ended,
 * so a stream that runs long has passed on fewer than `size` bytes when it
 * errors, and a reader that counts them sees the cut. Cancelling the bytes
 * cancels `stream`, and `failed` hears nothing.
 */
export function counted(
  stream: ReadableStream<Uint8Array | string>,
  size: number,
  failed: (cause: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  const next = async () => {
    const chunk = await reader.read();
    return chunk.done ? undefined : bytesIn(chunk.value);
  };
  let read = 0;
  let last: Uint8Array | undefined;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const fail = (cause: unknown) => {
        controller.error(cause);
        failed(cause);
      };
      for (;;) {
        let bytes: Uint8Array | undefined;
        try {
          bytes = await next();
        } catch (cause) {
          if (!cancelled) fail(cause);
          return;
        }
        // A read that was waiting when the bytes were cancelled ends: no failure.
        if (cancelled) return;
        if (bytes === undefined) {
          if (read < size) {
            fail(new Error(`answered ${read} bytes of a file it gave as ${size} bytes long`));
          } else {
            if (last !== undefined) controller.enqueue(last);
            controller.close();
          }
          return;
        }
        if (bytes.length === 0) continue;
        read += bytes.length;
        if (read > size) {
          void reader.cancel();
          fail(new Error(`answered more than the ${size} bytes it gave as a file's length`));
          return;
        }
        if (read < size) {
          controller.enqueue(bytes);
          return;
        }
        last = bytes;
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason);
    },
  });
}

/** One chunk of a stream as bytes, text as its UTF-8. */
function bytesIn(chunk: Uint8Array | string): Uint8Array {
  // Bun hands a stream's chunks on as they were enqueued, whatever its type
  // says, a string included.
  const part: unknown = chunk;
  const bytes = typeof part === "string" ? new TextEncoder().encode(part) : part;
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("A stream's chunk that is neither text nor bytes");
  }
  return bytes;
}
