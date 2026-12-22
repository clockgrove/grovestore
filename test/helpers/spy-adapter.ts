import type { StoreAdapter, StoreBackend } from "../../src/blob-store.ts";

export interface Spy {
  calls: string[];
  tamper: boolean;
}

const flipped = (bytes: Uint8Array): Uint8Array => {
  const copy = new Uint8Array(bytes);
  if (copy.length > 0) copy[0] = (copy[0] ?? 0) ^ 1;
  return copy;
};

/** Wraps an adapter so every backend call is counted and, on request, the bytes read come back altered. */
export function spyOn(adapter: StoreAdapter): { adapter: StoreAdapter; spy: Spy } {
  const spy: Spy = { calls: [], tamper: false };
  return {
    spy,
    adapter: {
      scheme: adapter.scheme,
      async open(uri, context) {
        const backend = await adapter.open(uri, context);
        spy.calls.push("open");
        return new Proxy(backend, {
          get(target, name, receiver) {
            const member = Reflect.get(target, name, receiver);
            if (typeof member !== "function") return member;
            return async (...args: unknown[]) => {
              spy.calls.push(String(name));
              const result = await member.apply(target, args);
              if (!spy.tamper) return result;
              if (name === "get") return flipped(result as Uint8Array);
              if (name === "getStream") {
                const bytes = new Uint8Array(
                  await new Response(result as ReadableStream).arrayBuffer(),
                );
                return new Response(flipped(bytes)).body;
              }
              return result;
            };
          },
        }) as StoreBackend;
      },
    },
  };
}
