import assert from "node:assert/strict";
import { test } from "node:test";
import { readStoreEvents, type StoreEvent } from "../src/blob-store-events.ts";
import { StoreError } from "../src/blob-store-core.ts";
import { encode } from "../src/blob-store-files-names.ts";

const HASH = "ab".repeat(32);
const TID = "000000000-0123456789abcdef";
const NAME = "docs/Quarterly Report.txt";
const BLOB = (prefix = "p") => `${prefix}/sha256/${HASH}`;
const FILE = (prefix = "p") => `${prefix}/metadata/names/${encode(NAME)}/@/${TID}`;

const read = (notification: unknown, store: string) => readStoreEvents(notification, { store });
const reason = (reasonText: string) => (e: unknown) =>
  e instanceof StoreError && e.kind === "invalid_input" && e.details.reason === reasonText;

// https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-content-structure.html ("Event message structure")
const s3Message = (
  key = "HappyFace.jpg",
  bucket = "amzn-s3-demo-bucket",
  eventName = "ObjectCreated:Put",
) => ({
  Records: [
    {
      eventVersion: "2.1",
      eventSource: "aws:s3",
      awsRegion: "us-west-2",
      eventTime: "1970-01-01T00:00:00.000Z",
      eventName,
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
          name: bucket,
          ownerIdentity: { principalId: "A3NL1KOZZKExample" },
          arn: `arn:aws:s3:::${bucket}`,
        },
        object: {
          key,
          size: 1024,
          eTag: "d41d8cd98f00b204e9800998ecf8427e",
          versionId: "096fKKXTRTtl3on89fVO.nfljtsv6qko",
          sequencer: "0055AED6DCD90281E5",
        },
      },
    },
  ],
});

// https://docs.aws.amazon.com/sns/latest/dg/sns-message-and-json-formats.html ("Notification" JSON)
const snsEnvelope = (message: unknown) => ({
  Type: "Notification",
  MessageId: "22b80b92-fdea-4c2c-8f9d-bdfb0c7bf324",
  TopicArn: "arn:aws:sns:us-west-2:123456789012:MyTopic",
  Subject: "My First Message",
  Message: JSON.stringify(message),
  Timestamp: "2012-05-02T00:54:06.655Z",
  SignatureVersion: "1",
  Signature: "EXAMPLEw6JRN...",
  SigningCertURL:
    "https://sns.us-west-2.amazonaws.com/SimpleNotificationService-f3ecfb7224c7233fe7bb5f59f96de52f.pem",
  UnsubscribeURL:
    "https://sns.us-west-2.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=arn:aws:sns:us-west-2:123456789012:MyTopic:c9135db0-26c4-47ec-8998-413945fb5a96",
});

// https://docs.aws.amazon.com/lambda/latest/dg/with-sns.html and /with-sqs.html (Lambda event examples)
const lambdaSns = (message: unknown) => ({
  Records: [
    {
      EventVersion: "1.0",
      EventSubscriptionArn:
        "arn:aws:sns:us-east-2:123456789012:sns-lambda:21be56ed-a058-49f5-8c98-aedd2564c486",
      EventSource: "aws:sns",
      Sns: {
        SignatureVersion: "1",
        Timestamp: "2019-01-02T12:45:07.000Z",
        Signature: "tcc6faL2yUC6dgZdmrwh1Y4cGa/ebXEkAi6RibDsvpi+tE/1+82j...65r==",
        SigningCertUrl:
          "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-ac565b8b1a6c5d002d285f9598aa1d9b.pem",
        MessageId: "95df01b4-ee98-5cb9-9903-4c221d41eb5e",
        Message: JSON.stringify(message),
        MessageAttributes: { Test: { Type: "String", Value: "TestString" } },
        Type: "Notification",
        UnsubscribeUrl: "https://sns.us-east-2.amazonaws.com/?Action=Unsubscribe",
        TopicArn: "arn:aws:sns:us-east-2:123456789012:sns-lambda",
        Subject: "TestInvoke",
      },
    },
  ],
});
const lambdaSqs = (message: unknown) => ({
  Records: [
    {
      messageId: "059f36b4-87a3-44ab-83d2-661975830a7d",
      receiptHandle: "AQEBwJnKyrHigUMZj6rYigCgxlaS3SLy0a...",
      body: JSON.stringify(message),
      attributes: { ApproximateReceiveCount: "1", SentTimestamp: "1545082649183" },
      messageAttributes: {},
      md5OfBody: "e4e68fb7bd0e697a0ae8f1bb342846b3",
      eventSource: "aws:sqs",
      eventSourceARN: "arn:aws:sqs:us-east-2:123456789012:my-queue",
      awsRegion: "us-east-2",
    },
  ],
});

