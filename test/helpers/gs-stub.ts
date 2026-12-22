import { once } from "node:events";
import { createReadStream } from "node:fs";
import { appendFile, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { CRC32C } from "@google-cloud/storage";
import { createGsAdapter } from "../../src/blob-store-gs.ts";
import { cleanup, tempDir } from "./fixture.ts";

export async function gsStub(t: TestContext, prefix = "pre") {
  const dir = await tempDir("gs");
  const objects = new Set<string>();
  const versions = new Map<string, { generation: number; updated: string }>();
  let lastGeneration = 0;
  function touch(hash: string) {
    versions.set(hash, { generation: ++lastGeneration, updated: new Date().toISOString() });
  }
  const knobs = {
    pageSize: 1000,
    deletes: [] as { hash: string; ifGenerationMatch: string | null }[],
    onBeforeDelete: undefined as ((hash: string) => void | Promise<void>) | undefined,
  };
  const sessions = new Map<string, { hash: string; size: number; crc: CRC32C }>();
  const stats = {
    received: 0,
    sent: 0,
    writes: 0,
    status: 0,
    reason: "",
    signed: 0,
    created: 0,
    deleted: 0,
    dribbleMs: 0,
    pages: 0,
  };
  const adc = {
    exchanges: 0,
    reject: false,
    expire: false,
    renewed: 0,
    onSession: undefined as (() => void) | undefined,
    onCommit: undefined as (() => void) | undefined,
  };
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const { pathname, searchParams } = new URL(req.url ?? "", endpoint);
    function fail(code: number, reason = stats.reason) {
      const errors = reason ? [{ reason }] : [];
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code, errors, message: "GCS stub error" } }));
    }
    if (pathname === "/token") {
      adc.exchanges++;
      if (adc.reject) return fail(400);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          access_token: "fixture-" + adc.exchanges,
          expires_in: 3600 * adc.exchanges,
          token_type: "Bearer",
        }),
      );
    }
    const session = sessions.get(pathname);
    if (req.method === "DELETE" && session) {
      sessions.delete(pathname);
      stats.deleted++;
      await rm(join(dir, pathname), { force: true });
      res.writeHead(499);
      return res.end();
    }
    if (!req.headers.authorization?.startsWith("Bearer ")) return fail(401, "required");
    stats.signed++;
    if (stats.status) return fail(stats.status);
    if (req.method === "POST" && pathname === "/upload/storage/v1/b/my-bucket/o") {
      const name = searchParams.get("name");
      const hash = name?.slice(-64);
      if (
        !hash ||
        !/^[a-f0-9]{64}$/.test(hash) ||
        name !== `${prefix}/sha256/${hash}` ||
        searchParams.get("ifGenerationMatch") !== "0" ||
        searchParams.get("uploadType") !== "resumable"
      )
        return fail(400);
      const path = "/session-" + sessions.size;
      sessions.set(path, { hash, size: 0, crc: new CRC32C() });
      stats.created++;
      adc.onSession?.();
      res.writeHead(200, { Location: endpoint + path });
      res.end();
      return;
    }
    if (req.method === "PUT" && session) {
      const path = join(dir, pathname);
      await appendFile(path, "");
      for await (const chunk of req) {
        session.size += chunk.length;
        stats.received += chunk.length;
        session.crc.update(chunk);
        await appendFile(path, chunk);
      }
      if (req.headers["content-range"]?.match(/^bytes \d+-\d+\/\*$/)) {
        res.writeHead(308, { Range: `bytes=0-${session.size - 1}` });
        res.end();
        return;
      }
      if (adc.expire) {
        adc.expire = false;
        return fail(401, "authError");
      }
      if (req.headers.authorization === "Bearer fixture-2") adc.renewed++;
      if (objects.has(session.hash)) return fail(412, "conditionNotMet");
      await rename(path, join(dir, session.hash));
      objects.add(session.hash);
      touch(session.hash);
      stats.writes++;
      adc.onCommit?.();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ size: String(session.size), crc32c: session.crc.toString() }));
      return;
    }
    if (req.method === "GET" && pathname === "/storage/v1/b/my-bucket/o") {
      stats.pages++;
      const listPrefix = searchParams.get("prefix") ?? "";
      const after = searchParams.get("pageToken") ?? "";
      const names = [...objects]
        .map((h) => `${prefix}/sha256/${h}`)
        .filter((name) => name.startsWith(listPrefix) && name > after)
        .sort();
      const page = names.slice(0, knobs.pageSize);
      const items = await Promise.all(
        page.map(async (name) => {
          const hash = name.slice(-64);
          const { size } = await stat(join(dir, hash));
          const { generation, updated } = versions.get(hash)!;
          return {
            name,
            bucket: "my-bucket",
            size: String(size),
            updated,
            generation: String(generation),
          };
        }),
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          kind: "storage#objects",
          items,
          ...(names.length > page.length ? { nextPageToken: page[page.length - 1] } : {}),
        }),
      );
    }
    const hash = decodeURIComponent(pathname).match(
      /^\/storage\/v1\/b\/my-bucket\/o\/pre\/sha256\/([a-f0-9]{64})$/,
    )?.[1];
    if (req.method === "DELETE") {
      const match = searchParams.get("ifGenerationMatch");
      if (hash) {
        knobs.deletes.push({ hash, ifGenerationMatch: match });
        await knobs.onBeforeDelete?.(hash);
      }
      if (!hash || !objects.has(hash)) return fail(404);
      if (match !== null && match !== String(versions.get(hash)?.generation))
        return fail(412, "conditionNotMet");
      objects.delete(hash);
      versions.delete(hash);
      await rm(join(dir, hash), { force: true });
      res.writeHead(204);
      return res.end();
    }
    if (!hash || !objects.has(hash)) return fail(404);
    if (searchParams.get("alt") === "media") {
      const { size } = await stat(join(dir, hash));
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      let first = 0;
      let last = size - 1;
      if (range) {
        first = Number(range[1]);
        if (first >= size) return fail(416, "invalid");
        last = Math.min(range[2] === "" ? last : Number(range[2]), last);
        res.writeHead(206, { "Content-Range": `bytes ${first}-${last}/${size}` });
      }
      if (size === 0) {
        res.end();
        return;
      }
      const body = createReadStream(join(dir, hash), { start: first, end: last });
      body.on("data", (chunk) => {
        stats.sent += chunk.length;
      });
      if (stats.dribbleMs) {
        res.writeHead(200);
        const bytes = await readFile(join(dir, hash));
        let i = 0;
        const timer = setInterval(() => {
          if (i < bytes.length) res.write(bytes.subarray(i++, i));
          else {
            clearInterval(timer);
            res.end();
          }
        }, stats.dribbleMs);
        res.on("close", () => clearInterval(timer));
        body.destroy();
        return;
      }
      body.pipe(res);
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      const { size } = await stat(join(dir, hash));
      const { generation, updated } = versions.get(hash)!;
      res.end(JSON.stringify({ size: String(size), updated, generation: String(generation) }));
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
    knobs,
    adapter,
    adc,
    endpoint,
    async place(hash: string, bytes: Uint8Array) {
      await writeFile(join(dir, hash), bytes);
      objects.add(hash);
      touch(hash);
    },
  };
}
