import { decode, invalid } from "./blob-store-files-names.ts";

/** What happened to the object: it was written, or it was deleted. */
export type StoreEventAction = "stored" | "removed";
/** The provider that sent the notification. */
export type StoreEventSource = "s3" | "r2" | "gs" | "az";

/** One change to a blob or a named file, in the same shape for every provider. */
export interface StoreEvent {
  /** Equal for every delivery of the same change, to spot repeats. */
  id: string;
  action: StoreEventAction;
  source: StoreEventSource;
  /** When the provider says the change happened. */
  time: Date;
  /** The blob's hash, for a change to a blob. */
  hash?: string;
  /** The file's name, for a change to a named file. */
  name?: string;
  /** The blob's size in bytes, where the provider gives it. */
  size?: number;
}

export interface StoreEventOptions {
  /** The store's URI: `s3://`, `r2://`, `gs://` or `az://account/container`, with an optional prefix. */
  store: string;
}

interface Change {
  source: StoreEventSource;
  bucket: string;
  account?: string;
  key: string;
  action: StoreEventAction;
  id: string;
  time: Date;
  size?: number;
}

interface Target {
  scheme: string;
  bucket: string;
  account?: string;
  prefix: string;
}

type Obj = Record<string, unknown>;

const HASH_KEY = /^sha256\/([0-9a-f]{64})$/;
const NAME_KEY = /^metadata\/names\/(.+)\/@\/([0-9a-z]{9}-[0-9a-z]{16})$/;
const MAX_DEPTH = 8;

const malformed = (message: string) => invalid(message, "malformed_notification");
const unknown = () =>
  invalid("The notification is not one this store reads", "unknown_notification");

const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function field(o: Obj, key: string, where: string): string {
  const value = o[key];
  if (typeof value !== "string" || value === "") throw malformed(`${where} needs a string ${key}`);
  return value;
}

function child(o: Obj, key: string, where: string): Obj {
  const value = o[key];
  if (!isObj(value)) throw malformed(`${where} needs an object ${key}`);
  return value;
}

function sizeOf(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw malformed(`${where} has a size that is not a byte count`);
  return value;
}

function timeOf(value: unknown, where: string): Date {
  if (typeof value !== "string") throw malformed(`${where} needs a time`);
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) throw malformed(`${where} has a time that cannot be read`);
  return time;
}

function json(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw malformed(`${where} is not JSON`);
  }
}

