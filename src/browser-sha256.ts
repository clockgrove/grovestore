/** Incremental SHA-256 (FIPS 180-4). Self-contained: its source is shipped to a worker. */
export function createSha256(): { update(bytes: Uint8Array): void; digest(): string } {
  const K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const h = new Int32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Int32Array(64);
  const buf = new Uint8Array(64);
  let bufLen = 0;
  let total = 0;

  function block(src: Uint8Array, off: number): void {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] =
        ((src[j] as number) << 24) |
        ((src[j + 1] as number) << 16) |
        ((src[j + 2] as number) << 8) |
        (src[j + 3] as number);
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15] as number;
      const y = w[i - 2] as number;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) | 0;
    }
    let a = h[0] as number;
    let b = h[1] as number;
    let c = h[2] as number;
    let d = h[3] as number;
    let e = h[4] as number;
    let f = h[5] as number;
    let g = h[6] as number;
    let hh = h[7] as number;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + (K[i] as number) + (w[i] as number)) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = ((h[0] as number) + a) | 0;
    h[1] = ((h[1] as number) + b) | 0;
    h[2] = ((h[2] as number) + c) | 0;
    h[3] = ((h[3] as number) + d) | 0;
    h[4] = ((h[4] as number) + e) | 0;
    h[5] = ((h[5] as number) + f) | 0;
    h[6] = ((h[6] as number) + g) | 0;
    h[7] = ((h[7] as number) + hh) | 0;
  }

  return {
    update(bytes) {
      const len = bytes.length;
      total += len;
      let pos = 0;
      if (bufLen > 0) {
        const n = Math.min(64 - bufLen, len);
        buf.set(bytes.subarray(0, n), bufLen);
        bufLen += n;
        pos = n;
        if (bufLen < 64) return;
        block(buf, 0);
        bufLen = 0;
      }
      while (pos + 64 <= len) {
        block(bytes, pos);
        pos += 64;
      }
      if (pos < len) {
        buf.set(bytes.subarray(pos), 0);
        bufLen = len - pos;
      }
    },
    digest() {
      const hi = Math.floor(total / 0x20000000);
      const lo = (total % 0x20000000) * 8;
      buf[bufLen++] = 0x80;
      if (bufLen > 56) {
        buf.fill(0, bufLen);
        block(buf, 0);
        bufLen = 0;
      }
      buf.fill(0, bufLen, 56);
      for (let i = 0; i < 4; i++) {
        buf[56 + i] = (hi >>> (24 - i * 8)) & 0xff;
        buf[60 + i] = (lo >>> (24 - i * 8)) & 0xff;
      }
      block(buf, 0);
      let out = "";
      for (let i = 0; i < 8; i++) out += ((h[i] as number) >>> 0).toString(16).padStart(8, "0");
      return out;
    },
  };
}

declare const self: unknown;
declare const postMessage: (message: unknown) => void;

interface WorkerScope {
  onmessage:
    | ((event: {
        data: { type: string; file?: Blob; chunkSize?: number; bytes?: Uint8Array };
      }) => unknown)
    | null;
}

/** Worker entry: hashes a Blob slice by slice, or a stream of chunks. Self-contained. */
function workerMain(
  createSha256: () => { update(bytes: Uint8Array): void; digest(): string },
): void {
  const scope = self as WorkerScope;
  const post = (message: unknown) => postMessage(message);
  let streaming = createSha256();
  scope.onmessage = async (event) => {
    const msg = event.data;
    try {
      if (msg.type === "file") {
        const hasher = createSha256();
        const file = msg.file as Blob;
        for (let at = 0; at < file.size; ) {
          const end = Math.min(at + (msg.chunkSize as number), file.size);
          hasher.update(new Uint8Array(await file.slice(at, end).arrayBuffer()));
          at = end;
          post({ type: "progress", loaded: at });
        }
        post({ type: "done", hash: hasher.digest() });
      } else if (msg.type === "chunk") {
        streaming.update(msg.bytes as Uint8Array);
      } else if (msg.type === "end") {
        const hash = streaming.digest();
        streaming = createSha256();
        post({ type: "done", hash });
      }
    } catch (error) {
      post({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };
  // Tells the page the script runs: an `error` before this is a refused load (a CSP, say).
  post({ type: "ready" });
}

/** Source of a classic (module-less) worker that hashes files or chunk streams. */
export const HASH_WORKER_SOURCE: string = `const createSha256 = ${String(createSha256)};\n(${String(workerMain)})(createSha256);\n`;

export const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;

/** Hash a Blob on the calling thread, one slice at a time. */
export async function hashBlob(
  blob: Blob,
  options: { chunkSize?: number; signal?: AbortSignal; onProgress?: (loaded: number) => void } = {},
): Promise<string> {
  const { chunkSize = DEFAULT_CHUNK_SIZE, signal, onProgress } = options;
  const hasher = createSha256();
  let at = 0;
  while (at < blob.size) {
    signal?.throwIfAborted();
    const end = Math.min(at + chunkSize, blob.size);
    hasher.update(new Uint8Array(await blob.slice(at, end).arrayBuffer()));
    at = end;
    onProgress?.(at);
  }
  signal?.throwIfAborted();
  return hasher.digest();
}
