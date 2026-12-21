import { once } from "node:events";
import { createReadStream } from "node:fs";
import { appendFile, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { CRC32C } from "@google-cloud/storage";
import { createGsAdapter } from "../../src/blob-store-gs.ts";
import { cleanup, tempDir } from "./fixture.ts";

export async function gsStub(t: TestContext) {
  const dir = await tempDir("gs");
  const objects = new Set<string>();
  const sessions = new Map<string, { hash: string; size: number; crc: CRC32C }>();
  const stats = { received: 0, sent: 0, writes: 0, status: 0, signed: 0 };
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const { pathname, searchParams } = new URL(req.url ?? "", endpoint);
    function fail(code: number) {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code, message: "GCS stub error" } }));
    }
    if (!req.headers.authorization?.startsWith("Bearer ")) return fail(401);
    stats.signed++;
    if (stats.status) return fail(stats.status);
    if (req.method === "POST" && pathname === "/upload/storage/v1/b/my-bucket/o") {
      const hash = searchParams.get("name")?.match(/^pre\/sha256\/([a-f0-9]{64})$/)?.[1];
      if (
        !hash ||
        searchParams.get("ifGenerationMatch") !== "0" ||
        searchParams.get("uploadType") !== "resumable"
      )
        return fail(400);
      const path = "/session-" + sessions.size;
      sessions.set(path, { hash, size: 0, crc: new CRC32C() });
      res.writeHead(200, { Location: endpoint + path });
      res.end();
      return;
    }
    const session = sessions.get(pathname);
    if (req.method === "PUT" && session) {
      const path = join(dir, pathname);
      await appendFile(path, "");
      for await (const chunk of req) {
        session.size += chunk.length;
        stats.received += chunk.length;
        session.crc.update(chunk);
        await appendFile(path, chunk);
      }
      if (session.size && req.headers["content-range"]?.endsWith("/*")) {
        res.writeHead(308, { Range: `bytes=0-${session.size - 1}` });
        res.end();
        return;
      }
      if (objects.has(session.hash)) return fail(412);
      await rename(path, join(dir, session.hash));
      objects.add(session.hash);
      stats.writes++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ size: String(session.size), crc32c: session.crc.toString() }));
      return;
    }
    const hash = decodeURIComponent(pathname).match(
      /^\/storage\/v1\/b\/my-bucket\/o\/pre\/sha256\/([a-f0-9]{64})$/,
    )?.[1];
    if (!hash || !objects.has(hash)) return fail(404);
    if (searchParams.get("alt") === "media") {
      const body = createReadStream(join(dir, hash));
      body.on("data", (chunk) => {
        stats.sent += chunk.length;
      });
      body.pipe(res);
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    }
  }
  const server = createServer((req, res) => {
    respond(req, res).catch((error) => res.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    await cleanup(dir);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing stub address");
  const endpoint = "http://127.0.0.1:" + address.port;
  const adapter = createGsAdapter(endpoint);
  return {
    stats,
    adapter,
    async place(hash: string, bytes: Uint8Array) {
      await writeFile(join(dir, hash), bytes);
      objects.add(hash);
    },
  };
}