function parseStore(uri: unknown): Target {
  const match = typeof uri === "string" ? /^([a-z0-9]+):\/\/([^/?#]*)([^?#]*)/.exec(uri) : null;
  if (!match) throw invalid("The store URI cannot be read", "bad_store");
  const scheme = match[1] as string;
  if (!["s3", "r2", "gs", "az"].includes(scheme))
    throw invalid(`Events are not read for a ${scheme} store`, "bad_store");
  let segments: string[];
  try {
    segments = (match[3] as string)
      .split("/")
      .filter((part) => part !== "")
      .map(decodeURIComponent);
  } catch {
    throw invalid("The store URI cannot be read", "bad_store");
  }
  const host = match[2] as string;
  if (host === "") throw invalid("The store URI names no bucket", "bad_store");
  if (scheme === "az") {
    const [container, ...rest] = segments;
    if (!container) throw invalid("An az store URI names an account and a container", "bad_store");
    return { scheme, bucket: container, account: host.toLowerCase(), prefix: rest.join("/") };
  }
  return { scheme, bucket: host, prefix: segments.join("/") };
}

function s3Record(record: Obj): Change[] {
  const where = "An S3 record";
  const name = field(record, "eventName", where).replace(/^s3:/, "");
  const s3 = child(record, "s3", where);
  const bucket = field(child(s3, "bucket", where), "name", where);
  const object = child(s3, "object", where);
  let key: string;
  try {
    key = decodeURIComponent(field(object, "key", where).replace(/\+/g, " "));
  } catch {
    throw malformed("An S3 record has a key that cannot be decoded");
  }
  const sequencer = field(object, "sequencer", where);
  const time = timeOf(record.eventTime, where);
  const size = sizeOf(object.size, where);
  const action = name.startsWith("ObjectCreated:")
    ? "stored"
    : name.startsWith("ObjectRemoved:") || name.startsWith("LifecycleExpiration:")
      ? "removed"
      : undefined;
  if (!action) return [];
  return [
    {
      source: "s3",
      bucket,
      key,
      action,
      id: `s3:${bucket}/${key}#${sequencer}`,
      time,
      ...(size === undefined ? {} : { size }),
    },
  ];
}

function eventBridge(o: Obj): Change[] {
  const where = "An EventBridge event";
  const type = o["detail-type"];
  const action =
    type === "Object Created" ? "stored" : type === "Object Deleted" ? "removed" : undefined;
  if (!action) return [];
  const detail = child(o, "detail", where);
  const bucket = field(child(detail, "bucket", where), "name", where);
  const object = child(detail, "object", where);
  const key = field(object, "key", where);
  const time = timeOf(o.time, where);
  const size = sizeOf(object.size, where);
  const sequencer = object.sequencer;
  if (sequencer !== undefined && typeof sequencer !== "string")
    throw malformed(`${where} has a sequencer that is not a string`);
  const id = sequencer ? `s3:${bucket}/${key}#${sequencer}` : `s3:${field(o, "id", where)}`;
  return [{ source: "s3", bucket, key, action, id, time, ...(size === undefined ? {} : { size }) }];
}

const R2_ACTIONS: Record<string, StoreEventAction> = {
  PutObject: "stored",
  CopyObject: "stored",
  CompleteMultipartUpload: "stored",
  DeleteObject: "removed",
  LifecycleDeletion: "removed",
};

function r2(o: Obj): Change[] {
  const where = "An R2 notification";
  const name = field(o, "action", where);
  const bucket = field(o, "bucket", where);
  const object = child(o, "object", where);
  const key = field(object, "key", where);
  const eventTime = field(o, "eventTime", where);
  const time = timeOf(eventTime, where);
  const size = sizeOf(object.size, where);
  const action = R2_ACTIONS[name];
  if (!action) return [];
  return [
    {
      source: "r2",
      bucket,
      key,
      action,
      id: `r2:${bucket}/${key}#${name}#${eventTime}`,
      time,
      ...(size === undefined ? {} : { size }),
    },
  ];
}

function gcs(message: Obj): Change[] {
  const where = "A Pub/Sub notification";
  const attributes = child(message, "attributes", where);
  const eventType = field(attributes, "eventType", where);
  const bucket = field(attributes, "bucketId", where);
  const key = field(attributes, "objectId", where);
  const generation = field(attributes, "objectGeneration", where);
  const time = timeOf(attributes.eventTime, where);
  let size: number | undefined;
  const data = message.data;
  let text: string | undefined;
  if (typeof data === "string" && data !== "") {
    try {
      const raw = atob(data);
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      );
    } catch {
      throw malformed(`${where} has data that is not base64 text`);
    }
  } else if (data instanceof Uint8Array && data.length > 0) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw malformed(`${where} has data that is not text`);
    }
  } else if (data !== undefined && typeof data !== "string" && !(data instanceof Uint8Array)) {
    throw malformed(`${where} has data of the wrong type`);
  }
  if (text !== undefined) {
    const resource = json(text, `${where}'s data`);
    if (!isObj(resource)) throw malformed(`${where}'s data is not an object`);
    if (resource.size !== undefined) {
      const bytes = Number(resource.size);
      if (typeof resource.size === "boolean" || !Number.isSafeInteger(bytes) || bytes < 0)
        throw malformed(`${where} has a size that is not a byte count`);
      size = bytes;
    }
  }
  const action =
    eventType === "OBJECT_FINALIZE"
      ? "stored"
      : eventType === "OBJECT_DELETE" || eventType === "OBJECT_ARCHIVE"
        ? attributes.overwrittenByGeneration === undefined
          ? "removed"
          : undefined
        : undefined;
  if (!action) return [];
  return [
    {
      source: "gs",
      bucket,
      key,
      action,
      id: `gs:${bucket}/${key}#${generation}#${eventType}`,
      time,
      ...(action === "stored" && size !== undefined ? { size } : {}),
    },
  ];
}

const AZ_SUBJECT = /^\/blobServices\/default\/containers\/([^/]+)\/blobs\/(.+)$/;

function azure(o: Obj, type: string, timeValue: unknown, origin: unknown): Change[] {
  const where = "An Event Grid event";
  if (type === "Microsoft.EventGrid.SubscriptionValidationEvent") return [];
  if (!type.startsWith("Microsoft.Storage.")) throw unknown();
  const action =
    type === "Microsoft.Storage.BlobCreated"
      ? "stored"
      : type === "Microsoft.Storage.BlobDeleted"
        ? "removed"
        : undefined;
  if (!action) return [];
  const id = field(o, "id", where);
  const subject = AZ_SUBJECT.exec(field(o, "subject", where));
  if (!subject) throw malformed(`${where} has a subject that names no blob`);
  const time = timeOf(timeValue, where);
  const data = isObj(o.data) ? o.data : {};
  const size = action === "stored" ? sizeOf(data.contentLength, where) : undefined;
  let account = /\/storageAccounts\/([^/]+)/i.exec(typeof origin === "string" ? origin : "")?.[1];
  if (!account && typeof data.url === "string")
    account = /^https?:\/\/([^./]+)\.blob\./i.exec(data.url)?.[1];
  return [
    {
      source: "az",
      bucket: subject[1] as string,
      ...(account ? { account: account.toLowerCase() } : {}),
      key: subject[2] as string,
      action,
      id: `az:${id}`,
      time,
      ...(size === undefined ? {} : { size }),
    },
  ];
}

