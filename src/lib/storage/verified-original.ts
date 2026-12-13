import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { AppError } from "../../app/errors.js";
import { MAX_DOCUMENT_PARSE_BYTES } from "../parsers/file-safety.js";
import type { StorageDriver } from "./types.js";

const changedBytes = () => new AppError(409, "The original file could not be verified.", "document_bytes_changed");
const unavailableBytes = () => new AppError(503, "The original file is unavailable.", "document_bytes_unavailable");
export function originalSource({ fileKey, fileSize, checksumSha256 }: { fileKey: string; fileSize: bigint | null; checksumSha256: string | null }) {
  if (typeof fileSize !== "bigint" || fileSize < 0n || fileSize > BigInt(MAX_DOCUMENT_PARSE_BYTES) ||
      typeof checksumSha256 !== "string" || !/^[a-f0-9]{64}$/.test(checksumSha256)) throw changedBytes();
  return { fileKey, size: Number(fileSize), checksumSha256 };
}

// The upload/parser limit bounds each snapshot. Also cap concurrent snapshots,
// including those being sent to slow clients, to two full-size originals.
let originalBytesInFlight = 0;
function* originalBlocks(bytes: Buffer) {
  for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
    yield bytes.subarray(offset, offset + 64 * 1024);
  }
}

// Both processing and delivery read through the streaming API. A corrupt
// object can be much larger than its approved version, even with a size hint.
export async function readVerifiedOriginal(storage: StorageDriver, source: ReturnType<typeof originalSource>,
  authorize: () => Promise<void>, signal?: AbortSignal) {
  if (signal?.aborted) throw unavailableBytes();
  let stored: Awaited<ReturnType<StorageDriver["getObjectStream"]>>;
  try {
    stored = await storage.getObjectStream(source.fileKey);
  } catch {
    throw unavailableBytes();
  }
  const { stream } = stored;
  const { size, checksumSha256 } = source;
  let failed = false;
  const abort = () => stream.destroy();
  // The stream may fail while authorization is still in progress.
  stream.once("error", () => { failed = true; });
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw unavailableBytes();
    await authorize();
    if (signal?.aborted || failed || stream.destroyed) throw unavailableBytes();
    if (stored.size !== undefined && stored.size !== size) throw changedBytes();
    const snapshot = Buffer.alloc(size);
    let offset = 0;
    const mismatch = changedBytes();
    try {
      for await (const chunk of stream) {
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > size - offset) throw mismatch;
        snapshot.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } catch (error) {
      // Storage diagnostics may include a private object key or filesystem path.
      throw error === mismatch ? mismatch : unavailableBytes();
    }
    if (signal?.aborted || failed) throw unavailableBytes();
    if (offset !== size || createHash("sha256").update(snapshot).digest("hex") !== checksumSha256) throw mismatch;
    // Release only the verified copy. Neither a second storage read nor a
    // mutation of a storage-owned chunk can substitute bytes after this check.
    await authorize();
    if (signal?.aborted || failed) throw unavailableBytes();
    return snapshot;
  } finally {
    signal?.removeEventListener("abort", abort);
    stream.destroy();
  }
}

// Document downloads and team attachments draw from the same byte budget.
export async function verifiedDelivery(storage: StorageDriver, source: ReturnType<typeof originalSource>,
  authorize: () => Promise<void>, signal?: AbortSignal) {
  if (originalBytesInFlight + source.size > 2 * MAX_DOCUMENT_PARSE_BYTES) throw unavailableBytes();
  originalBytesInFlight += source.size;
  const release = () => { originalBytesInFlight -= source.size; };
  try {
    const snapshot = await readVerifiedOriginal(storage, source, authorize, signal);
    const stream = Readable.from(originalBlocks(snapshot), { objectMode: false });
    stream.once("close", release);
    return { stream, size: snapshot.byteLength };
  } catch (error) {
    release();
    throw error;
  }
}
