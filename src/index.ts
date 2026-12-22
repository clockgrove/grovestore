/** GroveStore: content-addressed media storage for any app. */
import type { StoreAdapter } from "./blob-store.ts";
import { azAdapter as azure } from "./blob-store-az.ts";
import { gsAdapter as google } from "./blob-store-gs.ts";
import { vercelBlobAdapter as vercel } from "./blob-store-vercel.ts";

export {
  DEFAULT_IDLE_TIMEOUT_MS,
  isStoreError,
  openBlobStore,
  parseHash,
  STORE_ERROR_KINDS,
  STORE_OPERATIONS,
  StoreError,
  StoreRegistry,
} from "./blob-store.ts";
export { isRuleError, RuleError, withRules } from "./blob-store-rules.ts";
export type {
  CheckedContent,
  ContentCheck,
  RuleName,
  RulePutOptions,
  RulesStore,
  StoreRules,
} from "./blob-store-rules.ts";
export { detectType } from "./blob-store-sniff.ts";
export { openFiles } from "./blob-store-files.ts";
export { serveStore } from "./blob-store-serve.ts";
export type {
  Authorize,
  ServeCall,
  ServeGrant,
  ServeOperation,
  ServeOptions,
} from "./blob-store-serve.ts";
export { readStoreEvents } from "./blob-store-events.ts";
export type {
  StoreEvent,
  StoreEventAction,
  StoreEventOptions,
  StoreEventSource,
} from "./blob-store-events.ts";
export { receiveStoreEvents } from "./blob-store-events-webhook.ts";
export type { StoreWebhookOptions, StoreWebhookResult } from "./blob-store-events-webhook.ts";
export { syncStores } from "./blob-store-sync.ts";
export type { SyncOptions, SyncPlan, SyncResult } from "./blob-store-sync.ts";
export type {
  EraseResult,
  FileEntry,
  FilePutOptions,
  ImportFinding,
  ImportOptions,
  FileQuery,
  FileRef,
  FileStore,
  EraseOptions,
  SweepFinding,
  SweepOptions,
  UnzipOptions,
  ZipItem,
  ZipOptions,
} from "./blob-store-files.ts";
export type {
  AdapterContext,
  AuthKind,
  BlobHandle,
  BlobStat,
  BlobStore,
  ByteRange,
  CallOptions,
  CredentialAnswer,
  CredentialKind,
  CredentialRequest,
  CredentialSource,
  LearnedBy,
  ListOptions,
  OpenBlobStoreOptions,
  OperationReport,
  OperationState,
  Original,
  OriginalListOptions,
  OriginalPage,
  OriginalRead,
  OriginalStore,
  PutOptions,
  PutFileOptions,
  PartUpload,
  OutgoingPart,
  StoredPart,
  PutStreamOptions,
  ReadonlyBlobHandle,
  ReadonlyBlobStore,
  ProgressCallback,
  PutSource,
  PutSourceOptions,
  RangeRead,
  ReadOptions,
  RemoveCondition,
  RemoveResult,
  SharedLink,
  ShareOptions,
  ShareDisposition,
  BackendShareOptions,
  StoreAdapter,
  StoreCallEnd,
  StoreCallEvent,
  StoreCallOperation,
  StoreCallStart,
  StoreBackend,
  StoreDescription,
  StoreEntry,
  StoreErrorKind,
  StoreObserver,
  StoreOperation,
  StoreRegistryOptions,
  StreamSource,
  TransferProgress,
  UploadLink,
  UploadLinkOptions,
  Versioning,
  WriteIdentity,
} from "./blob-store.ts";
// Keep the SDK transport types out of the public declaration graph.
export const azAdapter: StoreAdapter = azure;
export const gsAdapter: StoreAdapter = google;
export const vercelBlobAdapter: StoreAdapter = vercel;
export {
  DEFAULT_BULK_CONCURRENCY,
  getFiles,
  hasMany,
  putFiles,
  removeMany,
  runMany,
} from "./blob-store-bulk.ts";
export type {
  BulkInputs,
  BulkOptions,
  BulkResult,
  BulkWorkOptions,
  FileTarget,
  HashInput,
  PutFilesOptions,
  RemoveManyOptions,
  RemoveTarget,
} from "./blob-store-bulk.ts";
export { fileAdapter } from "./blob-store-file.ts";
export { httpsAdapter } from "./blob-store-https.ts";
export { memoryAdapter } from "./blob-store-memory.ts";
export { createCacheAdapter } from "./blob-store-cache.ts";
export type { CacheStoreOptions } from "./blob-store-cache.ts";
export { createFallbackAdapter } from "./blob-store-combine.ts";
export type { FallbackStoreOptions } from "./blob-store-combine.ts";
export { createTieredAdapter } from "./blob-store-tiered.ts";
export type { TierChoice, TieredStoreOptions } from "./blob-store-tiered.ts";
export { createR2Adapter } from "./blob-store-r2.ts";
export type { R2BucketBinding } from "./blob-store-r2.ts";
export {
  createS3Adapter,
  s3Adapter,
} from "./blob-store-s3.ts";
export { runStoreSuite, withStoreFaults } from "./blob-store-suite.ts";
export type {
  FaultCall,
  StoreSuiteCheck,
  StoreSuiteOptions,
  StoreSuiteReport,
} from "./blob-store-suite.ts";
export { SDK_PACKAGES } from "./sdk.ts";
