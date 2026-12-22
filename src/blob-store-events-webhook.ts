import { StoreError } from "./blob-store-core.ts";
import { readStoreEvents, type StoreEvent, type StoreEventOptions } from "./blob-store-events.ts";

export interface StoreWebhookOptions extends StoreEventOptions {
  /** Only accept SNS messages from these topics. */
  sns?: { topicArns?: string[] };
  /** Accept Pub/Sub pushes whose token Google signed for this audience (and, if given, this service account email). Without it a push is refused. */
  pubsub?: { audience: string; email?: string };
  /** Fetches signing certificates and keys; default globalThis.fetch. */
  fetch?: typeof fetch;
}

export interface StoreWebhookResult {
  events: StoreEvent[];
  /** Answer the request with this JSON body (Event Grid's validation handshake). */
  reply?: { validationResponse: string };
  /** Answer with these headers (Event Grid's CloudEvents OPTIONS handshake). */
  replyHeaders?: Record<string, string>;
  /** An SNS subscription confirmation, verified: GET this URL to confirm it. */
  subscribeUrl?: string;
}

const MAX_BODY = 4 * 1024 * 1024;
const CACHE_ENTRIES = 32;
const CACHE_MS = 60 * 60 * 1000;
const SKEW_S = 300;
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;

type Jwk = { kty: string; kid?: string; [member: string]: unknown };
const cache = new Map<string, { text: string; expires: number }>();

const refuse = (message: string) =>
  new StoreError("unauthenticated", message, { details: { reason: "bad_signature" } });
const malformed = (message: string) =>
  new StoreError("invalid_input", message, { details: { reason: "malformed_notification" } });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function readBody(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {});
      throw malformed("The notification is larger than 4 MiB");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function fetchText(url: string, doFetch: typeof fetch, fresh: boolean): Promise<string> {
  const hit = cache.get(url);
  if (hit && !fresh && hit.expires > Date.now()) return hit.text;
  let text: string;
  try {
    const response = await doFetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    text = await response.text();
  } catch (error) {
    throw new StoreError("unavailable", `Could not fetch the signing key from ${url}`, {
      cause: error,
    });
  }
  cache.delete(url);
  cache.set(url, { text, expires: Date.now() + CACHE_MS });
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
  return text;
}

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};
const fromBase64Url = (text: string) =>
  fromBase64(
    text
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(text.length / 4) * 4, "="),
  );

function decodeBase64(text: string, what: string, decoder = fromBase64) {
  try {
    return decoder(text);
  } catch {
    throw refuse(`The ${what} is not valid base64`);
  }
}

/** Reads one DER element at `at`: where its content starts and ends. */
function der(bytes: Uint8Array, at: number) {
  if (at + 2 > bytes.length) throw new Error("short DER");
  let length = bytes[at + 1] as number;
  let start = at + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || start + count > bytes.length) throw new Error("bad DER length");
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + (bytes[start + i] as number);
    start += count;
  }
  if (start + length > bytes.length) throw new Error("short DER");
  return { tag: bytes[at] as number, at, start, end: start + length };
}

function publicKeyInfo(certificate: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const cert = der(certificate, 0);
  const tbs = der(certificate, cert.start);
  let at = tbs.start;
  if (der(certificate, at).tag === 0xa0) at = der(certificate, at).end;
  // serial, signature algorithm, issuer, validity, subject
  for (let i = 0; i < 5; i++) at = der(certificate, at).end;
  const spki = der(certificate, at);
  return certificate.slice(spki.at, spki.end);
}

async function importCertificateKey(pem: string, hash: string): Promise<CryptoKey> {
  const body = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/)?.[1];
  if (!body) throw refuse("The signing certificate is not a PEM certificate");
  try {
    const spki = publicKeyInfo(fromBase64(body.replace(/\s+/g, "")));
    return await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash }, false, [
      "verify",
    ]);
  } catch {
    throw refuse("The signing certificate has no usable RSA public key");
  }
}

function snsUrl(value: unknown, what: string, pem: boolean): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw refuse(`The ${what} is not a URL`);
  }
  if (
    url.protocol !== "https:" ||
    !SNS_HOST.test(url.hostname) ||
    (pem && !url.pathname.endsWith(".pem"))
  ) {
    throw refuse(`The ${what} is not an Amazon SNS address`);
  }
  return url.href;
}

const SNS_SIGNED = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
  UnsubscribeConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
} as const;

async function receiveSns(
  body: Record<string, unknown>,
  options: StoreWebhookOptions,
  doFetch: typeof fetch,
): Promise<StoreWebhookResult> {
  const type = body.Type as keyof typeof SNS_SIGNED;
  const hash =
    body.SignatureVersion === "1" ? "SHA-1" : body.SignatureVersion === "2" ? "SHA-256" : "";
  if (!hash) throw refuse("The SNS message has an unknown signature version");
  if (typeof body.Signature !== "string") throw refuse("The SNS message has no signature");
  const certUrl = snsUrl(body.SigningCertURL, "signing certificate address", true);
  const topics = options.sns?.topicArns;
  if (topics && !topics.includes(body.TopicArn as string))
    throw refuse("The SNS topic is not accepted");
  if (type !== "Notification") snsUrl(body.SubscribeURL, "subscribe address", false);

  let signed = "";
  for (const key of SNS_SIGNED[type]) {
    const value = body[key];
    if (value === undefined && key === "Subject") continue;
    if (typeof value !== "string") throw refuse(`The SNS message has no ${key}`);
    signed += `${key}\n${value}\n`;
  }
  const signature = decodeBase64(body.Signature, "signature");
  const key = await importCertificateKey(await fetchText(certUrl, doFetch, false), hash);
  const valid = await crypto.subtle
    .verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(signed))
    .catch(() => false);
  if (!valid) throw refuse("The SNS signature does not match the message");

  if (type === "Notification") return { events: readStoreEvents(body, options) };
  if (type === "SubscriptionConfirmation") {
    return { events: [], subscribeUrl: snsUrl(body.SubscribeURL, "subscribe address", false) };
  }
  return { events: [] };
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(decodeBase64Url(text));
    if (isObject(value)) return value;
  } catch {}
  throw refuse("The token is not a JSON Web Token");
}
const decodeBase64Url = (text: string) =>
  new TextDecoder().decode(decodeBase64(text, "token", fromBase64Url));

