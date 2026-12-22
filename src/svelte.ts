import { type Readable, readable } from "svelte/store";
import type { FileClient, FileListingState, TransferState } from "./browser.ts";
import { createFileListing, createTransfer } from "./browser-state.ts";

export * from "./browser.ts";
export { createFileClient } from "./browser.ts";

type Transfer = ReturnType<typeof createTransfer>;

/** A store of the current transfer; losing the last subscriber leaves a running transfer alone. */
export function fileTransfer(
  client: FileClient,
): Readable<TransferState> & Pick<Transfer, "upload" | "download" | "cancel" | "reset"> {
  const transfer = createTransfer(client);
  const store = readable(transfer.getState(), (set) => {
    set(transfer.getState());
    return transfer.subscribe(() => set(transfer.getState()));
  });
  return {
    subscribe: store.subscribe,
    upload: transfer.upload,
    download: transfer.download,
    cancel: transfer.cancel,
    reset: transfer.reset,
  };
}

/** A store of the remote file list, refreshed when the first subscriber arrives. */
export function fileListing(
  client: FileClient,
  options: { prefix?: string; limit?: number } = {},
): Readable<FileListingState> & { refresh(): Promise<void> } {
  const listing = createFileListing(client, options);
  const store = readable(listing.getState(), (set) => {
    const unsubscribe = listing.subscribe(() => set(listing.getState()));
    void listing.refresh();
    return unsubscribe;
  });
  return { subscribe: store.subscribe, refresh: listing.refresh };
}
