import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type BlobStore, openBlobStore } from "../../src/blob-store.ts";
import { cleanup, tempDir } from "./fixture.ts";
import { gsStub } from "./gs-stub.ts";
import { googleSource } from "./store-fixture.ts";

export const gsUri = "gs://my-bucket/pre";

export async function openFederated(t: TestContext, identity?: string, impersonate?: string) {
  const { adapter, adc, endpoint, stats, knobs, place } = await gsStub(t);
  const dir = await tempDir("gs-adc");
  const file = join(dir, "credentials.json");
  const subject = join(dir, "subject");
  await writeFile(subject, "fixture-subject");
  await writeFile(
    file,
    JSON.stringify({
      type: "external_account",
      audience:
        "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/providers/provider",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: endpoint + "/token",
      credential_source: { file: subject },
      ...(impersonate
        ? {
            service_account_impersonation_url: `${endpoint}/serviceAccounts/${impersonate}:generateAccessToken`,
          }
        : {}),
    }),
  );
  const saved = process.env;
  process.env = {
    ...saved,
    GOOGLE_APPLICATION_CREDENTIALS: file,
    GOOGLE_CLOUD_PROJECT: "gs-tests",
  };
  t.after(async () => {
    process.env = saved;
    await cleanup(dir);
  });
  const store = await openBlobStore(gsUri, {
    adapters: [adapter],
    credentialSources: [googleSource({ kind: "identity", identity })],
  });
  return { store: store as Required<BlobStore>, adc, stats, knobs, place };
}
