import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreError } from "../src/blob-store-core.ts";
import { readStoreEvents, readUnsignedStoreEvents } from "../src/blob-store-events.ts";
import { receiveStoreEvents, type StoreWebhookOptions } from "../src/blob-store-events-webhook.ts";

const HASH = "ab".repeat(32);
const BLOB = `p/sha256/${HASH}`;
const STORE = "s3://amzn-s3-demo-bucket/p";
const TOPIC = "arn:aws:sns:us-west-2:123456789012:MyTopic";

// https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-content-structure.html ("Event message structure")
const s3Message = {
  Records: [
    {
      eventVersion: "2.1",
      eventSource: "aws:s3",
      awsRegion: "us-west-2",
      eventTime: "1970-01-01T00:00:00.000Z",
      eventName: "ObjectCreated:Put",
      userIdentity: { principalId: "AIDAJDPLRKLG7UEXAMPLE" },
      requestParameters: { sourceIPAddress: "127.0.0.1" },
      responseElements: {
        "x-amz-request-id": "C3D13FE58DE4C810",
        "x-amz-id-2": "FMyUVURIY8/IgAtTv8xRjskZQpcIZ9KG4V5Wp6S7S/JRWeUWerMUE5JgHvANOjpD",
      },
      s3: {
        s3SchemaVersion: "1.0",
        configurationId: "testConfigRule",
        bucket: {
          name: "amzn-s3-demo-bucket",
          ownerIdentity: { principalId: "A3NL1KOZZKExample" },
          arn: "arn:aws:s3:::amzn-s3-demo-bucket",
        },
        object: {
          key: BLOB,
          size: 1024,
          eTag: "d41d8cd98f00b204e9800998ecf8427e",
          versionId: "096fKKXTRTtl3on89fVO.nfljtsv6qko",
          sequencer: "0055AED6DCD90281E5",
        },
      },
    },
  ],
};
const s3Events = [
  {
    id: `s3:amzn-s3-demo-bucket/${BLOB}#0055AED6DCD90281E5`,
    action: "stored",
    source: "s3",
    time: new Date(0),
    hash: HASH,
    size: 1024,
  },
];

// https://docs.aws.amazon.com/sns/latest/dg/sns-message-and-json-formats.html ("Notification" and "SubscriptionConfirmation" JSON)
const snsNotification = (version: "1" | "2", certUrl: string) => ({
  Type: "Notification",
  MessageId: "22b80b92-fdea-4c2c-8f9d-bdfb0c7bf324",
  TopicArn: TOPIC,
  Subject: "My First Message",
  Message: JSON.stringify(s3Message),
  Timestamp: "2012-05-02T00:54:06.655Z",
  SignatureVersion: version,
  Signature: "",
  SigningCertURL: certUrl,
  UnsubscribeURL: `https://sns.us-west-2.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=${TOPIC}:c9135db0`,
});
const snsConfirmation = (certUrl: string, subscribeUrl: string) => ({
  Type: "SubscriptionConfirmation",
  MessageId: "165545c9-2a5c-472c-8df2-7ff2be2b3b1b",
  Token: "2336412f37fb687f5d51e6e2425c464cb",
  TopicArn: TOPIC,
  Message: `You have chosen to subscribe to the topic ${TOPIC}.\nTo confirm the subscription, visit the SubscribeURL included in this message.`,
  SubscribeURL: subscribeUrl,
  Timestamp: "2012-04-26T20:45:04.751Z",
  SignatureVersion: "1",
  Signature: "",
  SigningCertURL: certUrl,
});

// https://cloud.google.com/storage/docs/pubsub-notifications (attributes and JSON_API_V1 object resource) in a Pub/Sub push body
const gcsPush = {
  message: {
    attributes: {
      notificationConfig: "projects/_/buckets/my-bucket/notificationConfigs/1",
      eventType: "OBJECT_FINALIZE",
      eventTime: "2017-01-14T01:02:03.000Z",
      bucketId: "my-bucket",
      objectId: BLOB,
      objectGeneration: "1360887697105000",
      payloadFormat: "JSON_API_V1",
    },
    data: Buffer.from(
      JSON.stringify({
        kind: "storage#object",
        id: `my-bucket/${BLOB}/1360887697105000`,
        name: BLOB,
        bucket: "my-bucket",
        generation: "1360887697105000",
        metageneration: "1",
        contentType: "text/plain",
        timeCreated: "2017-01-14T01:02:03.000Z",
        updated: "2017-01-14T01:02:03.000Z",
        storageClass: "STANDARD",
        size: "1024",
        md5Hash: "rL0Y20zC+Fzt72VPzMSk2A==",
        crc32c: "yZRlqg==",
        etag: "CPjo7ZqU1MUCEAE=",
      }),
    ).toString("base64"),
    messageId: "136969346945",
    message_id: "136969346945",
    publishTime: "2017-01-14T01:02:04.000Z",
  },
  subscription: "projects/myproject/subscriptions/mysubscription",
};

