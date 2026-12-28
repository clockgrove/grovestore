import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { crc32 } from "node:zlib";

/**
 * An in-memory S3 behind the SDK's `requestHandler` seam: the SDK's own signing, checksums, retries and
 * error parsing run against it. The `aws` profile accepts flexible checksum headers and aws-chunked trailers.
 * The `r2` profile answers 501 NotImplemented to any request that carries `x-amz-checksum-*`,
 * `x-amz-sdk-checksum-algorithm`, `x-amz-trailer` or an aws-chunked content encoding, and aborts a
 * multipart upload itself whenever its CompleteMultipartUpload fails.
 * CopyObject (a PUT with `x-amz-copy-source`) copies a held object, refuses a copy onto itself without
 * `x-amz-metadata-directive: REPLACE`, and takes the attributes from the request under REPLACE, else from the source.
 * `x-amz-copy-source-if-match` makes a copy answer 412 PreconditionFailed when the source's ETag differs; a source may be any key.
 * UploadPartCopy (a part PUT with `x-amz-copy-source`) copies `x-amz-copy-source-range` of a held object into an upload, under the same condition.
 * ListObjectsV2 lists any keys by Prefix, pages by `max-keys` (capped by `pageSize`) and ContinuationToken.
 * Objects keep a content type, user metadata, storage class and server-side encryption, and HEAD and GET report them.
 * GetObject honours `Range: bytes=a-b` (206 with the slice; 416 InvalidRange for an empty object).
 * Each recorded request carries `at`, the time it arrived.
 */
export type S3Profile = "aws" | "r2";

export interface RecordedRequest {
  operation: string;
  method: string;
  hostname: string;
  path: string;
  /** The object key, decoded; empty for bucket and STS calls. */
  key: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  /** Body length after aws-chunked decoding. */
  bodyLength: number;
  bodySha256: string;
  /** Checksums received, by algorithm, from headers or the trailer. */
  checksums: Record<string, string>;
  status: number;
  /** Date.now() when the request arrived. */
  at: number;
}

export interface Scripted {
  status: number;
  code?: string;
  message?: string;
  headers?: Record<string, string>;
}

interface Upload {
  key: string;
  parts: Map<number, Buffer>;
  /** The base64 SHA-256 each part was sent with. */
  checksums: Map<number, string>;
  attributes: Attributes;
}

interface StoredObject {
  bytes: Buffer;
  etag: string;
  modified: Date;
  contentType?: string;
  metadata?: Record<string, string>;
  storageClass?: string;
  sse?: string;
  kmsKeyId?: string;
}

/** The attributes an object keeps beyond its bytes. */
type Attributes = Pick<
  StoredObject,
  "contentType" | "metadata" | "storageClass" | "sse" | "kmsKeyId"
>;

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  code?: string;
  message?: string;
}

interface Incoming {
  method: string;
  hostname: string;
  path: string;
  query?: Record<string, string | string[] | null | undefined>;
  headers: Record<string, string>;
  body?: unknown;
}

const BUCKET = "bucket";
const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function attributesOf(headers: Record<string, string>): Attributes {
  const metadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith("x-amz-meta-")) metadata[name.slice("x-amz-meta-".length)] = value;
  }
  return {
    contentType: headers["content-type"],
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    storageClass: headers["x-amz-storage-class"],
    sse: headers["x-amz-server-side-encryption"],
    kmsKeyId: headers["x-amz-server-side-encryption-aws-kms-key-id"],
  };
}

function attributeHeaders(object: StoredObject): Record<string, string> {
  const out: Record<string, string> = {
    "content-type": object.contentType ?? "application/octet-stream",
  };
  for (const [name, value] of Object.entries(object.metadata ?? {}))
    out[`x-amz-meta-${name}`] = value;
  if (object.storageClass && object.storageClass !== "STANDARD")
    out["x-amz-storage-class"] = object.storageClass;
  if (object.sse) out["x-amz-server-side-encryption"] = object.sse;
  if (object.kmsKeyId) out["x-amz-server-side-encryption-aws-kms-key-id"] = object.kmsKeyId;
  return out;
}