async function receivePubsub(
  body: Record<string, unknown>,
  request: Request,
  options: StoreWebhookOptions,
  doFetch: typeof fetch,
): Promise<StoreWebhookResult> {
  const expected = options.pubsub;
  if (!expected) throw refuse("Pub/Sub pushes are not accepted: no audience is configured");
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const parts = token?.split(".");
  if (!token || parts?.length !== 3) throw refuse("The push carries no bearer token");
  const [head, payload, sig] = parts as [string, string, string];
  const header = parseJson(head);
  const claims = parseJson(payload);
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    throw refuse("The token is not an RS256 token with a key id");
  }

  let jwks = await fetchText(JWKS_URL, doFetch, false);
  let jwk = findKey(jwks, header.kid);
  if (!jwk) {
    jwks = await fetchText(JWKS_URL, doFetch, true);
    jwk = findKey(jwks, header.kid);
  }
  if (!jwk) throw refuse("The token's key is not one of Google's keys");

  const valid = await crypto.subtle
    .importKey("jwk", jwk as never, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
      "verify",
    ])
    .then((key) =>
      crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        decodeBase64(sig, "token signature", fromBase64Url),
        new TextEncoder().encode(`${head}.${payload}`),
      ),
    )
    .catch(() => false);
  if (!valid) throw refuse("The token's signature does not match");

  const now = Date.now() / 1000;
  if (claims.iss !== "accounts.google.com" && claims.iss !== "https://accounts.google.com") {
    throw refuse("The token was not issued by Google");
  }
  if (claims.aud !== expected.audience) throw refuse("The token is for another audience");
  if (typeof claims.exp !== "number" || claims.exp + SKEW_S < now)
    throw refuse("The token has expired");
  if (typeof claims.iat !== "number" || claims.iat - SKEW_S > now)
    throw refuse("The token is not valid yet");
  if (
    expected.email !== undefined &&
    (claims.email !== expected.email || claims.email_verified !== true)
  ) {
    throw refuse("The token is for another service account");
  }
  return { events: readStoreEvents(body, options) };
}

function findKey(jwks: string, kid: string): Jwk | undefined {
  try {
    const keys = (JSON.parse(jwks) as { keys?: Jwk[] }).keys;
    return keys?.find((key) => key.kid === kid);
  } catch {
    return undefined;
  }
}

const VALIDATION = "Microsoft.EventGrid.SubscriptionValidationEvent";

function validationCode(body: unknown): string | undefined {
  for (const event of Array.isArray(body) ? body : [body]) {
    if (!isObject(event) || (event.eventType ?? event.type) !== VALIDATION) continue;
    const code = isObject(event.data) ? event.data.validationCode : undefined;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/**
 * Check a webhook delivery from a storage notification service and turn it into events.
 * SNS and Pub/Sub deliveries are verified against the provider's signature, found by the
 * body's shape; one that fails the check throws a `StoreError` of kind `unauthenticated`
 * with `details.reason` `bad_signature`, and a signing key that cannot be fetched throws
 * `unavailable`. Event Grid does not sign deliveries; its validation handshake is answered.
 */
export async function receiveStoreEvents(
  request: Request,
  options: StoreWebhookOptions,
): Promise<StoreWebhookResult> {
  const origin = request.headers.get("WebHook-Request-Origin");
  if (request.method === "OPTIONS" && origin) {
    return { events: [], replyHeaders: { "WebHook-Allowed-Origin": origin } };
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(request));
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw malformed("The notification is not JSON");
  }
  const doFetch = options.fetch ?? globalThis.fetch;
  // Anything shaped like a signed provider's delivery must pass its check, even with fields missing.
  if (isObject(body) && typeof body.Type === "string") {
    if (!(body.Type in SNS_SIGNED) || typeof body.TopicArn !== "string")
      throw refuse("The SNS message is not one SNS signs");
    return receiveSns(body, options, doFetch);
  }
  if (isObject(body) && "message" in body) {
    if (!isObject(body.message)) throw malformed("The Pub/Sub push has no message");
    return receivePubsub(body, request, options, doFetch);
  }
  const code = validationCode(body);
  if (code !== undefined) return { events: [], reply: { validationResponse: code } };
  // The rest is only what providers deliver unsigned: Event Grid events and EventBridge events.
  for (const event of Array.isArray(body) ? body : [body]) {
    if (!isUnsigned(event))
      throw new StoreError("invalid_input", "The notification is not one a webhook receives", {
        details: { reason: "unknown_notification" },
      });
  }
  return { events: readStoreEvents(body, options) };
}

function isUnsigned(event: unknown): boolean {
  if (!isObject(event)) return false;
  if ("detail-type" in event) return true;
  const type = event.eventType ?? (typeof event.specversion === "string" ? event.type : undefined);
  return typeof type === "string" && type.startsWith("Microsoft.");
}
