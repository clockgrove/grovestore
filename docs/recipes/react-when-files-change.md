# React when files change

A bucket tells you when a blob or a named file is written or removed, and `readStoreEvents` turns that notification into the same `StoreEvent` for every provider: `id`, `action` (`stored` or `removed`), `source`, `time`, and the `hash` or `name` that changed. Objects that are not the store's blobs or named files, and objects under another prefix or in another bucket, are left out. This program reads the example message from AWS's "Event message structure", with its key set to a blob's key.

```ts
import { createHash } from "node:crypto";
import { readStoreEvents } from "@clockgrove/grovestore";

const hash = createHash("sha256").update("hello").digest("hex");
const message = {
  Records: [
    {
      eventVersion: "2.2",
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
          key: `media/sha256/${hash}`,
          size: 5,
          eTag: "5d41402abc4b2a76b9719d911017c592",
          sequencer: "0A1B2C3D4E5F678901",
        },
      },
    },
  ],
};

for (const event of readStoreEvents(message, { store: "s3://amzn-s3-demo-bucket/media" })) {
  console.log(`${event.action} ${event.source} ${event.hash} ${event.size} bytes`); // stored s3 <...> 5 bytes
  console.log(event.id.startsWith("s3:amzn-s3-demo-bucket/media/sha256/")); // true
}
```

An endpoint that a provider calls takes a `Request` through `receiveStoreEvents`, which checks it first and answers a handshake with `reply`. This handler serves an Event Grid subscription on an Azure container. Event Grid asks for the validation code before it delivers anything:

```ts
import { receiveStoreEvents } from "@clockgrove/grovestore";

const code = "512d38b6-c7b8-40c8-89fe-f46f9e9622b6";
const request = new Request("https://app.example.com/store-events", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify([
    {
      id: "2d1781af-3a4c-4d7c-bd0c-e34b19da4e66",
      topic:
        "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/myaccount",
      subject: "",
      data: {
        validationCode: code,
        validationUrl: "https://rp-example.eventgrid.azure.net/validate",
      },
      eventType: "Microsoft.EventGrid.SubscriptionValidationEvent",
      eventTime: "2026-01-01T00:00:00.000Z",
      metadataVersion: "1",
      dataVersion: "2",
    },
  ]),
});

const result = await receiveStoreEvents(request, { store: "az://myaccount/media" });
console.log(result.events.length); // 0
console.log(result.reply?.validationResponse === code); // true
```

In a real handler, return `Response.json(result.reply)` when `reply` is set, `new Response(null, { headers: result.replyHeaders })` when `replyHeaders` is set, and otherwise answer `200` once you have recorded each event. For `subscribeUrl`, send a `GET` to it and answer `200`. A `StoreError` of kind `unauthenticated` means the check failed: answer `401`. `unavailable` means a signing key could not be fetched: answer `503` and the provider retries.

Delivery is at least once and not in order. Record each event's `id` and skip one you have seen, and compare `time` before you act on a change to a blob you already hold. Watching a local folder is not covered: a `file` store has no notifications.

## Setup for each provider

Point each notification at the store's prefix, so only its objects are announced, and name `store` as the same bucket and prefix.

- **S3 to SQS.** Add a bucket notification configuration with a queue destination for `s3:ObjectCreated:*` and `s3:ObjectRemoved:*` and a prefix filter `<prefix>/`, using `aws s3api put-bucket-notification-configuration`. The queue's policy must allow `s3.amazonaws.com` to `sqs:SendMessage` from the bucket. Read with `ReceiveMessage` and pass each of its `Messages` to `readStoreEvents`; delete a message once handled.
- **S3 to SNS.** Give the topic a policy that lets the bucket publish, point the same notification configuration at the topic, and subscribe your HTTPS endpoint with `aws sns subscribe --protocol https`. Leave raw message delivery off. `receiveStoreEvents` verifies each message; for the subscription's confirmation it returns `subscribeUrl`, and a `GET` to it confirms. Pass `sns: { topicArns: [...] }` with your topic's ARN: without it, or from another topic, a message fails `unauthenticated`, since any AWS account can subscribe your endpoint to its own topic.
- **S3 to EventBridge.** Turn on EventBridge notifications for the bucket, then add a rule with source `aws.s3` and detail types `Object Created` and `Object Deleted`, and an SQS queue, a Lambda function or an API destination as its target. A queue or function receives the event for `readStoreEvents`; an API destination calls your endpoint, which `receiveStoreEvents` reads without a check, so keep a secret in the URL or use the connection's API key header.
- **S3 to Lambda.** Make the function a notification destination of the bucket and pass its `event` to `readStoreEvents`.
- **R2 to Queues.** Run `npx wrangler r2 bucket notification create <bucket> --event-type object-create --event-type object-delete --queue <queue> --prefix <prefix>/`. The queue's consumer Worker passes `batch.messages.map((m) => m.body)` to `readStoreEvents`. Importing from `@clockgrove/grovestore` in a Worker resolves to the core, which has both functions.
- **Google Cloud to Pub/Sub.** Run `gcloud storage buckets notifications create gs://<bucket> --topic=<topic> --payload-format=json --object-prefix=<prefix>/ --event-types=OBJECT_FINALIZE,OBJECT_DELETE`. With a pull subscription, pass each received message to `readStoreEvents`. With a push subscription, create it with authentication (a service account and an audience) and call `receiveStoreEvents(request, { store, pubsub: { audience, email } })` with that audience and the service account's email (both are required, since any Google service account can mint a token for your audience); a push with no valid token fails `unauthenticated`.
- **Azure to Event Grid.** Run `az eventgrid event-subscription create` on the storage account with `--included-event-types Microsoft.Storage.BlobCreated Microsoft.Storage.BlobDeleted` and `--subject-begins-with /blobServices/default/containers/<container>/blobs/<prefix>/`. A webhook endpoint calls `receiveStoreEvents` and answers the validation handshake with `reply`; a CloudEvents schema subscription also sends an `OPTIONS` check answered with `replyHeaders`. Or use a Storage Queue destination, and pass each message it holds, parsed from JSON, to `readStoreEvents`. Event Grid does not sign deliveries: protect the endpoint with a secret in its URL that you check, or with Microsoft Entra delivery authentication.
