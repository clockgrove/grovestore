import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { FileClient, FileListingState, TransferState } from "./browser.ts";
import { createFileListing, createTransfer } from "./browser-state.ts";

export * from "./browser.ts";
export { createFileClient } from "./browser.ts";

export type FileTransferHook = Pick<
  ReturnType<typeof createTransfer>,
  "upload" | "download" | "cancel" | "reset"
> & { state: TransferState };

export type FileListingHook = FileListingState & { refresh(): Promise<void> };

/** Upload or download one file at a time with live state; unmounting cancels the transfer. */
export function useFileTransfer(client: FileClient): FileTransferHook {
  const transfer = useMemo(() => createTransfer(client), [client]);
  const state = useSyncExternalStore(transfer.subscribe, transfer.getState, transfer.getState);
  useEffect(() => () => transfer.cancel(), [transfer]);
  return {
    state,
    upload: transfer.upload,
    download: transfer.download,
    cancel: transfer.cancel,
    reset: transfer.reset,
  };
}

/** The remote file list, refreshed on mount and when the client, prefix or limit change. */
export function useFileListing(
  client: FileClient,
  options: { prefix?: string; limit?: number } = {},
): FileListingHook {
  const { prefix, limit } = options;
  const listing = useMemo(
    () => createFileListing(client, { prefix, limit }),
    [client, prefix, limit],
  );
  const state = useSyncExternalStore(listing.subscribe, listing.getState, listing.getState);
  useEffect(() => {
    void listing.refresh();
  }, [listing]);
  return { ...state, refresh: listing.refresh };
}
