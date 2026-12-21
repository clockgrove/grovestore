/** GroveStore: content-addressed media storage for any app. */
export {
  isStoreError,
  openBlobStore,
  STORE_ERROR_KINDS,
  STORE_OPERATIONS,
  StoreError,
  StoreRegistry,
} from "./blob-store.ts";
export type {
  AdapterContext,
  AuthKind,
  BlobStore,
  CredentialAnswer,
  CredentialKind,
  CredentialRequest,
  CredentialSource,
  LearnedBy,
  OpenBlobStoreOptions,
  OperationReport,
  OperationState,
  PutStreamOptions,
  RemoveCondition,
  RemoveResult,
  SharedLink,
  ShareOptions,
  StoreAdapter,
  StoreBackend,
  StoreDescription,
  StoreEntry,
  StoreErrorKind,
  StoreOperation,
  StoreRegistryOptions,
  StreamSource,
  Versioning,
  WriteIdentity,
} from "./blob-store.ts";
export { fileAdapter } from "./blob-store-file.ts";
export { httpsAdapter } from "./blob-store-https.ts";
export {
  createS3Adapter,
  S3_SDK_PACKAGES,
  S3_SDK_VERSION,
  s3Adapter,
} from "./blob-store-s3.ts";
export { runStoreSuite, withStoreFaults } from "./blob-store-suite.ts";
export type {
  FaultCall,
  StoreSuiteCheck,
  StoreSuiteOptions,
  StoreSuiteReport,
} from "./blob-store-suite.ts";
