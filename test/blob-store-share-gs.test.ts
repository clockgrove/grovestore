import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type BlobStore, type CredentialAnswer, openBlobStore } from "../src/blob-store.ts";
import { contentDispositionFor } from "../src/blob-store-core.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";

const uri = "gs://my-bucket/pre";
const NAME = 'résumé "final"\r\n.pdf';
const bytes = Buffer.from("shared bytes");
const hash = sha256Hex(bytes);
const serviceAccount = {
  kind: "serviceAccount" as const,
  projectId: "gs-tests",
  clientEmail: "test@example.invalid",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString(),
};
const source = (answer: CredentialAnswer) => ({
  name: "gs",
  async resolve() {
    return answer;
  },
});

async function openKey(t: TestContext) {
  const stub = await gsStub(t);
  stub.knobs.publicKeys.set(
    serviceAccount.clientEmail,
    createPublicKey(serviceAccount.privateKey).export({ format: "pem", type: "spki" }).toString(),
  );
  const store = await openBlobStore(uri, {
    adapters: [stub.adapter],
    credentialSources: [source(serviceAccount)],
  });
  await stub.place(hash, bytes);
  return store as Required<BlobStore>;
}

async function openSignBlob(t: TestContext) {
  const { adapter, endpoint, place } = await gsStub(t);
  const dir = await tempDir("gs-share-adc");
  const subject = join(dir, "subject");
  const file = join(dir, "credentials.json");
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
      service_account_impersonation_url: `${endpoint}/serviceAccounts/signer@example.invalid:generateAccessToken`,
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
  const store = await openBlobStore(uri, {
    adapters: [adapter],
    credentialSources: [source({ kind: "identity" })],
  });
  await place(hash, bytes);
  return store as Required<BlobStore>;
}

const openers = { "service account key": openKey, "signBlob identity": openSignBlob };

for (const [label, open] of Object.entries(openers)) {
  test(`gs share with ${label} signs the content type and disposition into the link`, async (t) => {
    const store = await open(t);
    const link = await store.share(hash, {
      expiresInS: 600,
      contentType: "image/png",
      fileName: NAME,
      disposition: "attachment",
    });
    const url = new URL(link.url);
    const expected = contentDispositionFor("attachment", NAME);
    assert.equal(url.searchParams.get("response-content-type"), "image/png");
    assert.equal(url.searchParams.get("response-content-disposition"), expected);
    assert.equal(url.searchParams.get("X-Goog-SignedHeaders"), "host");
    const response = await fetch(link.url);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal(response.headers.get("content-type"), "image/png");
    const disposition = response.headers.get("content-disposition") ?? "";
    assert.equal(disposition, expected);
    assert.doesNotMatch(disposition, /[\r\n]/);
    assert.doesNotMatch(disposition, /[^\x20-\x7e]/);
    url.searchParams.set("response-content-disposition", "inline");
    assert.equal((await fetch(url)).status, 403);
  });

  test(`gs share with ${label} answers inline alone and leaves a plain link unsigned for them`, async (t) => {
    const store = await open(t);
    const inline = await store.share(hash, { expiresInS: 60, disposition: "inline" });
    assert.equal((await fetch(inline.url)).headers.get("content-disposition"), "inline");
    const plain = new URL((await store.share(hash, { expiresInS: 60 })).url);
    assert.deepEqual(
      [...plain.searchParams.keys()].filter((key) => key.startsWith("response-")),
      [],
    );
    assert.equal((await fetch(plain)).status, 200);
  });
}

test("gs share refuses an unknown option", async (t) => {
  const store = await openKey(t);
  await assert.rejects(store.share(hash, { expiresInS: 60, bogus: 1 } as never), {
    kind: "invalid_input",
  });
});
