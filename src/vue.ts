import { getCurrentScope, onScopeDispose, readonly, type ShallowRef, shallowRef } from "vue";
import type { FileClient, FileListingState, TransferState } from "./browser.ts";
import { createFileListing, createTransfer } from "./browser-state.ts";

export * from "./browser.ts";
export { createFileClient } from "./browser.ts";

type Transfer = ReturnType<typeof createTransfer>;

/** Upload or download one file at a time; stopping the surrounding scope cancels the transfer. */
export function useFileTransfer(client: FileClient): {
  state: Readonly<ShallowRef<TransferState>>;
  upload: Transfer["upload"];
  download: Transfer["download"];
  cancel: Transfer["cancel"];
  reset: Transfer["reset"];
} {
  const transfer = createTransfer(client);
  const state = shallowRef(transfer.getState());
  const unsubscribe = transfer.subscribe(() => {
    state.value = transfer.getState();
  });
  if (getCurrentScope()) {
    onScopeDispose(() => {
      unsubscribe();
      transfer.cancel();
    });
  }
  return {
    state: readonly(state) as Readonly<ShallowRef<TransferState>>,
    upload: transfer.upload,
    download: transfer.download,
    cancel: transfer.cancel,
    reset: transfer.reset,
  };
}

/** The remote file list, refreshed immediately and on demand. */
export function useFileListing(
  client: FileClient,
  options: { prefix?: string; limit?: number } = {},
): { state: Readonly<ShallowRef<FileListingState>>; refresh(): Promise<void> } {
  const listing = createFileListing(client, options);
  const state = shallowRef(listing.getState());
  const unsubscribe = listing.subscribe(() => {
    state.value = listing.getState();
  });
  if (getCurrentScope()) onScopeDispose(unsubscribe);
  void listing.refresh();
  return {
    state: readonly(state) as Readonly<ShallowRef<FileListingState>>,
    refresh: listing.refresh,
  };
}
