import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type BackendShareOptions,
  openBlobStore,
  type StoreBackend,
  StoreError,
} from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";

const hash = sha256Hex(new Uint8Array([1, 2, 3]));

async function open(responseHeaders: boolean) {
  const calls: BackendShareOptions[] = [];
  const backend: StoreBackend = {
    async describe() {
      return { identity: "tester", auth: "none" };
    },
    async get() {
      throw new StoreError("not_found", "absent");
    },
    async has() {
      return true;
    },
    async share(_hash, options) {
      calls.push(options);
      return {
        url: "https://example.test/x",
        expiresAt: new Date(0),
        expiresInS: options.expiresInS,
      };
    },
    ...(responseHeaders ? { shareResponseHeaders: true } : {}),
  };
  const store = await openBlobStore("mem://x", {
    adapters: [{ scheme: "mem", open: () => backend }],
  });
  const share = (options: object) => store.share?.(hash, { expiresInS: 60, ...options } as never);
  return { calls, share };
}

const invalid = (option: string) => (e: unknown) =>
  e instanceof StoreError && e.kind === "invalid_input" && e.details?.option === option;

describe("share options", () => {
  it("rejects an unknown option without calling the backend", async () => {
    const { calls, share } = await open(true);
    await assert.rejects(async () => share({ bogus: true }), invalid("bogus"));
    assert.equal(calls.length, 0);
  });

  it("rejects malformed values", async () => {
    const { calls, share } = await open(true);
    const cases: [string, unknown[]][] = [
      ["contentType", ["", "text", "text/plain\r\nX: y", "a b/c", 5, "text/plain;", 'a/b; c="d']],
      ["fileName", ["", 7, "\uD800"]],
      ["disposition", ["download", ""]],
    ];
    for (const [option, values] of cases) {
      for (const value of values) {
        await assert.rejects(
          async () => share({ [option]: value }),
          invalid(option),
          `${option} ${String(value)}`,
        );
      }
    }
    assert.equal(calls.length, 0);
  });

  it("passes no response options on a plain call", async () => {
    const { calls, share } = await open(true);
    await share({});
    await share({ contentType: undefined, fileName: undefined, disposition: undefined });
    for (const call of calls) {
      assert.deepEqual(
        Object.keys(call).filter((k) => k !== "signal"),
        ["expiresInS"],
      );
    }
    assert.equal(calls.length, 2);
  });

  it("encodes the file name safely", async () => {
    const { calls, share } = await open(true);
    const disposition = async (options: object) => {
      await share(options);
      return calls.at(-1)?.contentDisposition;
    };
    assert.equal(
      await disposition({ fileName: 'report "final".pdf' }),
      `attachment; filename="report _final_.pdf"; filename*=UTF-8''report%20%22final%22.pdf`,
    );
    const lines = await disposition({ fileName: "a\r\nb" });
    assert.equal(lines, `attachment; filename="a__b"; filename*=UTF-8''a%0D%0Ab`);
    assert.doesNotMatch(lines ?? "", /[\r\n]/);
    assert.equal(
      await disposition({ fileName: "café ü.png" }),
      `attachment; filename="caf_ _.png"; filename*=UTF-8''caf%C3%A9%20%C3%BC.png`,
    );
    assert.equal(
      await disposition({ fileName: "a😀b" }),
      `attachment; filename="a_b"; filename*=UTF-8''a%F0%9F%98%80b`,
    );
    assert.equal(
      await disposition({ fileName: "a'()*!\\%b" }),
      `attachment; filename="a'()*!__b"; filename*=UTF-8''a%27%28%29%2A%21%5C%25b`,
    );
    assert.equal(
      await disposition({ fileName: "x.txt", disposition: "inline" }),
      `inline; filename="x.txt"; filename*=UTF-8''x.txt`,
    );
    assert.equal(await disposition({ disposition: "inline" }), "inline");
    assert.equal(await disposition({ disposition: "attachment" }), "attachment");
    assert.equal(await disposition({ contentType: "image/png" }), undefined);
  });

  it("passes a content type with a quoted parameter through", async () => {
    const { calls, share } = await open(true);
    const contentType = 'text/plain; charset="utf-8"; x=\'a\'; q="a\\"b"';
    await share({ contentType });
    assert.equal(calls[0]?.contentType, contentType);
    assert.equal(calls[0]?.contentDisposition, undefined);
  });

  it("refuses response options when the backend cannot sign them", async () => {
    const { calls, share } = await open(false);
    for (const [option, value] of [
      ["contentType", "image/png"],
      ["fileName", "a.png"],
      ["disposition", "inline"],
    ]) {
      await assert.rejects(
        async () => share({ [option as string]: value }),
        (e: unknown) =>
          e instanceof StoreError && e.kind === "unsupported" && e.details?.option === option,
      );
    }
    assert.equal(calls.length, 0);
    await share({});
    assert.equal(calls.length, 1);
  });
});