// https://docs.aws.amazon.com/AmazonS3/latest/userguide/ev-events.html ("Object Created" and "Object Deleted")
const bridgeCreated = (key: string, bucket = "amzn-s3-demo-bucket1") => ({
  version: "0",
  id: "17793124-05d4-b198-2fde-7ededc63b103",
  "detail-type": "Object Created",
  source: "aws.s3",
  account: "111122223333",
  time: "2021-11-12T00:00:00Z",
  region: "ca-central-1",
  resources: [`arn:aws:s3:::${bucket}`],
  detail: {
    version: "0",
    bucket: { name: bucket },
    object: {
      key,
      size: 5,
      etag: "b1946ac92492d2347c6235b4d2611184",
      "version-id": "IYV3p45BT0ac8hjHg1houSdS1a.Mro8e",
      sequencer: "617f08299329d189",
    },
    "request-id": "N4N7GDK58NMKJ12R",
    requester: "123456789012",
    "source-ip-address": "1.2.3.4",
    reason: "PutObject",
  },
});
const bridgeDeleted = (key: string, bucket = "amzn-s3-demo-bucket1") => ({
  version: "0",
  id: "2ee9cc15-d022-99ea-1fb8-1b1bac4850f9",
  "detail-type": "Object Deleted",
  source: "aws.s3",
  account: "111122223333",
  time: "2021-11-12T00:00:00Z",
  region: "ca-central-1",
  resources: [`arn:aws:s3:::${bucket}`],
  detail: {
    version: "0",
    bucket: { name: bucket },
    object: { key, sequencer: "617f0837b476e463" },
    "request-id": "0BH729840619AG5K",
    requester: "123456789012",
    "source-ip-address": "1.2.3.4",
    reason: "DeleteObject",
    "deletion-type": "Permanently Deleted",
  },
});

// https://developers.cloudflare.com/r2/buckets/event-notifications/ ("Message format")
const r2Message = (key: string, action = "PutObject", bucket = "my-bucket") => ({
  account: "89de2ed5d2e04345a4d8d0c84d6bd0f0",
  action,
  bucket,
  object: { key, size: 65536, eTag: "c846ff7a18f28c2e262116d6e8719ef0" },
  eventTime: "2024-05-24T19:36:44.379Z",
  copySource: { bucket: "my-bucket", object: "my-original-object" },
});

// https://cloud.google.com/storage/docs/pubsub-notifications (attributes and JSON_API_V1 object resource)
const gcsAttributes = (
  objectId: string,
  eventType = "OBJECT_FINALIZE",
  extra: Record<string, string> = {},
) => ({
  notificationConfig: "projects/_/buckets/my-bucket/notificationConfigs/1",
  eventType,
  eventTime: "2017-01-14T01:02:03.000Z",
  bucketId: "my-bucket",
  objectId,
  objectGeneration: "1360887697105000",
  payloadFormat: "JSON_API_V1",
  ...extra,
});
const gcsResource = (name: string) => ({
  kind: "storage#object",
  id: `my-bucket/${name}/1360887697105000`,
  selfLink: `https://www.googleapis.com/storage/v1/b/my-bucket/o/${name}`,
  name,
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
});
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const gcsPush = (objectId: string, eventType?: string, extra?: Record<string, string>) => ({
  message: {
    attributes: gcsAttributes(objectId, eventType, extra),
    data: b64(gcsResource(objectId)),
    messageId: "136969346945",
    message_id: "136969346945",
    publishTime: "2017-01-14T01:02:04.000Z",
  },
  subscription: "projects/myproject/subscriptions/mysubscription",
});

