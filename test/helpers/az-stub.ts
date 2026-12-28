import {
  BlobSASPermissions,
  generateBlobSASQueryParameters,
  type IHttpClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";

/**
 * An in-memory Blob service for the Azure SDK transport: block and single-request uploads, ranged downloads,
 * paged listing of any name by prefix and marker, metadata and property updates, conditional deletes, and
 * Copy Blob from any blob in the container (completing at once, honouring x-ms-source-if-match; requests are
 * recorded in state.copies). `place` stores a store blob by hash; `placeAt` stores any named object.
 */
export async function azStub(
  t: TestContext,
  { accountKey = Buffer.alloc(32, 42).toString("base64") } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "az-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  type Block = { path: string; size: number };
  const staged = new Map<string, Block>();
  const objects = new Map<string, Block[]>();
  const state = {
    received: 0,
    sent: 0,
    commits: 0,
    forbidden: false,
    authenticationErrorDetail: "",
    onBlock: undefined as ((authorization: string) => boolean) | undefined,
    onCommit: undefined as ((authorization: string) => boolean) | undefined,
    auth: "",
    sig: "",
    condition: "",
    pageSize: 1000,
    listPages: 0,
    startFroms: [] as string[],
    deleteIfMatch: "",
    delegationKeys: [] as { start: string; expiry: string; value: string }[],
    metadataCalls: 0,
    onMetadata: undefined as (() => void) | undefined,
    onDelete: undefined as ((key: string) => Promise<void> | void) | undefined,
    copies: [] as { source: string; target: string; ifMatch: string }[],
  };
  const modified = new Map<string, Date>();
  const etags = new Map<string, string>();
  const metadata = new Map<string, Record<string, string>>();
  const contentTypes = new Map<string, string>();
  const tiers = new Map<string, string>();
  let version = 0;
  const stamp = (key: string) => {
    modified.set(key, new Date());
    etags.set(key, `0x8D${String(++version).padStart(12, "0")}`);
  };
  const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  let id = 0;
  async function save(bytes: Uint8Array): Promise<Block> {
    const path = join(dir, String(id++));
    await writeFile(path, bytes);
    return { path, size: bytes.length };
  }
  async function* read(blocks: Block[], first = 0, last = Infinity) {
    let at = 0;
    for (const block of blocks) {
      const from = Math.max(first - at, 0);
      const to = Math.min(last - at, block.size - 1);
      if (from <= to) {
        for await (const chunk of createReadStream(block.path, { start: from, end: to })) {
          state.sent += chunk.length;
          yield chunk;
        }
      }
      at += block.size;
    }
  }
  const transport: IHttpClient = {
    async sendRequest(request) {
      const url = new URL(request.url);
      // Azure decodes the blob name in the path, as listings and prefixes show it.
      const key = decodeURIComponent(url.pathname);
      const headers = request.headers.clone();
      state.auth = headers.get("authorization") ?? "";
      state.sig = url.searchParams.get("sig") ?? "";
      const fail = (status: number, code: string, detail = "") => {
        headers.set("x-ms-error-code", code);
        headers.set("content-type", "application/xml");
        return {
          request,
          status,
          headers,
          bodyAsText: `<Error><Code>${code}</Code><Message>${code}</Message>${detail}</Error>`,
        };
      };
      if (state.forbidden) return fail(403, "AuthorizationPermissionMismatch");
      if (request.method === "POST" && url.searchParams.get("comp") === "userdelegationkey") {
        const body = String(request.body);
        const start = /<Start>([^<]*)<\/Start>/.exec(body)?.[1] ?? "";
        const expiry = /<Expiry>([^<]*)<\/Expiry>/.exec(body)?.[1] ?? "";
        const value = randomBytes(32).toString("base64");
        state.delegationKeys.push({ start, expiry, value });
        headers.set("content-type", "application/xml");
        return {
          request,
          headers,
          status: 200,
          bodyAsText:
            `<?xml version="1.0" encoding="utf-8"?><UserDelegationKey>` +
            `<SignedOid>00000000-0000-0000-0000-000000000001</SignedOid>` +
            `<SignedTid>00000000-0000-0000-0000-000000000002</SignedTid>` +
            `<SignedStart>${start}</SignedStart><SignedExpiry>${expiry}</SignedExpiry>` +
            `<SignedService>b</SignedService><SignedVersion>2023-11-03</SignedVersion>` +
            `<Value>${value}</Value></UserDelegationKey>`,
        };
      }
      if (
        request.method === "GET" &&
        url.searchParams.get("restype") === "container" &&
        url.searchParams.get("comp") === "list"
      ) {
        state.listPages++;
        const container = key.slice(1);
        const prefix = url.searchParams.get("prefix") ?? "";
        const marker = url.searchParams.get("marker") ?? "";
        const startFrom = url.searchParams.get("startFrom") ?? "";
        if (startFrom) state.startFroms.push(startFrom);
        const limit = Math.min(Number(url.searchParams.get("maxresults") ?? 5000), state.pageSize);
        const names = [...objects.keys()]
          .filter((k) => k.startsWith(`${key}/`))
          .map((k) => k.slice(key.length + 1))
          .filter((name) => name.startsWith(prefix) && name > marker && name >= startFrom)
          .sort();
        const includeMetadata = url.searchParams.get("include")?.split(",").includes("metadata");
        const page = names.slice(0, limit);
        const items = page.map((name) => {
          const full = `${key}/${name}`;
          const tags = includeMetadata
            ? Object.entries(metadata.get(full) ?? {})
                .map(([key, value]) => `<${key}>${escape(value)}</${key}>`)
                .join("")
            : "";
          const size = (objects.get(full) ?? []).reduce((n, b) => n + b.size, 0);
          return (
            `<Blob><Name>${escape(name)}</Name><Properties>` +
            `<Last-Modified>${(modified.get(full) ?? new Date(0)).toUTCString()}</Last-Modified>` +
            `<Etag>${etags.get(full)}</Etag><Content-Length>${size}</Content-Length>` +
            `<BlobType>BlockBlob</BlobType></Properties>${tags ? `<Metadata>${tags}</Metadata>` : ""}</Blob>`
          );
        });
        const next = names.length > page.length ? (page[page.length - 1] ?? "") : "";
        headers.set("content-type", "application/xml");
        return {
          request,
          headers,
          status: 200,
          bodyAsText:
            `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ` +
            `ServiceEndpoint="https://account.blob.core.windows.net/" ContainerName="${container}">` +
            `<Prefix>${escape(prefix)}</Prefix><Blobs>${items.join("")}</Blobs>` +
            `<NextMarker>${escape(next)}</NextMarker></EnumerationResults>`,
        };
      }
      if (request.method === "DELETE") {
        await state.onDelete?.(key);
        state.deleteIfMatch = headers.get("if-match") ?? "";
        if (!objects.has(key)) return fail(404, "BlobNotFound");
        if (state.deleteIfMatch && state.deleteIfMatch !== `"${etags.get(key)}"`)
          return fail(412, "ConditionNotMet");
        objects.delete(key);
        modified.delete(key);
        etags.delete(key);
        metadata.delete(key);
        contentTypes.delete(key);
        tiers.delete(key);
        return { request, headers, status: 202 };
      }
      const blocks = objects.get(key);
      if (request.method === "GET" && url.searchParams.get("comp") === "blocklist") {
        const prefix = `${key}\0`;
        const items = [...staged]
          .filter(([name]) => name.startsWith(prefix))
          .map(
            ([name, block]) =>
              `<Block><Name>${escape(name.slice(prefix.length))}</Name><Size>${block.size}</Size></Block>`,
          );
        headers.set("content-type", "application/xml");
        return {
          request,
          headers,
          status: 200,
          bodyAsText: `<?xml version="1.0" encoding="utf-8"?><BlockList><UncommittedBlocks>${items.join("")}</UncommittedBlocks></BlockList>`,
        };
      }
      const copySource = headers.get("x-ms-copy-source");
      if (request.method === "PUT" && copySource) {
        const source = decodeURIComponent(new URL(copySource).pathname);
        const ifMatch = headers.get("x-ms-source-if-match") ?? "";
        state.copies.push({ source, target: key, ifMatch });
        const from = objects.get(source);
        if (!from) return fail(404, "BlobNotFound");
        if (ifMatch && ifMatch !== `"${etags.get(source)}"`)
          return fail(412, "SourceConditionNotMet");
        objects.set(key, from);
        stamp(key);
        const named: Record<string, string> = {};
        for (const [name, value] of Object.entries(headers.rawHeaders()))
          if (name.toLowerCase().startsWith("x-ms-meta-"))
            named[name.slice("x-ms-meta-".length)] = value;
        metadata.set(key, Object.keys(named).length ? named : { ...metadata.get(source) });
        const type = contentTypes.get(source);
        if (type) contentTypes.set(key, type);
        headers.set("x-ms-copy-id", String(++id));
        headers.set("x-ms-copy-status", "success");
        headers.set("last-modified", (modified.get(key) as Date).toUTCString());
        headers.set("etag", `"${etags.get(key)}"`);
        return { request, headers, status: 202 };
      }
      if (request.method === "PUT" && url.searchParams.get("comp") === "properties") {
        if (!objects.has(key)) return fail(404, "BlobNotFound");
        const type = headers.get("x-ms-blob-content-type");
        if (type) contentTypes.set(key, type);
        else contentTypes.delete(key);
        stamp(key);
        headers.set("last-modified", (modified.get(key) as Date).toUTCString());
        headers.set("etag", `"${etags.get(key)}"`);
        return { request, headers, status: 200 };
      }
      if (request.method === "PUT" && url.searchParams.get("comp") === "metadata") {
        state.metadataCalls++;
        state.onMetadata?.();
        if (!objects.has(key)) return fail(404, "BlobNotFound");
        const next: Record<string, string> = {};
        for (const [name, value] of Object.entries(headers.rawHeaders()))
          if (name.toLowerCase().startsWith("x-ms-meta-"))
            next[name.slice("x-ms-meta-".length)] = value;
        metadata.set(key, next);
        stamp(key);
        headers.set("last-modified", (modified.get(key) as Date).toUTCString());
        headers.set("etag", `"${etags.get(key)}"`);
        return { request, headers, status: 200 };
      }
      if (request.method === "PUT") {
        const body = typeof request.body === "function" ? request.body() : request.body;
        if (url.searchParams.get("comp") === "block") {
          if (state.onBlock?.(state.auth)) return fail(401, "ExpiredAuthenticationToken");
          const parts: Buffer[] = [];
          if (body instanceof Uint8Array) parts.push(Buffer.from(body));
          else for await (const part of body as AsyncIterable<Buffer>) parts.push(part);
          const data = Buffer.concat(parts);
          const blockid = url.searchParams.get("blockid") ?? "";
          // Azure: every block id on a blob, uncommitted ones included, has the same length.
          for (const name of staged.keys())
            if (name.startsWith(`${key}\0`) && name.length - key.length - 1 !== blockid.length)
              return fail(400, "InvalidBlobOrBlock");
          staged.set(`${key}\0${blockid}`, await save(data));
          state.received += data.length;
        } else if (!url.searchParams.get("comp") && headers.get("x-ms-blob-type") === "BlockBlob") {
          const parts: Buffer[] = [];
          if (body instanceof Uint8Array || typeof body === "string") parts.push(Buffer.from(body));
          else
            for await (const part of body as AsyncIterable<Buffer>) parts.push(Buffer.from(part));
          const data = Buffer.concat(parts);
          objects.set(key, [await save(data)]);
          stamp(key);
          state.received += data.length;
        } else {
          if (state.onCommit?.(state.auth)) {
            if (state.authenticationErrorDetail)
              return fail(
                401,
                "InvalidAuthenticationInfo",
                `<AuthenticationErrorDetail>${state.authenticationErrorDetail}</AuthenticationErrorDetail>`,
              );
            return fail(401, "ExpiredAuthenticationToken");
          }
          state.condition = headers.get("if-none-match") ?? "";
          if (blocks && state.condition === "*") return fail(412, "ConditionNotMet");
          const committed: Block[] = [];
          for (const match of String(body).matchAll(/<Latest>([^<]+)<\/Latest>/g)) {
            const block = staged.get(`${key}\0${match[1] ?? ""}`);
            if (!block) return fail(400, "InvalidBlockList");
            committed.push(block);
          }
          objects.set(key, committed);
          stamp(key);
          state.commits++;
        }
        return { request, headers, status: 201 };
      }
      if (!blocks) return fail(404, "BlobNotFound");
      const total = blocks.reduce((n, b) => n + b.size, 0);
      headers.set("last-modified", (modified.get(key) ?? new Date(0)).toUTCString());
      headers.set("etag", `"${etags.get(key)}"`);
      for (const [name, value] of Object.entries(metadata.get(key) ?? {}))
        headers.set(`x-ms-meta-${name}`, value);
      const contentType = contentTypes.get(key);
      if (contentType) headers.set("content-type", contentType);
      const tier = tiers.get(key);
      if (tier) headers.set("x-ms-access-tier", tier);
      const range = /^bytes=(\d+)-(\d*)$/.exec(
        headers.get("x-ms-range") ?? headers.get("range") ?? "",
      );
      if (range && request.method === "GET") {
        const first = Number(range[1]);
        if (first >= total) return fail(416, "InvalidRange");
        const last = Math.min(range[2] === "" ? total - 1 : Number(range[2]), total - 1);
        headers.set("content-length", String(last - first + 1));
        headers.set("content-range", `bytes ${first}-${last}/${total}`);
        return {
          request,
          headers,
          status: 206,
          readableStreamBody: Readable.from(read(blocks, first, last)),
        };
      }
      headers.set("content-length", String(total));
      return {
        request,
        headers,
        status: 200,
        readableStreamBody: request.method === "GET" ? Readable.from(read(blocks)) : undefined,
      };
    },
  };
  /** Serves a SAS link from the stored objects when its signature checks out. */
  const fetchLink: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const q = url.searchParams;
    const [, containerName = "", ...name] = url.pathname.split("/");
    const blobName = name.join("/");
    const se = q.get("se");
    const sp = q.get("sp");
    const sv = q.get("sv");
    const sig = q.get("sig");
    if (!se || !sp || !sv || !sig || Date.parse(se) < Date.now())
      return new Response(null, { status: 403 });
    const values = {
      containerName,
      blobName,
      version: sv,
      expiresOn: new Date(se),
      permissions: BlobSASPermissions.parse(sp),
      ...(q.get("st") ? { startsOn: new Date(q.get("st") as string) } : {}),
      ...(q.get("rsct") ? { contentType: q.get("rsct") as string } : {}),
      ...(q.get("rscd") ? { contentDisposition: q.get("rscd") as string } : {}),
    };
    const matches = (made: { signature: string }) => made.signature === sig;
    let signed: boolean;
    if (q.get("skoid")) {
      signed = state.delegationKeys.some(({ value, start, expiry }) => {
        const key = {
          signedObjectId: q.get("skoid") ?? "",
          signedTenantId: q.get("sktid") ?? "",
          signedStartsOn: new Date(q.get("skt") ?? start),
          signedExpiresOn: new Date(q.get("ske") ?? expiry),
          signedService: q.get("sks") ?? "",
          signedVersion: q.get("skv") ?? "",
          value,
        };
        return matches(generateBlobSASQueryParameters(values, key, "account"));
      });
    } else {
      signed = matches(
        generateBlobSASQueryParameters(
          values,
          new StorageSharedKeyCredential("account", accountKey),
        ),
      );
    }
    if (!signed) return new Response(null, { status: 403 });
    const blocks = objects.get(decodeURIComponent(url.pathname));
    if (!blocks) return new Response(null, { status: 404 });
    const parts: Uint8Array[] = [];
    for await (const chunk of read(blocks)) parts.push(chunk);
    const headers = new Headers();
    if (q.get("rsct")) headers.set("content-type", q.get("rsct") as string);
    if (q.get("rscd")) headers.set("content-disposition", q.get("rscd") as string);
    return new Response(Buffer.concat(parts), { status: 200, headers });
  };
  return {
    transport,
    /** What the stub keeps for a stored blob. */
    inspect(hash: string) {
      const key = `/container/pre/sha256/${hash}`;
      return {
        exists: objects.has(key),
        metadata: metadata.get(key),
        contentType: contentTypes.get(key),
        tier: tiers.get(key),
        modified: modified.get(key),
      };
    },
    /** Deletes a blob the way a sweep would, without going through the adapter. */
    drop(hash: string) {
      const key = `/container/pre/sha256/${hash}`;
      objects.delete(key);
      modified.delete(key);
      etags.delete(key);
    },
    state,
    fetch: fetchLink,
    /** Puts an object at a container-relative name, anywhere in the container. */
    async placeAt(
      name: string,
      bytes: Uint8Array,
      extra: { metadata?: Record<string, string>; contentType?: string } = {},
    ) {
      const key = `/container/${name}`;
      objects.set(key, [await save(bytes)]);
      stamp(key);
      if (extra.metadata) metadata.set(key, extra.metadata);
      if (extra.contentType) contentTypes.set(key, extra.contentType);
    },
    /** Whether a blob exists at a container-relative name. */
    has: (name: string) => objects.has(`/container/${name}`),
    async place(
      hash: string,
      bytes: Uint8Array,
      extra: {
        metadata?: Record<string, string>;
        contentType?: string;
        tier?: string;
        modified?: Date;
      } = {},
    ) {
      const key = `/container/pre/sha256/${hash}`;
      objects.set(key, [await save(bytes)]);
      stamp(key);
      if (extra.metadata) metadata.set(key, extra.metadata);
      if (extra.contentType) contentTypes.set(key, extra.contentType);
      if (extra.tier) tiers.set(key, extra.tier);
      if (extra.modified) modified.set(key, extra.modified);
    },
  };
}
