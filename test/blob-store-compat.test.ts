import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type BlobStore,
  type CallOptions,
  type ListOptions,
  openBlobStore,
  type PutOptions,
  type PutStreamOptions,
  type SharedLink,
  type ShareOptions,
  type StoreDescription,
} from "../src/blob-store.ts";

// Compile-time: each method of version 1.1.2 keeps its type (checked by tsc --noEmit).
function methodTypes(store: BlobStore): void {
  const put: (bytes: Uint8Array, options?: PutOptions) => Promise<string> = store.put;
  const get: (hash: string, options?: CallOptions) => Promise<Uint8Array> = store.get;
  const has: (hash: string, options?: CallOptions) => Promise<boolean> = store.has;
  const putStream: (
    hash: string,
    stream: ReadableStream<Uint8Array>,
    options: PutStreamOptions,
  ) => Promise<string> = store.putStream;
  const getStream: (hash: string, options?: CallOptions) => Promise<ReadableStream<Uint8Array>> =
    store.getStream;
  const putFile: (path: string, options?: PutOptions) => Promise<string> = store.putFile;
  const getFile: (hash: string, path: string, options?: CallOptions) => Promise<void> =
    store.getFile;
  const describe: (options?: CallOptions) => Promise<StoreDescription> = store.describe;
  const list: ((options?: ListOptions) => AsyncIterable<string>) | undefined = store.list;
  const remove: ((hash: string, options?: CallOptions) => Promise<boolean>) | undefined =
    store.remove;
  const share: ((hash: string, options: ShareOptions) => Promise<SharedLink>) | undefined =
    store.share;
  void [put, get, has, putStream, getStream, putFile, getFile, describe, list, remove, share];
}
void methodTypes;

describe("version 1.1.2 compatibility", () => {
  it("an opened store has no putStreamUnhashed", async () => {
    const store = await openBlobStore("memory:");
    assert.equal("putStreamUnhashed" in store, false);
  });
});