// https://learn.microsoft.com/azure/event-grid/event-schema-blob-storage ("Example events", Event Grid schema)
const egCreated = (path: string, container = "test-container") => ({
  topic:
    "/subscriptions/{subscription-id}/resourceGroups/Storage/providers/Microsoft.Storage/storageAccounts/myaccount",
  subject: `/blobServices/default/containers/${container}/blobs/${path}`,
  eventType: "Microsoft.Storage.BlobCreated",
  id: "831e1650-001e-001b-66ab-eeb76e069631",
  data: {
    api: "PutBlockList",
    clientRequestId: "6d79dbfb-0e37-4fc4-981f-442c9ca65760",
    requestId: "831e1650-001e-001b-66ab-eeb76e000000",
    eTag: '"0x8D4BCC2E4835CD0"',
    contentType: "application/octet-stream",
    contentLength: 524288,
    blobType: "BlockBlob",
    url: `https://myaccount.blob.core.windows.net/${container}/${path}`,
    sequencer: "00000000000004420000000000028963",
    storageDiagnostics: { batchId: "b68529f3-68cd-4744-baa4-3c0498ec19f0" },
  },
  dataVersion: "",
  metadataVersion: "1",
  eventTime: "2017-06-26T18:41:00.9584103Z",
});
const egDeleted = (path: string, container = "test-container") => ({
  topic:
    "/subscriptions/{subscription-id}/resourceGroups/Storage/providers/Microsoft.Storage/storageAccounts/myaccount",
  subject: `/blobServices/default/containers/${container}/blobs/${path}`,
  eventType: "Microsoft.Storage.BlobDeleted",
  id: "dc343e21-001e-0057-0aab-eeb76e069f0a",
  data: {
    api: "DeleteBlob",
    requestId: "dc343e21-001e-0057-0aab-eeb76e000000",
    contentType: "text/plain",
    blobType: "BlockBlob",
    url: `https://myaccount.blob.core.windows.net/${container}/${path}`,
    sequencer: "0000000000000281000000000002F5CA",
    storageDiagnostics: { batchId: "b68529f3-68cd-4744-baa4-3c0498ec19f0" },
  },
  dataVersion: "",
  metadataVersion: "1",
  eventTime: "2017-11-07T20:09:22.5674003Z",
});
// Same page, CloudEvents schema.
const ceCreated = (path: string, container = "test-container") => ({
  source:
    "/subscriptions/{subscription-id}/resourceGroups/Storage/providers/Microsoft.Storage/storageAccounts/myaccount",
  subject: `/blobServices/default/containers/${container}/blobs/${path}`,
  type: "Microsoft.Storage.BlobCreated",
  time: "2017-06-26T18:41:00.9584103Z",
  id: "831e1650-001e-001b-66ab-eeb76e069631",
  data: {
    api: "PutBlockList",
    contentType: "application/octet-stream",
    contentLength: 524288,
    blobType: "BlockBlob",
    url: `https://myaccount.blob.core.windows.net/${container}/${path}`,
    sequencer: "00000000000004420000000000028963",
  },
  specversion: "1.0",
});

const blobEvent = (over: Partial<StoreEvent>): StoreEvent => ({
  id: "",
  action: "stored",
  source: "s3",
  time: new Date(0),
  hash: HASH,
  ...over,
});

