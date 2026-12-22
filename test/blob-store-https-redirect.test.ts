import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StoreError, StoreRegistry } from "../src/blob-store.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { sha256Hex as sha } from "../src/sha256.ts";

const bytes = new TextEncoder().encode("hello blob");
const hash = sha(bytes);
const blobPath = `/base/sha256/${hash}`;

interface Seen {
  method: string;
  url: string;
  headers: Headers;
}

function setup(route: (url: URL) => Response) {
  const seen: Seen[] = [];
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ method: init?.method ?? "GET", url, headers: new Headers(init?.headers) });
    return route(new URL(url));
  }) as typeof fetch;
  const registry = new StoreRegistry({ builtIns: false, fetch: stub }).registerAdapter(
    httpsAdapter,
  );
  return { seen, registry };
}

const redirect = (status: number, location: string) =>
  new Response(null, { status, headers: { location } });

const serveFromB = (url: URL) =>
  url.host === "a.test"
    ? redirect(302, `https://b.test${url.pathname}`)
    : new Response(bytes, { status: 200 });

describe("https blob store redirects", () => {
  it("follows a redirect to another https host", async () => {
    const { seen, registry } = setup(serveFromB);
    const store = await registry.open("https://a.test/base");
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(await store.has(hash), true);
    assert.equal(seen.at(-1)?.url, `https://b.test${blobPath}`);
  });

  it("keeps the Range header across a hop", async () => {
    const { seen, registry } = setup((url) =>
      url.host === "a.test"
        ? redirect(302, `https://b.test${url.pathname}`)
        : new Response(bytes.slice(2, 5), {
            status: 206,
            headers: { "content-range": "bytes 2-4/10" },
          }),
    );
    const store = await registry.open("https://a.test/base");
    await store.getRangeUnverified?.(hash, { offset: 2, length: 3 });
    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.url, `https://b.test${blobPath}`);
    assert.equal(seen[1]?.headers.get("range"), "bytes=2-4");
  });

  for (const status of [301, 302, 307, 308]) {
    it(`refuses a ${status} redirect to http`, async () => {
      const { seen, registry } = setup(() => redirect(status, "http://c.test/x/y?token=1#f"));
      const store = await registry.open("https://a.test/base");
      await assert.rejects(store.get(hash), (e) => {
        assert.ok(e instanceof StoreError);
        assert.equal(e.kind, "unavailable");
        assert.match(e.message, /http/);
        const details = e.details as Record<string, unknown>;
        assert.equal(details.location, "http://c.test/x/y");
        assert.equal(details.status, status);
        assert.equal(details.url, `https://a.test${blobPath}`);
        return true;
      });
      assert.deepEqual(
        seen.map((s) => s.url),
        [`https://a.test${blobPath}`],
      );
    });
  }

  for (const target of ["file:///etc/passwd", "ftp://c.test/x"]) {
    it(`refuses a redirect to ${target}`, async () => {
      const { seen, registry } = setup(() => redirect(302, target));
      const store = await registry.open("https://a.test/base");
      await assert.rejects(
        store.get(hash),
        (e) => e instanceof StoreError && e.kind === "unavailable" && /file|ftp/.test(e.message),
      );
      assert.equal(seen.length, 1);
    });
  }

  it("resolves a relative Location against the current URL", async () => {
    const { seen, registry } = setup((url) =>
      url.pathname === blobPath ? redirect(307, "/moved/blob") : new Response(bytes),
    );
    const store = await registry.open("https://a.test/base");
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(seen[1]?.url, "https://a.test/moved/blob");
  });

  it("gives up on an endless https redirect loop", async () => {
    const { seen, registry } = setup((url) => redirect(302, `${url.href}x`));
    const store = await registry.open("https://a.test/base");
    await assert.rejects(
      store.get(hash),
      (e) => e instanceof StoreError && e.kind === "unavailable",
    );
    assert.ok(seen.length <= 21);
  });
});
