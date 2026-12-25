# describe(): what this store lets you do

`describe()` reports who the store acts as and the state of each operation, so an app can hide an upload button the caller cannot use.

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const description = await store.describe();
console.log(description.scheme); // file
console.log(description.auth); // local
console.log(description.operations.put.state); // allowed
console.log(description.operations.put.learnedBy); // probe
console.log(description.operations.share.state); // unsupported
```

Each operation has a `state`:

| `state` | Meaning |
| --- | --- |
| `allowed` | the store lets this caller do it |
| `denied` | the store has it and refuses this caller |
| `unsupported` | the store has no such operation |
| `unknown` | the store has it, and nothing has said yet whether you may |

and a `learnedBy` that says how the state is known:

| `learnedBy` | Source |
| --- | --- |
| `adapter` | the adapter states it from what the store is |
| `probe` | the adapter checked (a folder's permissions), or a call showed it (success or `forbidden`) |
| `credential` | the credential answer listed which operations it permits |

The store keeps what it learns. A call that succeeds marks its operation `allowed`; one that fails `forbidden` marks it `denied`. The latest thing learned wins over the adapter's own report. `put`, `putStream` and `putFile` count as `put`; `get`, `getStream`, `getFile` and `getRangeUnverified` count as `get`; `stat` counts as `has`.

The description also carries `uri`, `scheme`, `identity`, `auth` (`none`, `local`, `bearer`, `basic`, `key`, `accountKey`, `serviceAccount`, `sas`, `profile` or `identity`) and, when the adapter knows, `versioning` (`on`, `off` or `unknown`: whether the store keeps old versions of an object).

Azure and GCS report the `identity` supplied by the credential source. If omitted, Azure reports the account name for `accountKey` or the string `sas` for a SAS token. For `serviceAccount`, GCS defaults to the service account email. Other adapters can report the OS user, an access key id, a caller ARN or `anonymous`.