test("an S3 record becomes a blob event and a file event", () => {
  assert.deepEqual(read(s3Message(BLOB()), "s3://amzn-s3-demo-bucket/p"), [
    blobEvent({ id: `s3:amzn-s3-demo-bucket/${BLOB()}#0055AED6DCD90281E5`, size: 1024 }),
  ]);
  assert.deepEqual(
    read(
      s3Message(FILE(), undefined, "ObjectRemoved:Delete"),
      "s3://amzn-s3-demo-bucket/p?region=x",
    ),
    [
      {
        id: `s3:amzn-s3-demo-bucket/${FILE()}#0055AED6DCD90281E5`,
        action: "removed",
        source: "s3",
        time: new Date(0),
        name: NAME,
      },
    ],
  );
});

test("an S3 key is URL-decoded and an empty prefix is the bucket root", () => {
  const key = `sha256/${HASH}`;
  const events = read(s3Message(key.replace("/", "%2F")), "s3://amzn-s3-demo-bucket");
  assert.equal(events[0]?.hash, HASH);
  const plus = read(s3Message(`my+dir/${key}`), "s3://amzn-s3-demo-bucket/my%20dir");
  assert.equal(plus[0]?.hash, HASH);
});

test("lifecycle expiry removes and other S3 events are skipped", () => {
  const expired = read(
    s3Message(BLOB(), undefined, "LifecycleExpiration:Delete"),
    "s3://amzn-s3-demo-bucket/p",
  );
  assert.equal(expired[0]?.action, "removed");
  assert.deepEqual(
    read(s3Message(BLOB(), undefined, "ObjectRestore:Completed"), "s3://amzn-s3-demo-bucket/p"),
    [],
  );
});

test("S3 test events and subscription handshakes are empty", () => {
  const test = {
    Service: "Amazon S3",
    Event: "s3:TestEvent",
    Time: "2014-10-13T15:57:02.089Z",
    Bucket: "b",
    RequestId: "5582815E1AEA5ADF",
    HostId: "x",
  };
  assert.deepEqual(read(test, "s3://b"), []);
  assert.deepEqual(
    read({ Type: "SubscriptionConfirmation", Token: "t", TopicArn: "a", Message: "m" }, "s3://b"),
    [],
  );
  assert.deepEqual(
    read({ Type: "UnsubscribeConfirmation", Token: "t", TopicArn: "a", Message: "m" }, "s3://b"),
    [],
  );
});

test("the same S3 change through SQS, SNS, Lambda and EventBridge has one id", () => {
  const message = s3Message(BLOB());
  const store = "s3://amzn-s3-demo-bucket/p";
  const direct = read(message, store);
  assert.equal(direct.length, 1);
  const routes = [
    lambdaSqs(message),
    { Body: JSON.stringify(message) },
    { body: JSON.stringify(message) },
    snsEnvelope(message),
    lambdaSns(message),
    lambdaSqs(snsEnvelope(message)),
    { Body: JSON.stringify(snsEnvelope(message)) },
    [message, message],
  ];
  for (const route of routes) assert.equal(read(route, store)[0]?.id, direct[0]?.id);
  const bridge = bridgeCreated(BLOB(), "amzn-s3-demo-bucket");
  bridge.detail.object.sequencer = "0055AED6DCD90281E5";
  assert.equal(read(bridge, store)[0]?.id, direct[0]?.id);
  assert.equal(read([message, message], store).length, 2);
});

