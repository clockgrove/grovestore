import { StoreRegistry } from "../../src/blob-store.ts";
import { createS3Adapter } from "../../src/blob-store-s3.ts";

// A process that uploads one file to an s3 store and prints what it learns as JSON lines.
const { STORE_ENDPOINT, STORE_PATH, STORE_KEY_ID, STORE_KEY_SECRET, STORE_RESUME } = process.env;
const say = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);

const store = await new StoreRegistry({ builtIns: false })
  .registerAdapter(createS3Adapter())
  .registerCredentialSource({
    name: "keys",
    resolve: async () => ({
      kind: "key",
      id: STORE_KEY_ID ?? "",
      secret: STORE_KEY_SECRET ?? "",
    }),
  })
  .open(`s3://bucket/pre/fix?endpoint=${STORE_ENDPOINT}&forcePathStyle=true&region=us-east-1`);

let bytes = 0;
const hash = await store.putFile(STORE_PATH ?? "", {
  partSize: 5 * 1024 * 1024,
  ...(STORE_RESUME ? { resume: STORE_RESUME } : {}),
  onResumeToken: (token) => say({ token }),
  onProgress: (progress) => {
    bytes = progress.bytes;
  },
});
say({ hash, bytes });
