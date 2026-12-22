/**
 * Deterministic test bytes from a seeded xorshift32 (Marsaglia), the same generator the browser
 * tests fill their files with. Not random in any secure sense: tests repeat exactly, and no
 * CSPRNG output reaches the code under test.
 */
export function seededBytes(length: number, seed = 0x9e3779b9): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  let x = seed | 0 || 1;
  for (let i = 0; i < length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    bytes[i] = x & 255;
    if (i + 1 < length) bytes[i + 1] = (x >>> 8) & 255;
    if (i + 2 < length) bytes[i + 2] = (x >>> 16) & 255;
    if (i + 3 < length) bytes[i + 3] = (x >>> 24) & 255;
  }
  return bytes;
}