test("EventBridge object events carry the key as given", () => {
  assert.deepEqual(read(bridgeCreated(BLOB()), "s3://amzn-s3-demo-bucket1/p"), [
    blobEvent({
      id: `s3:amzn-s3-demo-bucket1/${BLOB()}#617f08299329d189`,
      time: new Date("2021-11-12T00:00:00Z"),
      size: 5,
    }),
  ]);
  assert.deepEqual(read(bridgeDeleted(FILE()), "r2://amzn-s3-demo-bucket1/p"), [
    {
      id: `s3:amzn-s3-demo-bucket1/${FILE()}#617f0837b476e463`,
      action: "removed",
      source: "s3",
      time: new Date("2021-11-12T00:00:00Z"),
      name: NAME,
    },
  ]);
  const noSequencer = bridgeCreated(BLOB());
  delete (noSequencer.detail.object as { sequencer?: string }).sequencer;
  assert.equal(
    read(noSequencer, "s3://amzn-s3-demo-bucket1/p")[0]?.id,
    "s3:17793124-05d4-b198-2fde-7ededc63b103",
  );
  assert.deepEqual(
    read(
      { ...bridgeCreated(BLOB()), "detail-type": "Object Restore Completed" },
      "s3://amzn-s3-demo-bucket1/p",
    ),
    [],
  );
});

test("an R2 queue message, its Queues wrapper and a batch become events", () => {
  const eventTime = new Date("2024-05-24T19:36:44.379Z");
  const id = `r2:my-bucket/${BLOB()}#PutObject#2024-05-24T19:36:44.379Z`;
  const expected = [blobEvent({ id, source: "r2", time: eventTime, size: 65536 })];
  assert.deepEqual(read(r2Message(BLOB()), "r2://my-bucket/p"), expected);
  assert.deepEqual(
    read(
      { id: "m1", timestamp: "2024-05-24T19:36:45.000Z", body: r2Message(BLOB()) },
      "r2://my-bucket/p",
    ),
    expected,
  );
  assert.deepEqual(
    read(
      {
        messages: [
          { id: "m1", body: r2Message(BLOB()) },
          { id: "m2", body: r2Message("HappyFace.jpg") },
        ],
      },
      "r2://my-bucket/p",
    ),
    expected,
  );
  assert.equal(
    read(r2Message(BLOB(), "CompleteMultipartUpload"), "r2://my-bucket/p")[0]?.action,
    "stored",
  );
  assert.equal(read(r2Message(BLOB(), "CopyObject"), "r2://my-bucket/p")[0]?.action, "stored");
  assert.equal(
    read(r2Message(BLOB(), "LifecycleDeletion"), "r2://my-bucket/p")[0]?.action,
    "removed",
  );
  const removed = read(r2Message(FILE(), "DeleteObject"), "r2://my-bucket/p");
  assert.deepEqual(removed, [
    {
      id: `r2:my-bucket/${FILE()}#DeleteObject#2024-05-24T19:36:44.379Z`,
      action: "removed",
      source: "r2",
      time: eventTime,
      name: NAME,
    },
  ]);
});

test("a Google Cloud Pub/Sub push, pull and client message become events", () => {
  const expected = [
    blobEvent({
      id: `gs:my-bucket/${BLOB()}#1360887697105000#OBJECT_FINALIZE`,
      source: "gs",
      time: new Date("2017-01-14T01:02:03.000Z"),
      size: 1024,
    }),
  ];
  const push = gcsPush(BLOB());
  assert.deepEqual(read(push, "gs://my-bucket/p"), expected);
  assert.deepEqual(read(push.message, "gs://my-bucket/p"), expected);
  const client = {
    ...push.message,
    data: Buffer.from(JSON.stringify(gcsResource(BLOB()))),
    id: "1",
  };
  assert.deepEqual(read(client, "gs://my-bucket/p"), expected);
  const noData = {
    attributes: { ...gcsAttributes(BLOB()), payloadFormat: "NONE" },
    messageId: "2",
  };
  assert.deepEqual(
    read(noData, "gs://my-bucket/p"),
    [{ ...expected[0], size: undefined }].map(({ size, ...rest }) => rest),
  );
});

