import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AdapterContext,
  AuthKind,
  BlobHandle,
  BlobStat,
  BlobStore,
  CacheStoreOptions,
  CallOptions,
  CredentialAnswer,
  CredentialKind,
  CredentialRequest,
  CredentialSource,
  FallbackStoreOptions,
  FaultCall,
  LearnedBy,
  OpenBlobStoreOptions,
  OperationReport,
  OperationState,
  PutSource,
  PutSourceOptions,
  PutStreamOptions,
  ReadonlyBlobHandle,
  ReadonlyBlobStore,
  SharedLink,
  ShareOptions,
  StoreAdapter,
  StoreBackend,
  StoreDescription,
  StoreErrorKind,
  StoreOperation,
  StoreRegistryOptions,
  StreamSource,
  TierChoice,
  TieredStoreOptions,
  UploadLink,
  UploadLinkOptions,
  StoreSuiteCheck,
  StoreSuiteOptions,
  StoreSuiteReport,
  Versioning,
} from "../src/index.ts";

export type ExportedTypes = [
  AdapterContext,
  AuthKind,
  BlobHandle,
  BlobStat,
  BlobStore,
  CacheStoreOptions,
  CallOptions,
  CredentialAnswer,
  CredentialKind,
  CredentialRequest,
  CredentialSource,
  FallbackStoreOptions,
  FaultCall,
  LearnedBy,
  OpenBlobStoreOptions,
  OperationReport,
  OperationState,
  PutSource,
  PutSourceOptions,
  PutStreamOptions,
  ReadonlyBlobHandle,
  ReadonlyBlobStore,
  ShareOptions,
  StoreAdapter,
  StoreBackend,
  StoreDescription,
  StoreErrorKind,
  StoreOperation,
  StoreRegistryOptions,
  StreamSource,
  TierChoice,
  TieredStoreOptions,
  UploadLink,
  UploadLinkOptions,
  StoreSuiteCheck,
  StoreSuiteOptions,
  StoreSuiteReport,
  Versioning,
];

test("the package entry exports the documented runtime values", async () => {
  assert.deepEqual(Object.keys(await import("../src/index.ts")).sort(), [
    "DEFAULT_BULK_CONCURRENCY",
    "DEFAULT_IDLE_TIMEOUT_MS",
    "SDK_PACKAGES",
    "STORE_ERROR_KINDS",
    "STORE_OPERATIONS",
    "StoreError",
    "StoreRegistry",
    "azAdapter",
    "createCacheAdapter",
    "createFallbackAdapter",
    "createR2Adapter",
    "createS3Adapter",
    "createTieredAdapter",
    "fileAdapter",
    "getFiles",
    "gsAdapter",
    "hasMany",
    "httpsAdapter",
    "isStoreError",
    "memoryAdapter",
    "openBlobStore",
    "openFiles",
    "parseHash",
    "putFiles",
    "readStoreEvents",
    "receiveStoreEvents",
    "removeMany",
    "runMany",
    "runStoreSuite",
    "s3Adapter",
    "serveStore",
    "syncStores",
    "withStoreFaults",
  ]);
});

test("credential kind alone narrows the Azure and Google fields", () => {
  function fields(answer: CredentialAnswer): string[] {
    switch (answer.kind) {
      case "accountKey":
        return [answer.accountKey];
      case "serviceAccount":
        return [answer.projectId, answer.clientEmail, answer.privateKey];
      default:
        return [];
    }
  }
  assert.deepEqual(fields({ kind: "accountKey", accountKey: "account" }), ["account"]);
  assert.deepEqual(
    fields({
      kind: "serviceAccount",
      projectId: "project",
      clientEmail: "email",
      privateKey: "private",
    }),
    ["project", "email", "private"],
  );
});
