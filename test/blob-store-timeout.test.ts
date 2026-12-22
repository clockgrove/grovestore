import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { test, type TestContext } from "node:test";
import {
  type BlobStore,
  type CredentialAnswer,
  type CredentialSource,
  DEFAULT_IDLE_TIMEOUT_MS,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { createGsAdapter } from "../src/blob-store-gs.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { sha256Hex } from "../src/sha256.ts";

const schemes = ["https", "s3", "az", "gs"] as const;
type Scheme = (typeof schemes)[number];
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const answers: Record<Scheme, CredentialAnswer | undefined> = {
  https: undefined,
  s3: { kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret-0123456789" },
  az: {
    kind: "accountKey",
    accountKey: Buffer.alloc(32, 42).toString("base64"),
    identity: "alice",
  },
  gs: {
    kind: "serviceAccount",
    projectId: "gs-tests",
    clientEmail: "test@example.invalid",
    privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString(),
  },
};

async function listen(t: TestContext, handler: Handler) {
  const sockets = new Set<Socket>();
  const accepted = { count: 0 };
  const server = createServer(handler);
  server.on("connection", (socket) => {
    accepted.count++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, accepted };
}

async function open(scheme: Scheme, port: number, idleTimeoutMs?: number): Promise<BlobStore> {
  const endpoint = `http://127.0.0.1:${port}`;
  const local = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(`${endpoint}${new URL(String(input)).pathname}`, init)) as typeof fetch;
  const registry = new StoreRegistry({
    builtIns: false,
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(scheme === "https" ? { fetch: local } : {}),
  });
  const answer = answers[scheme];
  if (answer) {
    const source: CredentialSource = { name: scheme, resolve: async () => answer };
    registry.registerCredentialSource(source);
  }
  const adapter = {
    https: () => httpsAdapter,
    s3: () => createS3Adapter(),
    az: () => createAzAdapter(undefined, endpoint),
    gs: () => createGsAdapter(endpoint),
  }[scheme]();
  registry.registerAdapter(adapter);
  const uri = {
    https: "https://media.example.test/base/",
    s3: `s3://bucket?endpoint=${endpoint}&forcePathStyle=true`,
    az: "az://account/container/pre",
    gs: "gs://my-bucket/pre",
  }[scheme];
  return registry.open(uri);
}

test("with no signal and no option, a call to a server that accepts and never answers fails within the default idle time", {
  timeout: 60_000,
}, async (t) => {
  const hash = "a".repeat(64);
  const runs = await Promise.all(
    schemes.map(async (scheme) => {
      const { port, accepted } = await listen(t, () => {});
      const store = await open(scheme, port);
      const started = Date.now();
      const error = await store.get(hash).then(
        () => undefined,
        (e: unknown) => e,
      );
      return { scheme, error, accepted, elapsed: Date.now() - started };
    }),
  );
  for (const { scheme, error, accepted, elapsed } of runs) {
    assert.ok(error instanceof StoreError, `${scheme}: ${String(error)}`);
    assert.equal(error.kind, "unavailable", scheme);
    assert.equal(error.details.timeoutMs, DEFAULT_IDLE_TIMEOUT_MS, scheme);
    assert.ok(accepted.count >= 1, `${scheme} accepted no connection`);
    assert.ok(elapsed >= DEFAULT_IDLE_TIMEOUT_MS - 1000, `${scheme} took ${elapsed} ms`);
    assert.ok(elapsed <= DEFAULT_IDLE_TIMEOUT_MS + 10_000, `${scheme} took ${elapsed} ms`);
  }
});

const body = new TextEncoder().encode("fourteen bytes");
const bodyHash = sha256Hex(body);

const dribbling: Handler = (req, res) => {
  const media = new URL(req.url ?? "/", "http://x").searchParams.get("alt") === "media";
  if (req.method === "HEAD" || (!media && req.url?.includes("/storage/v1/"))) {
    res.writeHead(200, {
      "content-length": req.method === "HEAD" ? String(body.length) : undefined,
      "content-type": req.method === "HEAD" ? "application/octet-stream" : "application/json",
      etag: '"1"',
    } as Record<string, string>);
    return res.end(
      req.method === "HEAD" ? undefined : JSON.stringify({ size: String(body.length) }),
    );
  }
  res.writeHead(200, {
    "content-length": String(body.length),
    "content-type": "application/octet-stream",
    etag: '"1"',
  });
  let sent = 0;
  const timer = setInterval(() => {
    res.write(body.subarray(sent, sent + 1));
    if (++sent >= body.length) {
      clearInterval(timer);
      res.end();
    }
  }, 150);
  res.on("close", () => clearInterval(timer));
};

for (const scheme of schemes) {
  test(`${scheme}: a slow transfer that keeps making progress is not cut off`, async (t) => {
    const { port } = await listen(t, dribbling);
    // Shorter than the whole transfer, and long enough for a pause of a busy machine.
    const store = await open(scheme, port, 1000);
    const started = Date.now();
    const got = await store.get(bodyHash);
    assert.ok(Date.now() - started >= 1200, `took ${Date.now() - started} ms`);
    assert.equal(sha256Hex(got), bodyHash);
  });
}