test("Google Cloud delete, archive, overwrite and metadata events", () => {
  const store = "gs://my-bucket/p";
  const deleted = read(gcsPush(FILE(), "OBJECT_DELETE"), store);
  assert.deepEqual(deleted, [
    {
      id: `gs:my-bucket/${FILE()}#1360887697105000#OBJECT_DELETE`,
      action: "removed",
      source: "gs",
      time: new Date("2017-01-14T01:02:03.000Z"),
      name: NAME,
    },
  ]);
  assert.equal(read(gcsPush(BLOB(), "OBJECT_ARCHIVE"), store)[0]?.action, "removed");
  assert.deepEqual(
    read(gcsPush(BLOB(), "OBJECT_ARCHIVE", { overwrittenByGeneration: "1360887697105001" }), store),
    [],
  );
  assert.deepEqual(read(gcsPush(BLOB(), "OBJECT_METADATA_UPDATE"), store), []);
});

test("Azure Event Grid and CloudEvents events become events", () => {
  const store = "az://myaccount/test-container/p";
  const created = [
    blobEvent({
      id: "az:831e1650-001e-001b-66ab-eeb76e069631",
      source: "az",
      time: new Date("2017-06-26T18:41:00.9584103Z"),
      size: 524288,
    }),
  ];
  assert.deepEqual(read(egCreated(BLOB()), store), created);
  assert.deepEqual(read(ceCreated(BLOB()), store), created);
  assert.deepEqual(read([egCreated(BLOB()), egCreated("HappyFace.jpg")], store), created);
  assert.deepEqual(read(egDeleted(FILE()), store), [
    {
      id: "az:dc343e21-001e-0057-0aab-eeb76e069f0a",
      action: "removed",
      source: "az",
      time: new Date("2017-11-07T20:09:22.5674003Z"),
      name: NAME,
    },
  ]);
  assert.deepEqual(read(egDeleted(BLOB()), store)[0]?.size, undefined);
  const byUrl = egCreated(BLOB());
  (byUrl as { topic?: string }).topic = undefined;
  assert.equal(read(byUrl, store).length, 1);
  assert.deepEqual(
    read({ ...egCreated(BLOB()), eventType: "Microsoft.Storage.BlobRenamed" }, store),
    [],
  );
});

// https://learn.microsoft.com/azure/event-grid/end-point-validation-event-grid-events ("Endpoint validation")
test("an Event Grid validation event is empty", () => {
  const validation = {
    id: "2d1781af-3a4c-4d7c-bd0c-e34b19da4e66",
    topic: "/subscriptions/xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    subject: "",
    data: {
      validationCode: "512d38b6-c7b8-40c8-89fe-f46f9e9622b6",
      validationUrl:
        "https://rp-eastus2.eventgrid.azure.net:553/eventsubscriptions/estest/validate",
    },
    eventType: "Microsoft.EventGrid.SubscriptionValidationEvent",
    eventTime: "2018-01-25T22:12:19.4556811Z",
    metadataVersion: "1",
    dataVersion: "1",
  };
  assert.deepEqual(read([validation], "az://myaccount/test-container"), []);
});

test("an unrelated object, bucket, container, account or scheme is skipped", () => {
  const s3 = s3Message(BLOB());
  assert.deepEqual(read(s3Message("HappyFace.jpg"), "s3://amzn-s3-demo-bucket/p"), []);
  assert.deepEqual(read(s3, "s3://other-bucket/p"), []);
  assert.deepEqual(read(s3, "s3://amzn-s3-demo-bucket/q"), []);
  assert.deepEqual(read(s3, "s3://amzn-s3-demo-bucket/p/deeper"), []);
  assert.deepEqual(read(s3, "gs://amzn-s3-demo-bucket/p"), []);
  assert.deepEqual(read(s3, "az://amzn/amzn-s3-demo-bucket/p"), []);
  for (const key of [
    `p/metadata/hashes/${HASH}`,
    `p/metadata/removing/${TID}`,
    `p/metadata/unnamed/${HASH}`,
    `p/metadata/names/${encode(NAME)}/@/short`,
    `p/sha256/${HASH.toUpperCase()}`,
    `p/sha256/${HASH}/extra`,
    `elsewhere/${BLOB()}`,
  ])
    assert.deepEqual(read(s3Message(key), "s3://amzn-s3-demo-bucket/p"), [], key);
  assert.deepEqual(read(gcsPush(BLOB()), "gs://other/p"), []);
  assert.deepEqual(read(r2Message(BLOB()), "r2://other/p"), []);
  assert.deepEqual(read(egCreated(BLOB()), "az://myaccount/other/p"), []);
  assert.deepEqual(read(egCreated(BLOB()), "az://otheraccount/test-container/p"), []);
  assert.deepEqual(read(egCreated(BLOB()), "s3://test-container/p"), []);
});