// https://learn.microsoft.com/azure/event-grid/end-point-validation-event-grid-events (validation event) and
// https://learn.microsoft.com/azure/event-grid/event-schema-blob-storage ("Example events")
const egValidation = {
  id: "2d1781af-3a4c-4d7c-bd0c-e34b19da4e66",
  topic: "/subscriptions/xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  subject: "",
  data: {
    validationCode: "512d38b6-c7b8-40c8-89fe-f46f9e9622b6",
    validationUrl: "https://rp-eastus2.eventgrid.azure.net:553/eventsubscriptions/estest/validate",
  },
  eventType: "Microsoft.EventGrid.SubscriptionValidationEvent",
  eventTime: "2018-01-25T22:12:19.4556811Z",
  metadataVersion: "1",
  dataVersion: "1",
};
const egCreated = {
  topic:
    "/subscriptions/{subscription-id}/resourceGroups/Storage/providers/Microsoft.Storage/storageAccounts/myaccount",
  subject: `/blobServices/default/containers/test-container/blobs/${BLOB}`,
  eventType: "Microsoft.Storage.BlobCreated",
  id: "831e1650-001e-001b-66ab-eeb76e069631",
  data: {
    api: "PutBlockList",
    contentType: "application/octet-stream",
    contentLength: 524288,
    blobType: "BlockBlob",
    url: `https://myaccount.blob.core.windows.net/test-container/${BLOB}`,
    sequencer: "00000000000004420000000000028963",
  },
  dataVersion: "",
  metadataVersion: "1",
  eventTime: "2017-06-26T18:41:00.9584103Z",
};

const rsa = (hash: string) =>
  crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash,
    },
    true,
    ["sign", "verify"],
  ) as Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }>;
const sha1Keys = await rsa("SHA-1");
const sha256Keys = await rsa("SHA-256");

const der = (tag: number, ...content: Uint8Array[]) => {
  const length = content.reduce((n, c) => n + c.length, 0);
  const head =
    length < 128
      ? [tag, length]
      : length < 256
        ? [tag, 0x81, length]
        : [tag, 0x82, length >> 8, length & 255];
  return Uint8Array.from([...head, ...content.flatMap((c) => [...c])]);
};
const certificatePem = async (publicKey: CryptoKey) => {
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
  const algorithm = der(
    0x30,
    der(0x06, Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b)),
    der(0x05),
  );
  const name = der(0x30);
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Uint8Array.of(2))),
    der(0x02, Uint8Array.of(1)),
    algorithm,
    name,
    der(
      0x30,
      der(0x17, new TextEncoder().encode("200101000000Z")),
      der(0x17, new TextEncoder().encode("400101000000Z")),
    ),
    name,
    spki,
  );
  const certificate = der(0x30, tbs, algorithm, der(0x03, Uint8Array.of(0, 1, 2, 3)));
  const body = Buffer.from(certificate)
    .toString("base64")
    .replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
};

const sign = async (key: CryptoKey, text: string) =>
  Buffer.from(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(text)),
  ).toString("base64");
const toSign = (message: Record<string, unknown>, keys: string[]) =>
  keys
    .filter((k) => message[k] !== undefined)
    .map((k) => `${k}\n${message[k]}\n`)
    .join("");
const NOTIFICATION_KEYS = ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"];
const CONFIRMATION_KEYS = [
  "Message",
  "MessageId",
  "SubscribeURL",
  "Timestamp",
  "Token",
  "TopicArn",
  "Type",
];

let certCount = 0;
const newCertUrl = () =>
  `https://sns.us-west-2.amazonaws.com/SimpleNotificationService-${certCount++}.pem`;

interface Served {
  fetch: typeof fetch;
  calls: string[];
}
const serve = (files: Record<string, () => string>, status = 200): Served => {
  const calls: string[] = [];
  const stub = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    assert.ok(url in files, `unexpected fetch of ${url}`);
    return new Response(files[url]?.(), { status });
  };
  return { fetch: stub as typeof fetch, calls };
};

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://app.example/hook", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });
const refused = (e: unknown) =>
  e instanceof StoreError && e.kind === "unauthenticated" && e.details.reason === "bad_signature";

