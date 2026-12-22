import { azAdapter } from "./blob-store-az.ts";
import { usePlatform } from "./blob-store-core.ts";
import { fileAdapter } from "./blob-store-file.ts";
import { gsAdapter } from "./blob-store-gs.ts";
import { httpsAdapter } from "./blob-store-https.ts";
import { localFiles } from "./blob-store-local.ts";
import { memoryAdapter } from "./blob-store-memory.ts";
import { s3Adapter } from "./blob-store-s3.ts";
import { vercelBlobAdapter } from "./blob-store-vercel.ts";

export * from "./blob-store-core.ts";

usePlatform({
  adapters: () => [
    azAdapter,
    fileAdapter,
    gsAdapter,
    httpsAdapter,
    memoryAdapter,
    s3Adapter,
    vercelBlobAdapter,
  ],
  files: localFiles,
});
