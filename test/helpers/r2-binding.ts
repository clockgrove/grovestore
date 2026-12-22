import type { TestContext } from "node:test";
import { Miniflare } from "miniflare";
import type { R2BucketBinding } from "../../src/blob-store-r2.ts";

/** An empty R2 bucket binding served by Miniflare, closed when the test ends. */
export async function r2Binding(t: TestContext): Promise<R2BucketBinding> {
  const mf = new Miniflare({
    telemetry: { enabled: false },
    cf: false,
    workers: [
      {
        config: {
          name: "r2-binding",
          compatibilityDate: "2026-01-01",
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": {
                type: "esm",
                contents: "export default {fetch(){return new Response('')}}",
              },
            },
          },
          env: { BUCKET: { type: "r2" } },
        },
      },
    ],
  });
  t.after(() => mf.dispose());
  return (await mf.getR2Bucket("BUCKET")) as unknown as R2BucketBinding;
}