const signedNotification = async (version: "1" | "2", certUrl = newCertUrl()) => {
  const keys = version === "1" ? sha1Keys : sha256Keys;
  const message = snsNotification(version, certUrl);
  message.Signature = await sign(keys.privateKey, toSign(message, NOTIFICATION_KEYS));
  return { message, pem: await certificatePem(keys.publicKey), certUrl };
};

const SNS = { topicArns: [TOPIC] };

for (const version of ["1", "2"] as const) {
  test(`an SNS notification signed with signature version ${version} gives its events`, async () => {
    const { message, pem, certUrl } = await signedNotification(version);
    const served = serve({ [certUrl]: () => pem });
    const result = await receiveStoreEvents(post(message), {
      store: STORE,
      sns: SNS,
      fetch: served.fetch,
    });
    assert.deepEqual(result, { events: s3Events });
    assert.deepEqual(served.calls, [certUrl]);
  });
}

test("an SNS notification whose message was changed is refused", async () => {
  const { message, pem, certUrl } = await signedNotification("2");
  message.Message = message.Message.replace("1024", "2048");
  await assert.rejects(
    receiveStoreEvents(post(message), {
      store: STORE,
      sns: SNS,
      fetch: serve({ [certUrl]: () => pem }).fetch,
    }),
    refused,
  );
});

test("an SNS notification without a signature is refused", async () => {
  const { message, pem, certUrl } = await signedNotification("2");
  const { Signature: _, ...unsigned } = message;
  await assert.rejects(
    receiveStoreEvents(post(unsigned), {
      store: STORE,
      sns: SNS,
      fetch: serve({ [certUrl]: () => pem }).fetch,
    }),
    refused,
  );
});

test("an SNS notification with another signature version is refused", async () => {
  const { message, pem, certUrl } = await signedNotification("2");
  await assert.rejects(
    receiveStoreEvents(post({ ...message, SignatureVersion: "3" }), {
      store: STORE,
      sns: SNS,
      fetch: serve({ [certUrl]: () => pem }).fetch,
    }),
    refused,
  );
});

test("an SNS notification pointing at a certificate outside Amazon SNS is refused without a fetch", async () => {
  for (const url of [
    "https://sns.us-west-2.amazonaws.com.evil.example/x.pem",
    "http://sns.us-west-2.amazonaws.com/x.pem",
    "https://evil.example/sns.us-west-2.amazonaws.com/x.pem",
    "https://sns.us-west-2.amazonaws.com/x.txt",
    "not a url",
  ]) {
    const { message, pem } = await signedNotification("2", url);
    const served = serve({});
    await assert.rejects(
      receiveStoreEvents(post(message), { store: STORE, sns: SNS, fetch: served.fetch }),
      refused,
      url,
    );
    assert.deepEqual(served.calls, []);
    assert.ok(pem);
  }
});

test("an SNS notification from a topic that is not listed is refused without a fetch", async () => {
  const { message } = await signedNotification("2");
  const served = serve({});
  await assert.rejects(
    receiveStoreEvents(post(message), {
      store: STORE,
      sns: { topicArns: ["arn:aws:sns:us-west-2:123456789012:Other"] },
      fetch: served.fetch,
    }),
    refused,
  );
  assert.deepEqual(served.calls, []);
});

test("an SNS message is refused without a fetch when no topic is configured", async () => {
  const { message } = await signedNotification("2");
  const served = serve({});
  await assert.rejects(
    receiveStoreEvents(post(message), { store: STORE, fetch: served.fetch }),
    refused,
  );
  assert.deepEqual(served.calls, []);
});

test("a verified SNS subscription confirmation gives its subscribe address", async () => {
  const certUrl = newCertUrl();
  const subscribeUrl = `https://sns.us-west-2.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=2336412f37fb687f5d51e6e2425c464cb`;
  const message = snsConfirmation(certUrl, subscribeUrl);
  message.Signature = await sign(sha1Keys.privateKey, toSign(message, CONFIRMATION_KEYS));
  const pem = await certificatePem(sha1Keys.publicKey);
  const options = { store: STORE, sns: SNS, fetch: serve({ [certUrl]: () => pem }).fetch };
  assert.deepEqual(await receiveStoreEvents(post(message), options), { events: [], subscribeUrl });

  const evil = snsConfirmation(certUrl, "https://evil.example/confirm");
  evil.Signature = await sign(sha1Keys.privateKey, toSign(evil, CONFIRMATION_KEYS));
  await assert.rejects(receiveStoreEvents(post(evil), options), refused);
});

