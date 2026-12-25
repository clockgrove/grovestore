# Store events

| Export | Kind | What it is |
| --- | --- | --- |
| `readStoreEvents` | function | Turns a storage notification into the changes it reports to a store's blobs and named files |
| `receiveStoreEvents` | function | Checks a webhook `Request` from a provider and returns its changes, with any handshake reply |

Types: `StoreEvent`, `StoreEventAction`, `StoreEventOptions`, `StoreEventSource`, `StoreWebhookOptions`, `StoreWebhookResult`.

`readStoreEvents(notification, { store })` turns a storage notification into the changes it reports to a store's blobs and named files. It is synchronous and sends nothing. `notification` is parsed JSON (an object or a list), as a queue, topic or function hands it over; a queue message's `Body` or `body`, an SQS or SNS record, a Queues batch (`{ messages }`) and a Pub/Sub push envelope (`{ message }`) are unwrapped. The result is a `StoreEvent[]`, empty when the notification holds nothing for this store.

`receiveStoreEvents(request, options)` does the same for an HTTP `Request` a provider pushes to your endpoint, after checking it, and returns `{ events, reply?, replyHeaders?, subscribeUrl? }`. `options` is `StoreEventOptions` (`store`) and `StoreWebhookOptions`: `sns.topicArns` accepts SNS messages only from those topics, `pubsub: { audience, email }` accepts Pub/Sub pushes whose Google-signed token has that audience and verified service account email (an SNS message without `sns`, or a push without `pubsub`, fails `unauthenticated`); a body with no signature is read only as Event Grid or EventBridge events, and `fetch` fetches signing certificates and keys. The provider is found from the body, never from a header.

| Field | Meaning |
| --- | --- |
| `id` | equal for every delivery of the same change, so a repeat can be spotted |
| `action` | `"stored"` or `"removed"` (`StoreEventAction`) |
| `source` | `"s3"`, `"r2"`, `"gs"` or `"az"` (`StoreEventSource`): the provider that sent it |
| `time` | a `Date`: when the provider says the change happened |
| `hash` | the blob's hash, for a change to a blob |
| `name` | the file's name, for a change to a named file |
| `size` | the blob's size in bytes, where the provider gives it; never on a named file or a removal on Google Cloud |

Which keys produce an event, under the store's prefix:

- `<prefix>/sha256/<hash>` is a blob: the event has `hash`.
- `<prefix>/metadata/names/<encoded>/@/<tid>` is an entry of a named file: the event has `name` and no `size`.
- Any other key, a key outside the prefix and an object in another bucket are skipped.

The store URI says which providers it accepts: `s3://` and `r2://` take S3 records (SQS, SNS, Lambda), EventBridge and R2 notifications; `gs://` takes Pub/Sub; `az://account/container` takes Event Grid. Another provider's event for the store is skipped.

| Provider | `stored` | `removed` |
| --- | --- | --- |
| S3 record | `ObjectCreated:*` | `ObjectRemoved:*`, `LifecycleExpiration:*` |
| EventBridge | `Object Created` | `Object Deleted` |
| R2 | `PutObject`, `CopyObject`, `CompleteMultipartUpload` | `DeleteObject`, `LifecycleDeletion` |
| Google Cloud (Pub/Sub) | `OBJECT_FINALIZE` | `OBJECT_DELETE`, `OBJECT_ARCHIVE` (not an overwrite) |
| Azure (Event Grid) | `Microsoft.Storage.BlobCreated` | `Microsoft.Storage.BlobDeleted` |

Other events (S3 restores, replication, a test event, an SNS confirmation) give no events. The `id` is `s3:<bucket>/<key>#<sequencer>` for an S3 record and for EventBridge (`s3:<event id>` when EventBridge sends no sequencer), `r2:<bucket>/<key>#<action>#<eventTime>` for R2, `gs:<bucket>/<object>#<generation>#<eventType>` for Google Cloud and `az:<event id>` for Azure. Delivery is at least once and unordered, so drop an `id` you have handled and compare `time` before acting on a later change to the same blob.

`receiveStoreEvents` verifies an SNS message's signature (versions 1 and 2) with a certificate fetched only from `https://sns.<region>.amazonaws.com`, and a Pub/Sub push's `Authorization: Bearer` token against Google's keys. Without `pubsub` a push is refused. Event Grid and EventBridge API destinations do not sign a delivery, so they are accepted unchecked: protect such an endpoint with a secret in its URL that your app checks, or with Event Grid's Microsoft Entra delivery authentication or an EventBridge connection's API key header. A handshake sets `reply` (an Event Grid validation: answer with that JSON), `replyHeaders` (an Event Grid CloudEvents `OPTIONS` check: answer with these headers) or `subscribeUrl` (a verified SNS confirmation: send a `GET` to it). Each has `events` empty. Recipe: [React when files change](../recipes/react-when-files-change.md).

| Error | When |
| --- | --- |
| `invalid_input`, `details.reason` `unknown_notification` | the body is none of the providers' notifications; for `receiveStoreEvents`, none of SNS, a Pub/Sub push, Event Grid or EventBridge |
| `invalid_input`, `details.reason` `malformed_notification` | a known notification lacks a field or holds one that is not valid |
| `invalid_input`, `details.reason` `bad_store` | `store` is not an `s3`, `r2`, `gs` or `az` URI it can read |
| `unauthenticated`, `details.reason` `bad_signature` | an SNS signature or a Pub/Sub token failed its check |
| `unavailable` | a signing certificate or key could not be fetched |
