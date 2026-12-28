import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CRC32C } from "@google-cloud/storage";
import { openBlobStore } from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { recordsOf } from "../src/blob-store-core.ts";
import { readStoreEvents } from "../src/blob-store-events.ts";
import { receiveStoreEvents } from "../src/blob-store-events-webhook.ts";
import { createGsAdapter } from "../src/blob-store-gs.ts";
import { createR2Adapter } from "../src/blob-store-r2.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { azStub } from "./helpers/az-stub.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";
import { googleAccount, googleSource } from "./helpers/store-fixture.ts";

const eventTime = "2026-01-01T00:00:00Z";
const hash = "ab".repeat(32);
const record = "names/report/@/000000000-0123456789abcdef";
const stores = {
  s3: "s3://bucket",
  r2: "r2://bucket",
  gs: "gs://bucket",
  az: "az://account/container",
};
type Scheme = keyof typeof stores;

function notification(scheme: Scheme, key: string) {
  switch (scheme) {
    case "s3":
      return {
        Records: [
          {
            eventSource: "aws:s3",
            eventName: "ObjectCreated:Put",
            eventTime,
            s3: {
              bucket: { name: "bucket" },
              object: { key: encodeURIComponent(key), sequencer: "1" },
            },
          },
        ],
      };
    case "r2":
      return { action: "PutObject", bucket: "bucket", object: { key }, eventTime };
    case "gs":
      return {
        attributes: {
          eventType: "OBJECT_FINALIZE",
          bucketId: "bucket",
          objectId: key,
          objectGeneration: "1",
          eventTime,
        },
      };
    case "az":
      return {
        eventType: "Microsoft.Storage.BlobCreated",
        eventTime,
        id: "1",
        topic: "/storageAccounts/account",
        subject: `/blobServices/default/containers/container/blobs/${key}`,
      };
  }
}

// Capture the name sent by each opened store at the SDK transport or binding boundary.
async function writeKeys(t: TestContext, scheme: Scheme, uri: string) {
  let key: string | undefined;
  const stub = createS3Stub("aws");
  const azure = scheme === "az" ? await azStub(t) : undefined;
  const adapters = {
    s3: createS3Adapter({ requestHandler: stub }),
    r2: createR2Adapter({
      async put(name) {
        key = name;
        return { key: name, version: "1", size: 1, etag: "etag", uploaded: new Date(eventTime) };
      },
      async head() {
        return null;
      },
      async get() {
        return null;
      },
      async delete() {},
      async list() {
        return { objects: [], truncated: false };
      },
    }),
    az: createAzAdapter({
      sendRequest(request) {
        key = decodeURIComponent(new URL(request.url).pathname).slice("/container/".length);
        assert.ok(azure);
        return azure.transport.sendRequest(request);
      },
    }),
    gs: createGsAdapter("http://127.0.0.1:1"),
  };
  const store = await openBlobStore(uri, {
    adapters: [adapters[scheme]],
    credentialSources:
      scheme === "gs"
        ? [googleSource(googleAccount())]
        : [
            {
              name: "test",
              resolve: async () =>
                scheme === "az"
                  ? { kind: "accountKey", accountKey: Buffer.alloc(32, 42).toString("base64") }
                  : { kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" },
            },
          ],
    async fetch(input, init) {
      const url = new URL(String(input));
      if (init?.method === "PUT") {
        const crc = new CRC32C();
        const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
        crc.update(bytes);
        return Response.json({ size: String(bytes.length), crc32c: crc.toString() });
      }
      key = url.searchParams.get("name") ?? undefined;
      if (init?.body instanceof ReadableStream) await new Response(init.body).arrayBuffer();
      if (url.searchParams.get("uploadType") === "resumable")
        return new Response(null, { headers: { location: new URL("/session", url).href } });
      return Response.json({ name: key, bucket: "bucket", generation: "1" });
    },
  });
  const records = recordsOf(store);
  assert.ok(records);
  const bytes = new Uint8Array([1]);
  const digest = await store.put(bytes);
  const blobKey = scheme === "s3" ? [...stub.objects.keys()][0] : key;
  assert.ok(blobKey);
  await records.put(record, bytes);
  const recordKey = scheme === "s3" ? [...stub.objects.keys()][1] : key;
  assert.ok(recordKey);
  return { blobKey, recordKey, digest };
}

for (const scheme of Object.keys(stores) as Scheme[]) {
  const base = stores[scheme];
  test(`${scheme} reports writes under the opened store address`, async (t) => {
    const store = base + "//discard/../media//./a%20b%2Bc%2Ftail///";
    const root = (scheme === "az" ? "/" : "") + "media//a b+c/tail/";
    const { blobKey, recordKey: key, digest } = await writeKeys(t, scheme, store);
    assert.equal(blobKey, root + "sha256/" + digest);
    assert.equal(key, root + "metadata/" + record);
    const events = readStoreEvents(notification(scheme, key), { store });
    assert.deepEqual(
      events.map((e) => e.name),
      ["report"],
    );
    const blobs = readStoreEvents(notification(scheme, blobKey), { store });
    assert.deepEqual(
      blobs.map((e) => e.hash),
      [digest],
    );
  });

  test(`${scheme} keeps distinct prefixes separate`, () => {
    for (const [address, other] of [
      ["media//acme", "media/acme"],
      ["media/./acme", "media/./acme"],
      ["media/acme", "media//acme"],
    ] as const) {
      const store = base + "/" + address;
      for (const suffix of ["sha256/" + hash, "metadata/" + record]) {
        assert.deepEqual(
          readStoreEvents(notification(scheme, other + "/" + suffix), { store }),
          [],
          store,
        );
      }
    }
  });
}

test("Azure account matching ignores case in the reader and webhook", async () => {
  const store = "az://Account/container";
  const event = notification("az", "sha256/" + hash);
  const batch = [event, { ...event, topic: "/storageAccounts/other", id: "2" }];
  const request = new Request("https://example.invalid/events", {
    method: "POST",
    body: JSON.stringify(batch),
  });
  const result = await receiveStoreEvents(request, { store });
  for (const events of [readStoreEvents(batch, { store }), result.events]) {
    assert.deepEqual(
      events.map((e) => e.hash),
      [hash],
    );
  }
});

test("Event Grid webhook reports writes after an empty Azure prefix part", async () => {
  const store = stores.az + "//a%E2%80%A8b";
  const key = "a\u2028b/sha256/" + hash;
  const request = new Request("https://example.invalid/events", {
    method: "POST",
    body: JSON.stringify([notification("az", key), notification("az", "/" + key)]),
  });
  const result = await receiveStoreEvents(request, { store });
  assert.deepEqual(
    result.events.map((e) => e.hash),
    [hash],
  );
});

test("address roots preserve encoded slashes and decode only once", async () => {
  const { storeAddress } = await import("../src/blob-store-address.ts");
  for (const [scheme, base] of Object.entries(stores)) {
    const address = storeAddress(new URL(base + "/%2Fone//%252F%2F/"));
    assert.equal(address.bucket, scheme === "az" ? "container" : "bucket");
    assert.equal(address.blobRoot, "/one//%2F//sha256/");
    assert.equal(address.metadataRoot, "/one//%2F//metadata/");
  }
});
