import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AdapterContext,
  AuthKind,
  BlobHandle,
  BlobStat,
  BlobStore,
  CallOptions,
  CheckedContent,
  ContentCheck,
  CredentialAnswer,
  CredentialKind,
  CredentialRequest,
  CredentialSource,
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
  RuleName,
  RulePutOptions,
  RulesStore,
  SharedLink,
  ShareOptions,
  StoreAdapter,
  StoreBackend,
  StoreDescription,
  StoreErrorKind,
  StoreOperation,
  StoreRegistryOptions,
  StoreRules,
  StreamSource,
  UploadHandlerOptions,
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
  CallOptions,
  CheckedContent,
  ContentCheck,
  CredentialAnswer,
  CredentialKind,
  CredentialRequest,
  CredentialSource,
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
  RuleName,
  RulePutOptions,
  RulesStore,
  ShareOptions,
  StoreAdapter,
  StoreBackend,
  StoreDescription,
  StoreErrorKind,
  StoreOperation,
  StoreRegistryOptions,
  StoreRules,
  StreamSource,
  UploadHandlerOptions,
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
    "RuleError",
    "SDK_PACKAGES",
    "STORE_ERROR_KINDS",
    "STORE_OPERATIONS",
    "StoreError",
    "StoreRegistry",
    "azAdapter",
    "createR2Adapter",
    "createS3Adapter",
    "detectType",
    "fileAdapter",
    "getFiles",
    "gsAdapter",
    "hasMany",
    "httpsAdapter",
    "isRuleError",
    "isStoreError",
    "memoryAdapter",
    "openBlobStore",
    "openFiles",
    "parseHash",
    "putFiles",
    "removeMany",
    "runMany",
    "runStoreSuite",
    "s3Adapter",
    "uploadHandler",
    "withRules",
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
