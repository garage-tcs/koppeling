/**
 * The documents both fixture programs keep for an order: a scan with photos
 * beside it, sent and fetched as files. Each program wraps the same keeping
 * in its own operations, so one set of file scenarios runs over both. Every
 * value is invented.
 */

export interface StoredDocument {
  readonly orderId: number;
  readonly note?: string | undefined;
  readonly scan: File;
  readonly photos: readonly File[];
}

/**
 * What a program keeps, every request that reached its documents'
 * operations, before their validation, every input they ran with, in order,
 * and a latch that opens once a keeping stalls.
 */
export interface Documents {
  readonly saved: Map<number, StoredDocument>;
  readonly reached: string[];
  readonly received: StoredDocument[];
  readonly stalled: ReturnType<typeof Promise.withResolvers<void>>;
}

export const documents = (): Documents => ({
  saved: new Map(),
  reached: [],
  received: [],
  stalled: Promise.withResolvers<void>(),
});

/** The order no program knows, which an upload is refused for. */
export const UNKNOWN_ORDER = 404;

/** Notes that make the keeping fail once it was reached, or never finish. */
export const BREAKS = "breekt";
export const STALLS = "traag";

/**
 * Keeps `document` and answers its id, after recording what arrived: its
 * order may be unknown (`"unknown order"`), its note may make the keeping
 * throw, or never answer.
 */
export async function keep(
  store: Documents,
  document: StoredDocument,
): Promise<{ readonly documentId: number } | "unknown order"> {
  store.received.push(document);
  if (document.orderId === UNKNOWN_ORDER) return "unknown order";
  if (document.note === BREAKS) throw new Error("schijf vol op 10.0.0.7");
  if (document.note === STALLS) {
    store.stalled.resolve();
    return new Promise(() => {});
  }
  const documentId = 7000 + store.saved.size;
  store.saved.set(documentId, document);
  return { documentId };
}

/** A document's scan, or undefined for an id no document has. */
export const scanOf = (store: Documents, documentId: number) => store.saved.get(documentId)?.scan;