test("a certificate that cannot be fetched makes the check unavailable", async () => {
  const { message, certUrl } = await signedNotification("2");
  for (const served of [
    serve({ [certUrl]: () => "gone" }, 503),
    {
      fetch: (async () => {
        throw new TypeError("network down");
      }) as typeof fetch,
    },
  ]) {
    await assert.rejects(
      receiveStoreEvents(post(message), { store: STORE, sns: SNS, fetch: served.fetch }),
      (e) => e instanceof StoreError && e.kind === "unavailable",
    );
  }
});

const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const AUDIENCE = "https://app.example/hook";
const EMAIL = "push@myproject.iam.gserviceaccount.com";
const b64url = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");
let kidCount = 0;
const newKid = () => `kid-${kidCount++}-${Date.now()}`;
const jwk = async (kid: string) => ({
  ...(await crypto.subtle.exportKey("jwk", sha256Keys.publicKey)),
  kid,
  use: "sig",
  alg: "RS256",
});
const token = async (
  kid: string,
  claims: Record<string, unknown> = {},
  key = sha256Keys.privateKey,
) => {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const payload = b64url(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud: AUDIENCE,
      email: EMAIL,
      email_verified: true,
      iat: now,
      exp: now + 3600,
      ...claims,
    }),
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${head}.${payload}`),
  );
  return `${head}.${payload}.${b64url(new Uint8Array(signature))}`;
};
const gsOptions = (
  fetchStub: typeof fetch,
  pubsub: StoreWebhookOptions["pubsub"] = { audience: AUDIENCE, email: EMAIL },
) => ({
  store: "gs://my-bucket/p",
  pubsub,
  fetch: fetchStub,
});
const gsEvents = readStoreEvents(gcsPush, { store: "gs://my-bucket/p" });
const bearer = (jwt: string) => ({ authorization: `Bearer ${jwt}` });

test("a Pub/Sub push with a token Google signed for the audience gives its events", async () => {
  assert.equal(gsEvents.length, 1);
  assert.equal(gsEvents[0]?.hash, HASH);
  const kid = newKid();
  const jwks = JSON.stringify({ keys: [await jwk(kid)] });
  const served = serve({ [JWKS_URL]: () => jwks });
  const result = await receiveStoreEvents(
    post(gcsPush, bearer(await token(kid))),
    gsOptions(served.fetch, { audience: AUDIENCE, email: EMAIL }),
  );
  assert.deepEqual(result, { events: gsEvents });
});

test("a Pub/Sub push that fails the token check is refused", async () => {
  const kid = newKid();
  const jwks = JSON.stringify({ keys: [await jwk(kid)] });
  const options = gsOptions(serve({ [JWKS_URL]: () => jwks }).fetch);
  const now = Math.floor(Date.now() / 1000);
  const other = await rsa("SHA-256");
  const cases: [string, Record<string, string>, StoreWebhookOptions?][] = [
    ["wrong audience", bearer(await token(kid, { aud: "https://other.example" }))],
    ["expired", bearer(await token(kid, { exp: now - 3600 }))],
    ["issued in the future", bearer(await token(kid, { iat: now + 3600, exp: now + 7200 }))],
    ["wrong issuer", bearer(await token(kid, { iss: "https://evil.example" }))],
    ["wrong signature", bearer(await token(kid, {}, other.privateKey))],
    ["missing header", {}],
    ["not a bearer token", { authorization: "Basic abc" }],
    ["not a token", bearer("abc")],
    ["wrong email", bearer(await token(kid, { email: "other@x.iam.gserviceaccount.com" }))],
    ["unverified email", bearer(await token(kid, { email_verified: false }))],
    ["no pubsub option", bearer(await token(kid)), { store: options.store, fetch: options.fetch }],
    [
      "no service account email configured",
      bearer(await token(kid)),
      { ...options, pubsub: { audience: AUDIENCE } as StoreWebhookOptions["pubsub"] },
    ],
  ];
  for (const [name, headers, own] of cases) {
    await assert.rejects(receiveStoreEvents(post(gcsPush, headers), own ?? options), refused, name);
  }
});

test("Google's keys are fetched again once for a key id they did not hold", async () => {
  const first = newKid();
  const second = newKid();
  let keys = [await jwk(first)];
  const served = serve({ [JWKS_URL]: () => JSON.stringify({ keys }) });
  const options = gsOptions(served.fetch);
  await receiveStoreEvents(post(gcsPush, bearer(await token(first))), options);
  const before = served.calls.length;
  await assert.rejects(
    receiveStoreEvents(post(gcsPush, bearer(await token(second))), options),
    refused,
  );
  assert.equal(served.calls.length, before + 1);
  keys = [...keys, await jwk(second)];
  assert.deepEqual(await receiveStoreEvents(post(gcsPush, bearer(await token(second))), options), {
    events: gsEvents,
  });
  assert.equal(served.calls.length, before + 2);
  await receiveStoreEvents(post(gcsPush, bearer(await token(second))), options);
  assert.equal(served.calls.length, before + 2);
});

test("an Event Grid validation handshake is answered, and its events pass unsigned", async () => {
  const options = { store: "az://myaccount/test-container/p" };
  const answer = { events: [], reply: { validationResponse: egValidation.data.validationCode } };
  assert.deepEqual(await receiveStoreEvents(post([egValidation]), options), answer);
  assert.deepEqual(await receiveStoreEvents(post(egValidation), options), answer);
  const events = await receiveStoreEvents(post([egCreated]), options);
  assert.deepEqual(events, { events: readStoreEvents([egCreated], options) });
  assert.equal(events.events[0]?.hash, HASH);
});

test("an Event Grid OPTIONS handshake names the allowed origin", async () => {
  const request = new Request("https://app.example/hook", {
    method: "OPTIONS",
    headers: { "WebHook-Request-Origin": "eventgrid.azure.net" },
  });
  assert.deepEqual(await receiveStoreEvents(request, { store: "az://myaccount/test-container" }), {
    events: [],
    replyHeaders: { "WebHook-Allowed-Origin": "eventgrid.azure.net" },
  });
});

test("a body that is not JSON, too large or of an unknown shape is invalid input", async () => {
  const invalid = (reason: string) => (e: unknown) =>
    e instanceof StoreError && e.kind === "invalid_input" && e.details.reason === reason;
  const options = { store: STORE };
  await assert.rejects(receiveStoreEvents(post("{"), options), invalid("malformed_notification"));
  await assert.rejects(
    receiveStoreEvents(post(`"${"x".repeat(5 * 1024 * 1024)}"`), options),
    invalid("malformed_notification"),
  );
  await assert.rejects(
    receiveStoreEvents(post({ hello: "world" }), options),
    invalid("unknown_notification"),
  );
});

test("a body shaped like a signed delivery with fields left out is still checked", async () => {
  const options = { store: STORE };
  const { TopicArn: _, ...noTopic } = snsNotification("2", newCertUrl());
  await assert.rejects(receiveStoreEvents(post(noTopic), options), refused);
  const { subscription: __, ...noSubscription } = gcsPush;
  await assert.rejects(
    receiveStoreEvents(post(noSubscription), { store: "gs://my-bucket/p" }),
    refused,
  );
  const unknownNotification = (e: unknown) =>
    e instanceof StoreError && e.details.reason === "unknown_notification";
  await assert.rejects(receiveStoreEvents(post(s3Message), options), unknownNotification);
  // A signed provider's notification dressed as an unsigned one is read by the unsigned readers
  // alone, so it gives no events without its signature.
  const served = serve({});
  const disguised: [unknown, string][] = [
    [{ eventType: "Microsoft.x", attributes: gcsPush.message.attributes }, "gs://my-bucket/p"],
    [
      [{ eventType: "Microsoft.x", Type: "Notification", Message: JSON.stringify(s3Message) }],
      STORE,
    ],
    [[egCreated, s3Message], "az://myaccount/test-container/p"],
  ];
  for (const [body, store] of disguised) {
    await assert.rejects(
      receiveStoreEvents(post(body), {
        store,
        sns: SNS,
        pubsub: { audience: AUDIENCE, email: EMAIL },
        fetch: served.fetch,
      }),
      unknownNotification,
      JSON.stringify(body),
    );
  }
  assert.deepEqual(
    await receiveStoreEvents(
      post({ "detail-type": "x", source: "aws.s3", Records: s3Message.Records }),
      options,
    ),
    { events: [] },
  );
  assert.deepEqual(served.calls, []);
  assert.deepEqual(
    readUnsignedStoreEvents([egCreated], { store: "az://myaccount/test-container/p" }),
    readStoreEvents([egCreated], { store: "az://myaccount/test-container/p" }),
  );
});
