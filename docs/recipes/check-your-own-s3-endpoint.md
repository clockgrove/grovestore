# Check your own S3 endpoint

`runStoreSuite` runs the conformance checks against any `s3` store, so it shows whether an S3-compatible service works with the adapter. The program reads the endpoint, bucket and key from the environment, writes under a fresh prefix and prints whether the suite passed, then each failed check. A passing run prints `true` alone; some checks are always skipped, such as `put unsupported` and, with no `place`, `wrong bytes`.

```ts
import { randomUUID } from "node:crypto";
import { runStoreSuite, s3Adapter } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.AWS_ACCESS_KEY_ID;
    const secret = process.env.AWS_SECRET_ACCESS_KEY;
    return id && secret ? { kind: "key", id, secret } : undefined;
  },
};

const options = new URLSearchParams({
  endpoint: process.env.S3_ENDPOINT ?? "",
  region: process.env.S3_REGION ?? "us-east-1",
  forcePathStyle: "true",
});
if (process.env.S3_CONDITIONAL_WRITES) {
  options.set("conditionalWrites", process.env.S3_CONDITIONAL_WRITES);
}
const uri = `s3://${process.env.S3_BUCKET}/check-${randomUUID()}?${options}`;

const report = await runStoreSuite({
  adapter: s3Adapter,
  uri,
  credentialSources: [fromEnvironment],
});
console.log(report.passed); // true
for (const check of report.checks) {
  if (check.status === "failed") console.log(check.name, check.error);
}
```

Set `S3_ENDPOINT`, `S3_BUCKET`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. `S3_REGION` defaults to `us-east-1`. Set `S3_CONDITIONAL_WRITES=false` for a service that rejects `If-None-Match`.

The suite writes about 1,000 small blobs and one of 12 MiB under the prefix, then removes them. Use a scratch bucket. If `round trip` or `put stream` fails with a 501 or 400 status, run it again with `S3_CONDITIONAL_WRITES=false`; [Without conditional writes](../adapters/s3.md#without-conditional-writes) says what that changes. The [compatibility table](../adapters/s3-compatible-services.md) lists what is known for each service.