test("an unknown notification is an invalid_input error with reason unknown_notification", () => {
  const store = "s3://b";
  for (const value of [
    null,
    undefined,
    3,
    "text",
    {},
    { hello: "world" },
    { Records: [{ eventSource: "aws:ses" }] },
    { "detail-type": "x", source: "aws.ec2" },
    { eventType: "Microsoft.Devices.X" },
    { Body: "{}" },
    [{}],
  ])
    assert.throws(() => read(value, store), reason("unknown_notification"), JSON.stringify(value));
});

test("a malformed notification is an invalid_input error with reason malformed_notification", () => {
  const store = "s3://amzn-s3-demo-bucket/p";
  const noBucket = s3Message(BLOB());
  (noBucket.Records[0]?.s3 as { bucket: unknown }).bucket = {};
  const badTime = s3Message(BLOB());
  (badTime.Records[0] as { eventTime: unknown }).eventTime = "yesterday";
  const badKey = s3Message("%E0%A4%A");
  const badSize = s3Message(BLOB());
  (badSize.Records[0]?.s3.object as { size: unknown }).size = "big";
  const badGcs = gcsPush(BLOB());
  badGcs.message.data = "not base64!";
  const badGcsJson = gcsPush(BLOB());
  badGcsJson.message.data = Buffer.from("{").toString("base64");
  const badGcsSize = gcsPush(BLOB());
  badGcsSize.message.data = b64({ size: "many" });
  const noGcsBucket = gcsPush(BLOB());
  delete (noGcsBucket.message.attributes as { bucketId?: string }).bucketId;
  const badSubject = egCreated(BLOB());
  badSubject.subject = "/elsewhere";
  const badAz = { ...egCreated(BLOB()), id: 5 };
  const noR2Key = r2Message(BLOB());
  (noR2Key.object as { key?: string }).key = undefined;
  for (const value of [
    noBucket,
    badTime,
    badKey,
    badSize,
    { Records: "none" },
    { Body: "{not json" },
    lambdaSqs("x").Records.map((r) => ({ ...r, body: "{" })),
    { Type: "Notification", Message: "{" },
    { ...snsEnvelope({}), Message: 4 },
    badGcs,
    badGcsJson,
    badGcsSize,
    noGcsBucket,
    badSubject,
    badAz,
    noR2Key,
    { ...bridgeCreated(BLOB()), time: "later" },
    { ...bridgeCreated(BLOB()), detail: {} },
  ])
    assert.throws(
      () => read(value, store),
      reason("malformed_notification"),
      JSON.stringify(value).slice(0, 80),
    );
});

test("a bad store URI is an invalid_input error", () => {
  const message = s3Message(BLOB());
  for (const store of [
    "",
    "not a uri",
    "file:///tmp/x",
    "https://example.com/b",
    "s3://",
    "az://account",
    "s3://b/%E0%A4%A",
    undefined as unknown as string,
  ])
    assert.throws(
      () => readStoreEvents(message, { store }),
      (e: unknown) => e instanceof StoreError && e.kind === "invalid_input",
      String(store),
    );
});
