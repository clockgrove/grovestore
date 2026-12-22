import { once } from "node:events";
import {
  createHash,
  createPublicKey,
  createSign,
  createVerify,
  generateKeyPairSync,
} from "node:crypto";
import { createReadStream, renameSync } from "node:fs";
import { appendFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { CRC32C } from "@google-cloud/storage";
import { createGsAdapter } from "../../src/blob-store-gs.ts";
import { cleanup, tempDir } from "./fixture.ts";

function strictEncode(value: string) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

export async function gsStub(t: TestContext, prefix = "pre") {
  const dir = await tempDir("gs");
  const objects = new Set<string>();
  interface Version {
    generation: number;
    updated: string;
    metageneration: number;
    contentType: string;
    storageClass: string;
    kmsKeyName?: string;
    cacheControl?: string;
    metadata?: Record<string, string>;
  }
  const versions = new Map<string, Version>();
  const others = new Map<string, Buffer>();
  let lastGeneration = 0;
  let lastSession = 0;
  function touch(hash: string, planted: Partial<Version> = {}) {
    versions.set(hash, {
      generation: ++lastGeneration,
      updated: new Date().toISOString(),
      metageneration: 1,
      contentType: "application/octet-stream",
      storageClass: "STANDARD",
      ...planted,
    });
  }
  function describe(hash: string, size: number) {
    const { generation, ...rest } = versions.get(hash)!;
    return { size: String(size), generation: String(generation), ...rest };
  }
  const knobs = {
    pageSize: 1000,
    startOffsets: [] as string[],
    deletes: [] as { hash: string; ifGenerationMatch: string | null }[],
    publicKeys: new Map<string, string>(),
    signBlobCalls: 0,
    refuseSignBlob: false,
    requests: 0,
    failNext: [] as number[],
    dropAfterCommit: 0,
    onBeforePatch: undefined as ((hash: string) => void) | undefined,
    onBeforeDelete: undefined as ((hash: string) => void | Promise<void>) | undefined,
    partUploads: [] as string[],
    composes: 0,
  };
  const partObjects = new Map<string, Buffer>();
  const BOUNDARY = "===============storage_multipart_boundary==";
  const iamKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sessions = new Map<
    string,
    { hash: string; size: number; crc: CRC32C; cacheControl?: string }
  >();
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
    shared: 0,
    patches: 0,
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
    if (req.method === "POST" && pathname.endsWith(":generateAccessToken")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          accessToken: "fixture-impersonated",
          expireTime: new Date(Date.now() + 3600000).toISOString(),
        }),
      );
    }
    if (req.method === "GET" && searchParams.has("X-Goog-Signature")) {
      const query = [...searchParams].filter(([key]) => key !== "X-Goog-Signature");
      const canonicalQuery = query
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, value]) => `${strictEncode(key)}=${strictEncode(value)}`)
        .join("&");
      const date = searchParams.get("X-Goog-Date") ?? "";
      const credential = searchParams.get("X-Goog-Credential") ?? "";
      const [email, ...scope] = credential.split("/");
      const expires = Number(searchParams.get("X-Goog-Expires"));
      const canonical = [
        "GET",
        pathname,
        canonicalQuery,
        `host:${req.headers.host?.replace(/:\d+$/, "")}\n`,
        "host",
        "UNSIGNED-PAYLOAD",
      ].join("\n");
      const toSign = [
        "GOOG4-RSA-SHA256",
        date,
        scope.join("/"),
        createHash("sha256").update(canonical).digest("hex"),
      ].join("\n");
      const key = knobs.publicKeys.get(email ?? "");
      const [y = 0, mo = 1, d = 0, h = 0, mi = 0, sec = 0] = (
        /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(date)?.slice(1) ?? []
      ).map(Number);
      const start = Date.UTC(y, mo - 1, d, h, mi, sec);
      if (!(expires <= 604800)) return fail(400, "invalid");
      const valid =
        key !== undefined &&
        searchParams.get("X-Goog-Algorithm") === "GOOG4-RSA-SHA256" &&
        searchParams.get("X-Goog-SignedHeaders") === "host" &&
        createVerify("RSA-SHA256")
          .update(toSign)
          .verify(key, searchParams.get("X-Goog-Signature") ?? "", "hex");
      if (!valid || Date.now() > start + expires * 1000) return fail(403, "forbidden");
      const hash = pathname.startsWith(`/my-bucket/${prefix}/sha256/`)
        ? pathname.slice(`/my-bucket/${prefix}/sha256/`.length).match(/^([a-f0-9]{64})$/)?.[1]
        : undefined;
      if (!hash || !objects.has(hash)) return fail(404);
      stats.shared++;
      const type = searchParams.get("response-content-type");
      const disposition = searchParams.get("response-content-disposition");
      res.writeHead(200, {
        ...(type === null ? {} : { "Content-Type": type }),
        ...(disposition === null ? {} : { "Content-Disposition": disposition }),
      });
      return res.end(await readFile(join(dir, hash)));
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
    const signBlob = /^\/iam\/(.+):signBlob$/.exec(pathname);
    if (req.method === "POST" && signBlob) {
      knobs.signBlobCalls++;
      if (knobs.refuseSignBlob) return fail(403, "forbidden");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = Buffer.from(JSON.parse(Buffer.concat(chunks).toString()).payload, "base64");
      const email = decodeURIComponent(signBlob[1] ?? "");
      knobs.publicKeys.set(
        email,
        createPublicKey(iamKey.privateKey).export({ format: "pem", type: "spki" }).toString(),
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          keyId: "stub-key",
          signedBlob: createSign("RSA-SHA256").update(payload).sign(iamKey.privateKey, "base64"),
        }),
      );
    }
    knobs.requests++;
    const scripted = knobs.failNext.shift();
    if (scripted === -1) return req.socket.destroy();
    if (scripted) {
      req.resume();
      return fail(scripted);
    }
    if (stats.status) return fail(stats.status);
    if (
      req.method === "POST" &&
      pathname === "/upload/storage/v1/b/my-bucket/o" &&
      searchParams.get("uploadType") === "multipart" &&
      (searchParams.get("name") ?? "").startsWith(`${prefix}/sha256/.parts/`)
    ) {
      const name = searchParams.get("name") ?? "";
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const second = body.indexOf(`--${BOUNDARY}\r\n`, body.indexOf("\r\n\r\n"));
      const start = body.indexOf("\r\n\r\n", second) + 4;
      const data = body.subarray(start, body.lastIndexOf(`\r\n--${BOUNDARY}--`));
      knobs.partUploads.push(name);
      stats.received += data.length;
      partObjects.set(name, Buffer.from(data));
      touch(name);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          name,
          bucket: "my-bucket",
          ...describe(name, data.length),
          md5Hash: createHash("md5").update(data).digest("base64"),
        }),
      );
    }
    const compose = decodeURIComponent(pathname).match(
      /^\/storage\/v1\/b\/my-bucket\/o\/(.+)\/compose$/,
    );
    if (req.method === "POST" && compose) {
      const target = compose[1] as string;
      const composeHash = target.slice(-64);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (
        target !== `${prefix}/sha256/${composeHash}` ||
        searchParams.get("ifGenerationMatch") !== "0"
      )
        return fail(400);
      const sources = (body.sourceObjects as { name: string }[]).map((s) =>
        partObjects.get(s.name),
      );
      if (sources.some((source) => source === undefined)) return fail(404);
      knobs.composes++;
      if (objects.has(composeHash)) return fail(412, "conditionNotMet");
      const bytes = Buffer.concat(sources as Buffer[]);
      await writeFile(join(dir, composeHash), bytes);
      objects.add(composeHash);
      touch(composeHash, {
        ...(body.destination?.contentType ? { contentType: body.destination.contentType } : {}),
        ...(body.destination?.cacheControl ? { cacheControl: body.destination.cacheControl } : {}),
      });
      stats.writes++;
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          name: target,
          bucket: "my-bucket",
          ...describe(composeHash, bytes.length),
        }),
      );
    }
    if (
      req.method === "POST" &&
      pathname === "/upload/storage/v1/b/my-bucket/o" &&
      searchParams.get("uploadType") !== "resumable"
    ) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      let name = searchParams.get("name");
      let bytes = body;
      if (searchParams.get("uploadType") === "multipart") {
        const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(req.headers["content-type"] ?? "");
        const text = body.toString("latin1");
        const parts = text.split("--" + (boundary?.[1] ?? boundary?.[2]));
        const split = (part: string) => {
          const at = part.indexOf("\r\n\r\n");
          return [part.slice(0, at), part.slice(at + 4, part.length - 2)] as const;
        };
        const [, json] = split(parts[1] ?? "");
        name = JSON.parse(json).name ?? name;
        bytes = Buffer.from(split(parts[2] ?? "")[1], "latin1");
      }
      if (!name || name.startsWith(`${prefix}/sha256/`)) return fail(400);
      others.set(name, bytes);
      touch(name);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ name, bucket: "my-bucket", ...describe(name, bytes.length) }),
      );
    }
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
      const path = "/session-" + ++lastSession;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const { cacheControl } = raw ? JSON.parse(raw) : ({} as { cacheControl?: string });
      sessions.set(path, { hash, size: 0, crc: new CRC32C(), cacheControl });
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
      // Synchronous, so of two uploads that finish together one commits and the other gets the 412.
      renameSync(path, join(dir, session.hash));
      objects.add(session.hash);
      touch(session.hash, session.cacheControl ? { cacheControl: session.cacheControl } : {});
      stats.writes++;
      adc.onCommit?.();
      if (knobs.dropAfterCommit > 0) {
        knobs.dropAfterCommit--;
        return req.socket.destroy();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ size: String(session.size), crc32c: session.crc.toString() }));
      return;
    }
    if (req.method === "GET" && pathname === "/storage/v1/b/my-bucket/o") {
      stats.pages++;
      const listPrefix = searchParams.get("prefix") ?? "";
      const after = searchParams.get("pageToken") ?? "";
      const startOffset = searchParams.get("startOffset");
      if (startOffset !== null) knobs.startOffsets.push(startOffset);
      const names = [...objects.keys(), ...others.keys()]
        .map((h) => (others.has(h) ? h : `${prefix}/sha256/${h}`))
        .concat([...partObjects.keys()])
        .filter(
          (name) => name.startsWith(listPrefix) && name > after && name >= (startOffset ?? ""),
        )
        .sort();
      const maxResults = Number(searchParams.get("maxResults") ?? Infinity);
      const page = names.slice(0, Math.min(knobs.pageSize, maxResults));
      const items = await Promise.all(
        page.map(async (name) => {
          const held = partObjects.get(name);
          if (held) {
            return {
              name,
              bucket: "my-bucket",
              ...describe(name, held.length),
              md5Hash: createHash("md5").update(held).digest("base64"),
            };
          }
          const other = others.get(name);
          if (other) return { name, bucket: "my-bucket", ...describe(name, other.length) };
          const hash = name.slice(-64);
          const { size } = await stat(join(dir, hash));
          return { name, bucket: "my-bucket", ...describe(hash, size) };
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
    const otherName = /^\/storage\/v1\/b\/my-bucket\/o\/(.+)$/.exec(
      decodeURIComponent(pathname),
    )?.[1];
    if (otherName && !otherName.startsWith(`${prefix}/sha256/`)) {
      const bytes = others.get(otherName);
      if (!bytes) return fail(404);
      if (req.method === "DELETE") {
        others.delete(otherName);
        versions.delete(otherName);
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "GET" && searchParams.get("alt") === "media") {
        res.writeHead(200);
        return res.end(bytes);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(describe(otherName, bytes.length)));
    }
    const objectPath = decodeURIComponent(pathname);
    const blobPath = `/storage/v1/b/my-bucket/o/${prefix}/sha256/`;
    const hash = objectPath.startsWith(blobPath)
      ? objectPath.slice(blobPath.length).match(/^([a-f0-9]{64})$/)?.[1]
      : undefined;
    const partName = decodeURIComponent(pathname).match(
      /^\/storage\/v1\/b\/my-bucket\/o\/(.+)$/,
    )?.[1];
    if (req.method === "DELETE" && partName && partObjects.has(partName)) {
      partObjects.delete(partName);
      versions.delete(partName);
      res.writeHead(204);
      return res.end();
    }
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
    if (req.method === "PATCH") stats.patches++;
    if (req.method === "PATCH" && hash) knobs.onBeforePatch?.(hash);
    if (!hash || !objects.has(hash)) return fail(404);
    if (req.method === "PATCH") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const current = versions.get(hash)!;
      current.metadata = { ...current.metadata, ...body.metadata };
      current.metageneration++;
      current.updated = new Date().toISOString();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(describe(hash, (await stat(join(dir, hash))).size)));
    }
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
      res.end(JSON.stringify(describe(hash, size)));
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
  const adapter = createGsAdapter(endpoint, endpoint + "/iam/");
  return {
    stats,
    knobs,
    adapter,
    adc,
    endpoint,
    async place(
      hash: string,
      bytes: Uint8Array,
      planted: {
        contentType?: string;
        storageClass?: string;
        kmsKeyName?: string;
        updated?: Date;
      } = {},
    ) {
      await writeFile(join(dir, hash), bytes);
      objects.add(hash);
      const { updated, ...rest } = planted;
      touch(hash, { ...rest, ...(updated ? { updated: updated.toISOString() } : {}) });
    },
    partNames() {
      return [...partObjects.keys()].sort();
    },
    metadataOf(hash: string) {
      return versions.get(hash);
    },
    drop(hash: string) {
      objects.delete(hash);
      versions.delete(hash);
    },
  };
}