function gather(value: unknown, depth: number): Change[] {
  if (depth > MAX_DEPTH) throw unknown();
  if (Array.isArray(value)) return value.flatMap((item) => gather(item, depth + 1));
  if (!isObj(value)) throw unknown();
  const next = depth + 1;
  const o = value;

  if ("Records" in o) {
    if (!Array.isArray(o.Records)) throw malformed("Records is not a list");
    return o.Records.flatMap((record): Change[] => {
      if (!isObj(record)) throw malformed("A record is not an object");
      const origin = record.eventSource ?? record.EventSource;
      if (origin === "aws:s3") return s3Record(record);
      if (origin === "aws:sqs")
        return gather(json(field(record, "body", "An SQS record"), "An SQS body"), next);
      if (origin === "aws:sns") {
        const message = field(child(record, "Sns", "An SNS record"), "Message", "An SNS record");
        return gather(json(message, "An SNS message"), next);
      }
      throw unknown();
    });
  }
  if (o.Service === "Amazon S3" && o.Event === "s3:TestEvent") return [];
  if (o.Type === "SubscriptionConfirmation" || o.Type === "UnsubscribeConfirmation") return [];
  if (o.Type === "Notification" && "Message" in o)
    return gather(json(field(o, "Message", "An SNS notification"), "An SNS message"), next);
  if ("detail-type" in o) return pushed(o) as Change[];
  if (Array.isArray(o.messages)) return o.messages.flatMap((item) => gather(item, next));
  if (typeof o.action === "string" && "bucket" in o && "object" in o) return r2(o);
  for (const key of ["Body", "body"]) {
    const body = o[key];
    if (typeof body === "string") return gather(json(body, "A message body"), next);
    if (isObj(body) || Array.isArray(body)) return gather(body, next);
  }
  if (isObj(o.message) && isObj(o.message.attributes)) return gcs(o.message);
  if (isObj(o.attributes) && ("eventType" in o.attributes || "bucketId" in o.attributes))
    return gcs(o);
  const changes = pushed(o);
  if (changes) return changes;
  throw unknown();
}

/** Reads an event that a provider delivers unsigned (EventBridge or Event Grid), else undefined. */
function pushed(o: Obj): Change[] | undefined {
  if ("detail-type" in o) {
    if (o.source !== "aws.s3") throw unknown();
    return eventBridge(o);
  }
  if (typeof o.eventType === "string" && o.eventType.startsWith("Microsoft."))
    return azure(o, o.eventType, o.eventTime, o.topic);
  if (
    typeof o.specversion === "string" &&
    typeof o.type === "string" &&
    o.type.startsWith("Microsoft.")
  )
    return azure(o, o.type, o.time, o.source);
  return undefined;
}

function classify(change: Change, target: Target): StoreEvent | undefined {
  const sources: Record<string, StoreEventSource[]> = {
    s3: ["s3", "r2"],
    r2: ["s3", "r2"],
    gs: ["gs"],
    az: ["az"],
  };
  if (!sources[target.scheme]?.includes(change.source)) return undefined;
  if (change.bucket !== target.bucket) return undefined;
  if (target.account && change.account && change.account !== target.account) return undefined;
  let rest = change.key;
  if (target.prefix) {
    if (!rest.startsWith(`${target.prefix}/`)) return undefined;
    rest = rest.slice(target.prefix.length + 1);
  }
  const base = { id: change.id, action: change.action, source: change.source, time: change.time };
  const hash = HASH_KEY.exec(rest)?.[1];
  if (hash) return { ...base, hash, ...(change.size === undefined ? {} : { size: change.size }) };
  const named = NAME_KEY.exec(rest);
  if (named) {
    const name = decode(named[1] as string);
    if (name !== undefined) return { ...base, name };
  }
  return undefined;
}

/**
 * Turn a storage notification into the changes it reports to this store's blobs and named files:
 * S3 (SQS, SNS, EventBridge, Lambda), R2 (Queues), Google Cloud (Pub/Sub) and Azure (Event Grid).
 * Objects that are not the store's are left out; a notification that is not one of these throws a
 * `StoreError` of kind `invalid_input`, with `details.reason` `unknown_notification` or
 * `malformed_notification`.
 */
export function readStoreEvents(notification: unknown, options: StoreEventOptions): StoreEvent[] {
  return toEvents(gather(notification, 0), options);
}

/**
 * Like `readStoreEvents`, but reads only events that providers deliver unsigned: EventBridge
 * events and Event Grid events, alone or in a list, each by its own reader. Anything else,
 * including a signed provider's notification however it is wrapped, is `unknown_notification`.
 * Used by `receiveStoreEvents` for deliveries that carry no signature.
 */
export function readUnsignedStoreEvents(
  notification: unknown,
  options: StoreEventOptions,
): StoreEvent[] {
  const changes = (Array.isArray(notification) ? notification : [notification]).flatMap((item) => {
    const read = isObj(item) ? pushed(item) : undefined;
    if (!read) throw unknown();
    return read;
  });
  return toEvents(changes, options);
}

function toEvents(changes: Change[], options: StoreEventOptions): StoreEvent[] {
  const target = parseStore(options?.store);
  const events: StoreEvent[] = [];
  for (const change of changes) {
    const event = classify(change, target);
    if (event) events.push(event);
  }
  return events;
}
