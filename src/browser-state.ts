import type {
  DownloadOptions,
  DownloadResult,
  FileClient,
  RemoteFileEntry,
  TransferProgress,
  UploadOptions,
  UploadResult,
} from "./browser.ts";

export type TransferStatus =
  "idle" | "hashing" | "uploading" | "downloading" | "done" | "error" | "cancelled";

export interface TransferState {
  status: TransferStatus;
  progress?: TransferProgress;
  upload?: UploadResult;
  download?: DownloadResult;
  error?: unknown;
}

export interface Transfer {
  getState(): TransferState;
  subscribe(listener: () => void): () => void;
  upload(file: Blob, options?: UploadOptions): Promise<UploadResult | undefined>;
  download(name: string, options?: DownloadOptions): Promise<DownloadResult | undefined>;
  cancel(): void;
  reset(): void;
}

export interface FileListingState {
  entries: RemoteFileEntry[];
  truncated: boolean;
  loading: boolean;
  error?: unknown;
}

export interface FileListing {
  getState(): FileListingState;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
}

function createStore<T>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next: T) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const STATUS_OF_PHASE = {
  hash: "hashing",
  upload: "uploading",
  download: "downloading",
} as const;

/** An observable upload or download that never rejects and can be cancelled. */
export function createTransfer(client: FileClient): Transfer {
  const store = createStore<TransferState>({ status: "idle" });
  let current: { controller: AbortController } | undefined;

  async function run<T extends UploadResult | DownloadResult>(
    first: TransferStatus,
    callerSignal: AbortSignal | undefined,
    call: (signal: AbortSignal, onProgress: (progress: TransferProgress) => void) => Promise<T>,
    done: (result: T) => TransferState,
  ): Promise<T | undefined> {
    current?.controller.abort();
    const mine = { controller: new AbortController() };
    current = mine;
    const { signal } = mine.controller;
    const relay = () => mine.controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) relay();
    else callerSignal?.addEventListener("abort", relay, { once: true });
    store.set({ status: first });
    try {
      const result = await call(signal, (progress) => {
        if (current === mine) store.set({ status: STATUS_OF_PHASE[progress.phase], progress });
      });
      if (current !== mine) return undefined;
      current = undefined;
      store.set(done(result));
      return result;
    } catch (error) {
      if (current !== mine) return undefined;
      current = undefined;
      store.set(signal.aborted ? { status: "cancelled" } : { status: "error", error });
      return undefined;
    } finally {
      callerSignal?.removeEventListener("abort", relay);
    }
  }

  return {
    getState: store.get,
    subscribe: store.subscribe,
    upload: (file, options = {}) =>
      run(
        "hashing",
        options.signal,
        (signal, onProgress) => {
          return client.upload(file, {
            ...options,
            signal,
            onProgress: (progress) => {
              options.onProgress?.(progress);
              onProgress(progress);
            },
          });
        },
        (upload) => ({ status: "done", upload }),
      ),
    download: (name, options = {}) =>
      run(
        "downloading",
        options.signal,
        (signal, onProgress) =>
          client.download(name, {
            ...options,
            signal,
            onProgress: (progress) => {
              options.onProgress?.(progress);
              onProgress(progress);
            },
          }),
        (download) => ({ status: "done", download }),
      ),
    cancel() {
      const running = current;
      if (!running) return;
      current = undefined;
      running.controller.abort();
      store.set({ status: "cancelled" });
    },
    reset() {
      const running = current;
      current = undefined;
      running?.controller.abort();
      store.set({ status: "idle" });
    },
  };
}

/** An observable list of remote files. */
export function createFileListing(
  client: FileClient,
  options: { prefix?: string; limit?: number } = {},
): FileListing {
  const store = createStore<FileListingState>({ entries: [], truncated: false, loading: false });
  let latest = 0;
  return {
    getState: store.get,
    subscribe: store.subscribe,
    async refresh() {
      const mine = ++latest;
      store.set({ ...store.get(), loading: true });
      try {
        const { entries, truncated } = await client.list(options);
        if (mine === latest) store.set({ entries, truncated, loading: false });
      } catch (error) {
        if (mine === latest) store.set({ ...store.get(), loading: false, error });
      }
    },
  };
}
