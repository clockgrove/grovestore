import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openBlobStore } from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { cleanPackedCli, packedCli, runPackedCli } from "./helpers/packed-cli.ts";

let root = "";
let count = 0;
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      !/^(AWS_|AZURE_)/.test(entry[0]) && entry[1] !== undefined,
  ),
);

before(async () => {
  root = await tempDir("cli-mcp");
});
after(async () => {
  await cleanup(root);
  await cleanPackedCli();
});

async function newStore(...texts: string[]) {
  const dir = join(root, `store${count++}`);
  await mkdir(dir);
  const uri = pathToFileURL(dir).href;
  const store = await openBlobStore(uri);
  const hashes: string[] = [];
  for (const text of texts) hashes.push(await store.put(text));
  return { uri, hashes };
}

async function connect(uri: string, flags: string[] = [], extraEnv: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [await packedCli(), "mcp", uri, ...flags],
    env: { ...env, ...extraEnv },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

type Content = { type: string; text: string }[];
const textOf = (result: unknown) =>
  ((result as { content: Content }).content[0] as { text: string }).text;

describe("grovestore mcp", () => {
  it("serves only the read tools by default", async () => {
    const { uri, hashes } = await newStore("hello mcp");
    const { client } = await connect(uri);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [
        "check_blob",
        "list_blobs",
        "read_blob",
        "read_range",
      ]);
      for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);
      const read = await client.callTool({ name: "read_blob", arguments: { hash: hashes[0] } });
      assert.equal(JSON.parse(textOf(read)).text, "hello mcp");
      const check = await client.callTool({ name: "check_blob", arguments: { hash: hashes[0] } });
      assert.equal(JSON.parse(textOf(check)).exists, true);
      const list = await client.callTool({ name: "list_blobs", arguments: {} });
      assert.deepEqual(JSON.parse(textOf(list)).hashes, hashes);
    } finally {
      await client.close();
    }
  });

  it("adds the change tools only with their flags", async () => {
    const { uri } = await newStore();
    const { client } = await connect(uri, ["--allow-put", "--allow-remove"]);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      for (const name of ["put_text", "put_bytes", "remove_blob"]) assert.ok(names.includes(name));
      assert.ok(!names.includes("share_blob"));
      const text = await client.callTool({ name: "put_text", arguments: { text: "abc" } });
      const { hash } = JSON.parse(textOf(text));
      const bytes = await client.callTool({
        name: "put_bytes",
        arguments: { base64: Buffer.from("xyz").toString("base64") },
      });
      assert.equal(JSON.parse(textOf(bytes)).size, 3);
      const removed = await client.callTool({ name: "remove_blob", arguments: { hash } });
      assert.equal(JSON.parse(textOf(removed)).removed, true);
      const gone = await client.callTool({ name: "check_blob", arguments: { hash } });
      assert.equal(JSON.parse(textOf(gone)).exists, false);
    } finally {
      await client.close();
    }
  });

  it("limits the size of what it answers", async () => {
    const { uri, hashes } = await newStore("x".repeat(5000));
    const { client } = await connect(uri, ["--max-output-bytes", "256"]);
    try {
      const read = await client.callTool({ name: "read_blob", arguments: { hash: hashes[0] } });
      const body = JSON.parse(textOf(read));
      assert.equal(body.truncated, true);
      assert.ok(body.text.length <= 256);
      assert.ok(textOf(read).length < 256 + 1024);
    } finally {
      await client.close();
    }
  });

  it("keeps credentials out of results and logs", async () => {
    const secret = "SENTINEL-secret-key-1a2b3c";
    const token = "SENTINEL-session-token-4d5e6f";
    const sentinels = {
      AWS_ACCESS_KEY_ID: "AKIDTEST",
      AWS_SECRET_ACCESS_KEY: secret,
      AWS_SESSION_TOKEN: token,
    };
    const uri = "s3://bucket/prefix?region=us-east-1&endpoint=http://127.0.0.1:9";
    const hash = "0".repeat(64);
    let seen = "";
    let stderr: string;
    try {
      const connected = await connect(uri, [], sentinels);
      try {
        for (const name of ["check_blob", "read_blob"]) {
          const result = await connected.client.callTool({ name, arguments: { hash } });
          seen += textOf(result);
        }
      } finally {
        await connected.client.close();
        stderr = connected.stderr();
      }
    } catch {
      const failed = await runPackedCli(["mcp", uri], { env: { ...env, ...sentinels } });
      assert.notEqual(failed.code, 0);
      stderr = failed.stderr;
    }
    for (const text of [seen, stderr]) {
      assert.ok(!text.includes(secret) && !text.includes(token));
    }
  });

  it("redacts a credential that a tool result would carry", async () => {
    const secret = "SENTINEL-secret-key-1a2b3c";
    const { uri, hashes } = await newStore(`the key is ${secret}`);
    const { client, stderr } = await connect(uri, [], { AWS_SECRET_ACCESS_KEY: secret });
    try {
      const read = await client.callTool({ name: "read_blob", arguments: { hash: hashes[0] } });
      assert.equal(JSON.parse(textOf(read)).text, "the key is [redacted]");
    } finally {
      await client.close();
    }
    assert.ok(!stderr().includes(secret));
  });

  it("refuses bad arguments with the usage", async () => {
    const result = await runPackedCli(["mcp"], { env });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /grovestore mcp <store-uri>/);
    const flag = await runPackedCli(["mcp", "file:///x", "--nope"], { env });
    assert.equal(flag.code, 2);
    const { uri } = await newStore();
    const small = await runPackedCli(["mcp", uri, "--max-output-bytes", "100"], { env });
    assert.equal(small.code, 2);
    assert.match(small.stderr, /maxOutputBytes/);
  });
});