async function readBody(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function decodeChunked(raw: Buffer): { data: Buffer; trailers: Record<string, string> } {
  const parts: Buffer[] = [];
  let pos = 0;
  for (;;) {
    const eol = raw.indexOf("\r\n", pos);
    if (eol < 0) throw new Error("aws-chunked body ends inside a chunk header");
    const size = Number.parseInt(raw.toString("latin1", pos, eol).split(";")[0] ?? "", 16);
    pos = eol + 2;
    if (Number.isNaN(size)) throw new Error("aws-chunked chunk size is not hex");
    if (size === 0) break;
    parts.push(raw.subarray(pos, pos + size));
    pos += size;
    if (raw.toString("latin1", pos, pos + 2) !== "\r\n")
      throw new Error("aws-chunked chunk lacks CRLF");
    pos += 2;
  }
  const trailers: Record<string, string> = {};
  for (const line of raw.toString("utf8", pos).split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon > 0)
      trailers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { data: Buffer.concat(parts), trailers };
}

const CHECKSUMS: Record<string, ((data: Buffer) => string) | undefined> = {
  crc32: (data) => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(crc32(data));
    return out.toString("base64");
  },
  sha1: (data) => createHash("sha1").update(data).digest("base64"),
  sha256: (data) => createHash("sha256").update(data).digest("base64"),
  crc32c: undefined,
  crc64nvme: undefined,
};

export class S3Stub {
  readonly profile: S3Profile;
  readonly requests: RecordedRequest[] = [];
  readonly objects = new Map<string, StoredObject>();
  readonly uploads = new Map<string, Upload>();
  /** What GetBucketVersioning reports: Enabled, Suspended, or undefined for a bucket that never had it. */
  versioning: "Enabled" | "Suspended" | undefined;
  callerArn = "arn:aws:iam::123456789012:user/stub-caller";
  pageSize = 1000;
  /** A PutObject or CompleteMultipartUpload that carries if-none-match answers 501, as some S3-compatible services do. */
  rejectConditionalWrites = false;
  readonly metadata = { handlerProtocol: "http/1.1" };
  #scripts = new Map<string, Scripted[]>();
  #failing = new Map<string, Scripted>();
  #nextUpload = 0;

  /** Access key id to secret: a presigned PUT is served only when its signature verifies against these. */
  readonly keys: Record<string, string>;

  constructor(profile: S3Profile, options: { keys?: Record<string, string> } = {}) {
    this.profile = profile;
    this.keys = options.keys ?? {};
  }

  /** The next call of this operation answers with this error, once. */
  script(operation: string, answer: Scripted): this {
    const queue = this.#scripts.get(operation) ?? [];
    queue.push(answer);
    this.#scripts.set(operation, queue);
    return this;
  }

