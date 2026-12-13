export interface StoredFile {
  key: string;
  size: number;
  // Opaque identity of a newly created transfer object. An absent or
  // ambiguous version never permits automatic cleanup.
  version?: string;
}

export interface UploadInput {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface StorageDriver {
  putObject(input: UploadInput): Promise<StoredFile>;
  getObject(key: string): Promise<Buffer>;
  getObjectStream(key: string): Promise<{ stream: Readable; size?: number }>;
  getSignedUrl(key: string): Promise<string>;
  deleteObject(key: string): Promise<void>;
  isObjectCurrent?(file: StoredFile): Promise<boolean>;
  deleteObjectIfCurrent?(file: StoredFile, sha256: string): Promise<boolean>;
}
import type { Readable } from "node:stream";