  /** Every call of this operation answers 403 (400 for ExpiredToken). */
  fail(operation: string, code: "AccessDenied" | "ExpiredToken" | "InvalidAccessKeyId"): this {
    this.#failing.set(operation, {
      status: code === "ExpiredToken" ? 400 : 403,
      code,
      message: `${code} from the stub`,
    });
    return this;
  }

  /** Puts raw bytes under a key, bypassing every check; `modified` defaults to now. */
  plant(key: string, bytes: Uint8Array, attributes: Attributes & { modified?: Date } = {}): void {
    const buffer = Buffer.from(bytes);
    const { modified, ...kept } = attributes;
    this.objects.set(key, {
      bytes: buffer,
      modified: modified ?? new Date(Math.floor(Date.now() / 1000) * 1000),
      etag: `"${md5(buffer)}"`,
      ...kept,
    });
  }

  calls(operation: string): RecordedRequest[] {
    return this.requests.filter((r) => r.operation === operation);
  }

  /**
   * A `fetch` that serves a presigned GET of a held object and a presigned PUT; an expired or unsigned link is refused.
   * A PUT is checked for its SigV4 query signature, its x-amz-checksum-sha256 and its if-none-match.
   */
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const query = url.searchParams;
    const missing = [
      "X-Amz-Algorithm",
      "X-Amz-Credential",
      "X-Amz-Date",
      "X-Amz-Expires",
      "X-Amz-SignedHeaders",
      "X-Amz-Signature",
    ].filter((name) => !query.has(name));
    if (missing.length > 0) {
      return this.#xml(403, "AccessDenied", `The link lacks ${missing.join(", ")}`);
    }
    const issued = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(query.get("X-Amz-Date") ?? "");
    if (!issued) return this.#xml(403, "AccessDenied", "X-Amz-Date is not a SigV4 date");
    const [year, month, day, hour, minute, second] = issued.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const expires =
      Date.UTC(year, month - 1, day, hour, minute, second) +
      Number(query.get("X-Amz-Expires")) * 1000;
    if (Date.now() > expires) return this.#xml(403, "AccessDenied", "Request has expired");
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const { key } = this.#route(
      { method, hostname: url.hostname, path: url.pathname, headers: {} },
      {},
    );
    if (method === "PUT") {
      const sent = new Headers(init?.headers);
      const body = await readBody(init?.body);
      return this.#presignedPut(url, key, sent, body);
    }
    const object = this.objects.get(key);
    if (!object) return this.#xml(404, "NoSuchKey", "The specified key does not exist.");
    const headers: Record<string, string> = {};
    const type = query.get("response-content-type");
    const disposition = query.get("response-content-disposition");
    if (type !== null) headers["content-type"] = type;
    if (disposition !== null) headers["content-disposition"] = disposition;
    return new Response(new Uint8Array(object.bytes), { status: 200, headers });
  };

  #presignedPut(url: URL, key: string, sent: Headers, body: Buffer): Response {
    const query = url.searchParams;
    const credential = (query.get("X-Amz-Credential") ?? "").split("/");
    const [keyId = "", day = "", region = "", service = "", terminator = ""] = credential;
    const secret = this.keys[keyId];
    const names = (query.get("X-Amz-SignedHeaders") ?? "").split(";");
    const value = (name: string) =>
      name === "host"
        ? url.host
        : name === "content-length"
          ? String(body.length)
          : (sent.get(name) ?? "").trim().replace(/\s+/g, " ");
    const encode = (text: string) =>
      encodeURIComponent(text).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    const canonicalQuery = [...query.entries()]
      .filter(([name]) => name !== "X-Amz-Signature")
      .map(([name, v]) => [encode(name), encode(v)] as const)
      .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
      .map(([name, v]) => `${name}=${v}`)
      .join("&");
    const canonical = [
      "PUT",
      url.pathname,
      canonicalQuery,
      names.map((name) => `${name}:${value(name)}\n`).join(""),
      names.join(";"),
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const scope = `${day}/${region}/${service}/${terminator}`;
    const toSign = [
      "AWS4-HMAC-SHA256",
      query.get("X-Amz-Date"),
      scope,
      createHash("sha256").update(canonical).digest("hex"),
    ].join("\n");
    const hmac = (k: string | Buffer, text: string) =>
      createHmac("sha256", k).update(text).digest();
    let signature = "";
    if (secret !== undefined) {
      let derived = hmac(`AWS4${secret}`, day);
      for (const part of [region, service, terminator, toSign]) derived = hmac(derived, part);
      signature = derived.toString("hex");
    }
    if (secret === undefined || signature !== query.get("X-Amz-Signature")) {
      return this.#xml(403, "SignatureDoesNotMatch", "The request signature does not match");
    }
    const declared = sent.get("x-amz-checksum-sha256");
    if (declared !== null && declared !== createHash("sha256").update(body).digest("base64")) {
      return this.#xml(400, "BadDigest", "The sha256 checksum does not match the body");
    }
    if (sent.get("if-none-match") === "*" && this.objects.has(key)) {
      return this.#xml(
        412,
        "PreconditionFailed",
        "At least one of the pre-conditions you specified did not hold",
      );
    }
    this.plant(key, body);
    return new Response(null, {
      status: 200,
      headers: { etag: this.objects.get(key)?.etag ?? "" },
    });
  }

  #xml(status: number, code: string, message: string): Response {
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`,
      { status, headers: { "content-type": "application/xml" } },
    );
  }

  updateHttpClientConfig(): void {}
  httpHandlerConfigs(): Record<string, never> {
    return {};
  }
  destroy(): void {}

  async handle(
    request: Incoming,
    _options?: { abortSignal?: AbortSignal },
  ): Promise<{
    response: { statusCode: number; headers: Record<string, string>; body: Readable };
  }> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers))
      headers[name.toLowerCase()] = String(value);
    const query: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.query ?? {})) {
      query[name] = Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
    }
    const { operation, key } = this.#route(request, query);
    const record: RecordedRequest = {
      operation,
      method: request.method,
      hostname: request.hostname,
      path: request.path,
      key,
      query,
      headers,
      bodyLength: 0,
      bodySha256: "",
      checksums: {},
      status: 0,
      at: Date.now(),
    };
    this.requests.push(record);

    const raw = await readBody(request.body);
    let data = raw;
    let trailers: Record<string, string> = {};
    let reply: Reply | undefined;
    try {
      if ((headers["content-encoding"] ?? "").includes("aws-chunked")) {
        ({ data, trailers } = decodeChunked(raw));
        const declared = headers["x-amz-decoded-content-length"];
        if (declared !== undefined && Number(declared) !== data.length) {
          throw new Error("x-amz-decoded-content-length differs from the decoded body");
        }
      }
    } catch (error) {
      reply = this.#error(400, "IncompleteBody", (error as Error).message);
      return this.#finish(record, reply);
    }
    record.bodyLength = data.length;
    record.bodySha256 = sha256(data);
    const sent = { ...headers, ...trailers };
    for (const [name, value] of Object.entries(sent)) {
      if (!name.startsWith("x-amz-checksum-")) continue;
      const algorithm = name.slice("x-amz-checksum-".length);
      if (algorithm in CHECKSUMS) record.checksums[algorithm] = value;
    }

    reply = this.#authenticate(headers) ?? this.#unsupported(headers);
    if (!reply) {
      for (const [algorithm, value] of Object.entries(record.checksums)) {
        const actual = CHECKSUMS[algorithm]?.(data);
        if (actual !== undefined && actual !== value) {
          reply = this.#error(
            400,
            "BadDigest",
            `The ${algorithm} checksum does not match the body`,
          );
        }
      }
    }
    reply ??=
      this.#scripted(operation) ?? this.#serve(operation, key, query, headers, data, request);
    if (operation === "CompleteMultipartUpload" && this.profile === "r2" && reply.status >= 300) {
      this.uploads.delete(query.uploadId ?? "");
    }
    return this.#finish(record, reply);
  }

  #route(request: Incoming, query: Record<string, string>): { operation: string; key: string } {
    const { method } = request;
    if (request.hostname.startsWith("sts.")) return { operation: "GetCallerIdentity", key: "" };
    let path = request.path;
    if (request.hostname.startsWith(`${BUCKET}.`)) path = path.replace(/^\//, "");
    else path = path.replace(new RegExp(`^/${BUCKET}(/|$)`), "");
    const key = path.replace(/^\//, "").split("/").map(decodeURIComponent).join("/");
    if (key === "") {
      if (method === "GET" && "session" in query) return { operation: "CreateSession", key };
      if (method === "GET" && "versioning" in query)
        return { operation: "GetBucketVersioning", key };
      if (method === "GET") return { operation: "ListObjectsV2", key };
      return { operation: `${method}Bucket`, key };
    }
    if (method === "PUT") {
      if ("x-amz-copy-source" in request.headers || "X-Amz-Copy-Source" in request.headers)
        return { operation: "partNumber" in query ? "UploadPartCopy" : "CopyObject", key };
      return { operation: "partNumber" in query ? "UploadPart" : "PutObject", key };
    }
    if (method === "POST") {
      if ("uploads" in query) return { operation: "CreateMultipartUpload", key };
      if ("uploadId" in query) return { operation: "CompleteMultipartUpload", key };
    }
    if (method === "DELETE") {
      return { operation: "uploadId" in query ? "AbortMultipartUpload" : "DeleteObject", key };
    }
    if (method === "HEAD") return { operation: "HeadObject", key };
    if (method === "GET" && "uploadId" in query) return { operation: "ListParts", key };
    if (method === "GET") return { operation: "GetObject", key };
    return { operation: `${method}Unknown`, key };
  }

  #authenticate(headers: Record<string, string>): Reply | undefined {
    const auth = headers.authorization ?? "";
    if (
      !/^AWS4-HMAC-SHA256 Credential=[^/\s,]+\/[^,\s]+, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/.test(
        auth,
      )
    ) {
      return this.#error(403, "AccessDenied", "The request carries no SigV4 Authorization header");
    }
    return undefined;
  }

  #unsupported(headers: Record<string, string>): Reply | undefined {
    if (this.profile !== "r2") return undefined;
    const names = Object.keys(headers);
    if (
      names.some((n) => n.startsWith("x-amz-checksum-")) ||
      names.includes("x-amz-sdk-checksum-algorithm") ||
      names.includes("x-amz-trailer") ||
      (headers["content-encoding"] ?? "").includes("aws-chunked")
    ) {
      return this.#error(
        501,
        "NotImplemented",
        "A header you provided implies functionality that is not implemented",
      );
    }
    return undefined;
  }

  #scripted(operation: string): Reply | undefined {
    const next = this.#scripts.get(operation)?.shift();
    const answer = next ?? this.#failing.get(operation);
    if (!answer) return undefined;
    return {
      ...this.#error(
        answer.status,
        answer.code ?? "InternalError",
        answer.message ?? answer.code ?? "scripted",
      ),
      headers: answer.headers ?? {},
    };
  }

  #serve(
    operation: string,
    key: string,
    query: Record<string, string>,
    headers: Record<string, string>,
    data: Buffer,
    request: Incoming,
  ): Reply {
    const xml = (body: string) => ({
      status: 200,
      headers: { "content-type": "application/xml" },
      body: `<?xml version="1.0" encoding="UTF-8"?>${body}`,
    });
    switch (operation) {
      case "GetCallerIdentity":
        if (request.method !== "POST") return this.#error(400, "InvalidAction", "Use POST");
        return xml(
          `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>${escapeXml(this.callerArn)}</Arn><UserId>AIDASTUB</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`,
        );
      case "CreateSession":
        return xml(
          `<CreateSessionResult><Credentials><AccessKeyId>stub</AccessKeyId><SecretAccessKey>stub</SecretAccessKey><SessionToken>stub</SessionToken><Expiration>${new Date(Date.now() + 3600000).toISOString()}</Expiration></Credentials></CreateSessionResult>`,
        );
      case "GetBucketVersioning":
        return xml(
          `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${this.versioning ? `<Status>${this.versioning}</Status>` : ""}</VersioningConfiguration>`,
        );
      case "ListObjectsV2": {
        const prefix = query.prefix ?? "";
        // The token is "<index>:<start-after>", an index into the filtered list.
        const token = query["continuation-token"];
        const startAfter = token
          ? token.slice(token.indexOf(":") + 1)
          : (query["start-after"] ?? "");
        const keys = [...this.objects.keys()]
          .filter((k) => k.startsWith(prefix) && k > startAfter)
          .sort();
        const start = token ? Number(token.slice(0, token.indexOf(":"))) : 0;
        const size = Math.min(this.pageSize, Number(query["max-keys"] ?? this.pageSize));
        const page = keys.slice(start, start + size);
        const more = start + size < keys.length;
        return xml(
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + size}:${escapeXml(startAfter)}</NextContinuationToken>` : ""}${page
            .map(
              (k) =>
                `<Contents><Key>${escapeXml(k)}</Key><LastModified>${this.objects.get(k)?.modified.toISOString()}</LastModified><ETag>${escapeXml(this.objects.get(k)?.etag ?? "")}</ETag><Size>${this.objects.get(k)?.bytes.length}</Size></Contents>`,
            )
            .join("")}</ListBucketResult>`,
        );
      }
      case "PutObject": {
        if (this.rejectConditionalWrites && headers["if-none-match"] !== undefined) {
          return this.#error(
            501,
            "NotImplemented",
            "A header you provided implies functionality that is not implemented",
          );
        }
        if (headers["if-none-match"] === "*" && this.objects.has(key)) {
          return this.#error(
            412,
            "PreconditionFailed",
            "At least one of the pre-conditions you specified did not hold",
          );
        }
        this.plant(key, data, attributesOf(headers));
        return { status: 200, headers: { etag: this.objects.get(key)?.etag ?? "" } };
      }
      case "CopyObject": {
        const source = decodeURIComponent(headers["x-amz-copy-source"] ?? "")
          .replace(/^\//, "")
          .replace(new RegExp(`^${BUCKET}/`), "");
        const held = this.objects.get(source);
        if (!held) return this.#error(404, "NoSuchKey", "The specified key does not exist.");
        const ifMatch = headers["x-amz-copy-source-if-match"];
        if (ifMatch !== undefined && ifMatch !== held.etag) {
          return this.#error(
            412,
            "PreconditionFailed",
            "At least one of the pre-conditions you specified did not hold",
          );
        }
        const replace = headers["x-amz-metadata-directive"] === "REPLACE";
        if (source === key && !replace) {
          return this.#error(
            400,
            "InvalidRequest",
            "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes.",
          );
        }
        const modified = new Date(Math.floor(Date.now() / 1000) * 1000);
        const { contentType, metadata, storageClass, sse, kmsKeyId } = held;
        this.objects.set(key, {
          bytes: held.bytes,
          etag: held.etag,
          modified,
          ...(replace
            ? attributesOf(headers)
            : { contentType, metadata, storageClass, sse, kmsKeyId }),
        });
        return xml(
          `<CopyObjectResult><ETag>${escapeXml(held.etag)}</ETag><LastModified>${modified.toISOString()}</LastModified></CopyObjectResult>`,
        );
      }
      case "HeadObject":
      case "GetObject": {
        const object = this.objects.get(key);
        if (!object) return this.#error(404, "NoSuchKey", "The specified key does not exist.");
        const range =
          operation === "GetObject" ? /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? "") : null;
        if (range) {
          const total = object.bytes.length;
          if (total === 0) {
            return this.#error(416, "InvalidRange", "The requested range is not satisfiable");
          }
          const first = Number(range[1]);
          const last = Math.min(range[2] === "" ? total - 1 : Number(range[2]), total - 1);
          if (first >= total) {
            return this.#error(416, "InvalidRange", "The requested range is not satisfiable");
          }
          const slice = object.bytes.subarray(first, last + 1);
          return {
            status: 206,
            headers: {
              etag: object.etag,
              "content-range": `bytes ${first}-${last}/${total}`,
              ...attributeHeaders(object),
              "last-modified": object.modified.toUTCString(),
            },
            body: slice,
          };
        }
        return {
          status: 200,
          headers: {
            etag: object.etag,
            "content-length": String(object.bytes.length),
            ...attributeHeaders(object),
            "last-modified": object.modified.toUTCString(),
          },
          body: operation === "GetObject" ? object.bytes : undefined,
        };
      }
      case "DeleteObject":
        if (headers["if-match"] && this.objects.get(key)?.etag !== headers["if-match"]) {
          return this.#error(412, "PreconditionFailed", "ETag changed");
        }
        if (
          headers["x-amz-if-match-last-modified-time"] &&
          this.objects.get(key)?.modified.toUTCString() !==
            headers["x-amz-if-match-last-modified-time"]
        ) {
          return this.#error(412, "PreconditionFailed", "Modification time changed");
        }
        this.objects.delete(key);
        return { status: 204 };
      case "CreateMultipartUpload": {
        const id = `upload-${++this.#nextUpload}`;
        this.uploads.set(id, {
          key,
          parts: new Map(),
          checksums: new Map(),
          attributes: attributesOf(headers),
        });
        return xml(
          `<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${BUCKET}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      case "UploadPart": {
        const upload = this.uploads.get(query.uploadId ?? "");
        if (!upload)
          return this.#error(404, "NoSuchUpload", "The specified upload does not exist.");
        upload.parts.set(Number(query.partNumber), data);
        const declared = headers["x-amz-checksum-sha256"];
        if (declared === undefined) upload.checksums.delete(Number(query.partNumber));
        else upload.checksums.set(Number(query.partNumber), declared);
        return { status: 200, headers: { etag: `"${md5(data)}"` } };
      }
      case "UploadPartCopy": {
        const upload = this.uploads.get(query.uploadId ?? "");
        if (!upload)
          return this.#error(404, "NoSuchUpload", "The specified upload does not exist.");
        const source = decodeURIComponent(headers["x-amz-copy-source"] ?? "")
          .replace(/^\//, "")
          .replace(new RegExp(`^${BUCKET}/`), "");
        const held = this.objects.get(source);
        if (!held) return this.#error(404, "NoSuchKey", "The specified key does not exist.");
        const ifMatch = headers["x-amz-copy-source-if-match"];
        if (ifMatch !== undefined && ifMatch !== held.etag) {
          return this.#error(
            412,
            "PreconditionFailed",
            "At least one of the pre-conditions you specified did not hold",
          );
        }
        const range = /^bytes=(\d+)-(\d+)$/.exec(headers["x-amz-copy-source-range"] ?? "");
        const part = range
          ? held.bytes.subarray(Number(range[1]), Number(range[2]) + 1)
          : held.bytes;
        upload.parts.set(Number(query.partNumber), Buffer.from(part));
        upload.checksums.delete(Number(query.partNumber));
        return xml(
          `<CopyPartResult><ETag>${escapeXml(`"${md5(part)}"`)}</ETag><LastModified>${new Date().toISOString()}</LastModified></CopyPartResult>`,
        );
      }
      case "ListParts": {
        const upload = this.uploads.get(query.uploadId ?? "");
        if (!upload)
          return this.#error(404, "NoSuchUpload", "The specified upload does not exist.");
        const marker = Number(query["part-number-marker"] ?? 0);
        const limit = Number(query["max-parts"] ?? 1000);
        const numbers = [...upload.parts.keys()].sort((a, b) => a - b).filter((n) => n > marker);
        const page = numbers.slice(0, limit);
        const more = numbers.length > page.length;
        return xml(
          `<ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${BUCKET}</Bucket><Key>${escapeXml(upload.key)}</Key><UploadId>${escapeXml(query.uploadId ?? "")}</UploadId><IsTruncated>${more}</IsTruncated>${more ? `<NextPartNumberMarker>${page[page.length - 1]}</NextPartNumberMarker>` : ""}${page
            .map((n) => {
              const bytes = upload.parts.get(n) as Buffer;
              const checksum = upload.checksums.get(n);
              return `<Part><PartNumber>${n}</PartNumber><Size>${bytes.length}</Size><ETag>&quot;${md5(bytes)}&quot;</ETag>${checksum ? `<ChecksumSHA256>${checksum}</ChecksumSHA256>` : ""}</Part>`;
            })
            .join("")}</ListPartsResult>`,
        );
      }
      case "AbortMultipartUpload":
        if (!this.uploads.delete(query.uploadId ?? "")) {
          return this.#error(404, "NoSuchUpload", "The specified upload does not exist.");
        }
        return { status: 204 };
      case "CompleteMultipartUpload": {
        const upload = this.uploads.get(query.uploadId ?? "");
        if (!upload)
          return this.#error(404, "NoSuchUpload", "The specified upload does not exist.");
        if (this.rejectConditionalWrites && headers["if-none-match"] !== undefined) {
          return this.#error(
            501,
            "NotImplemented",
            "A header you provided implies functionality that is not implemented",
          );
        }
        if (
          (headers["if-none-match"] === "*" && this.objects.has(key)) ||
          (headers["if-match"] !== undefined && headers["if-match"] !== this.objects.get(key)?.etag)
        ) {
          return this.#error(
            412,
            "PreconditionFailed",
            "At least one of the pre-conditions you specified did not hold",
          );
        }
        const listed = [...data.toString("utf8").matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map(
          (m) => ({
            number: Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(m[1] ?? "")?.[1]),
            etag: /<ETag>([^<]+)<\/ETag>/.exec(m[1] ?? "")?.[1]?.replaceAll("&quot;", '"'),
          }),
        );
        const chunks: Buffer[] = [];
        for (const part of listed) {
          const stored = upload.parts.get(part.number);
          if (!stored || `"${md5(stored)}"` !== part.etag) {
            return this.#error(
              400,
              "InvalidPart",
              `Part ${part.number} is missing or its ETag differs`,
            );
          }
          chunks.push(stored);
        }
        const bytes = Buffer.concat(chunks);
        this.objects.set(upload.key, {
          bytes,
          modified: new Date(Math.floor(Date.now() / 1000) * 1000),
          etag: `"${md5(bytes)}-${listed.length}"`,
          ...upload.attributes,
        });
        this.uploads.delete(query.uploadId ?? "");
        return xml(
          `<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${BUCKET}</Bucket><Key>${escapeXml(upload.key)}</Key><ETag>${escapeXml(this.objects.get(upload.key)?.etag ?? "")}</ETag></CompleteMultipartUploadResult>`,
        );
      }
      default:
        return this.#error(501, "NotImplemented", `The stub does not implement ${operation}`);
    }
  }

  #error(status: number, code: string, message: string): Reply {
    return { status, code, message };
  }

  #finish(
    record: RecordedRequest,
    reply: Reply,
  ): { response: { statusCode: number; headers: Record<string, string>; body: Readable } } {
    record.status = reply.status;
    const headers: Record<string, string> = { "x-amz-request-id": "STUBREQUEST", ...reply.headers };
    let body: Buffer | undefined;
    if (reply.code !== undefined) {
      if (record.method !== "HEAD") {
        body = Buffer.from(
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(reply.code)}</Code><Message>${escapeXml(reply.message ?? "")}</Message><RequestId>STUBREQUEST</RequestId></Error>`,
        );
        headers["content-type"] = "application/xml";
      }
    } else if (typeof reply.body === "string") body = Buffer.from(reply.body);
    else body = reply.body;
    if (body !== undefined) headers["content-length"] = String(body.length);
    const chunks: Buffer[] = [];
    for (let at = 0; body && at < body.length; at += 65536)
      chunks.push(body.subarray(at, at + 65536));
    return { response: { statusCode: reply.status, headers, body: Readable.from(chunks) } };
  }
}

export const createS3Stub = (
  profile: S3Profile,
  options?: { keys?: Record<string, string> },
): S3Stub => new S3Stub(profile, options);
