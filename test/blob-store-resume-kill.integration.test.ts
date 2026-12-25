import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { createS3Stub, type S3Stub } from "./helpers/s3-stub.ts";

const MIB = 1024 * 1024;
const ID = "AKIASTUBKEYID0123456";
const SECRET = "stub/Secret+Key/0123456789";
const CHILD = join(import.meta.dirname, "helpers", "resume-child.ts");

interface Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  lines: Record<string, unknown>[];
  stderr: string;
}

function run(env: Record<string, string>, onSpawn?: (child: ChildProcess) => void): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    onSpawn?.(child);
    let out = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const lines = out
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      resolve({ code, signal, lines, stderr });
    });
  });
}

// Serves the stub over HTTP; `beforeReply` may stop a reply from being sent.
async function serve(stub: S3Stub, beforeReply: (operation: string) => boolean) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const query: Record<string, string> = {};
    for (const [name, value] of url.searchParams) query[name] = value;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers))
      headers[name] = [value].flat().join(",");
    const { response } = await stub.handle({
      method: req.method ?? "GET",
      hostname: "127.0.0.1",
      path: url.pathname,
      query,
      headers,
      body: req,
    });
    const operation = stub.requests.at(-1)?.operation ?? "";
    if (!beforeReply(operation)) return;
    res.writeHead(response.statusCode, response.headers);
    for await (const chunk of response.body) res.write(chunk);
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((done) => server.close(() => done()));
    },
  };
}

test("a process killed part way is continued by the next, which sends only the missing parts", async () => {
  const dir = await tempDir("resume-kill");
  const stub = createS3Stub("aws", { keys: { [ID]: SECRET } });
  let child: ChildProcess | undefined;
  let answered = 0;
  const bridge = await serve(stub, (operation) => {
    if (operation !== "UploadPart") return true;
    answered++;
    if (answered !== 2) return true;
    child?.kill("SIGKILL");
    return false;
  });
  try {
    const bytes = randomBytes(16 * MIB);
    const path = join(dir, "file.bin");
    await writeFile(path, bytes);
    const expected = createHash("sha256").update(bytes).digest("hex");
    const env = {
      STORE_ENDPOINT: bridge.endpoint,
      STORE_PATH: path,
      STORE_KEY_ID: ID,
      STORE_KEY_SECRET: SECRET,
    };

    const first = await run(env, (c) => {
      child = c;
    });
    assert.equal(first.signal, "SIGKILL", first.stderr);
    const token = first.lines.find((line) => "token" in line)?.token;
    assert.equal(typeof token, "string");
    assert.equal(stub.objects.size, 0);
    assert.ok(!first.lines.some((line) => "hash" in line));

    const upload = [...stub.uploads.values()][0];
    assert.ok(upload);
    const stored = [...upload.parts.keys()].sort((a, b) => a - b);
    const all = [1, 2, 3, 4];
    const missing = all.filter((n) => !stored.includes(n));
    assert.ok(stored.length >= 1 && missing.length > 0 && missing.length < all.length);

    stub.requests.length = 0;
    const second = await run({ ...env, STORE_RESUME: token as string });
    assert.equal(second.code, 0, second.stderr);
    const done = second.lines.find((line) => "hash" in line);
    assert.equal(done?.hash, expected);
    assert.equal(done?.bytes, bytes.length);

    const sent = stub.calls("UploadPart").map((r) => Number(r.query.partNumber));
    assert.deepEqual(
      sent.sort((a, b) => a - b),
      missing,
    );
    assert.equal(stub.calls("CreateMultipartUpload").length, 0);
    const object = [...stub.objects.values()][0];
    assert.equal(stub.objects.size, 1);
    assert.equal(
      createHash("sha256")
        .update(object?.bytes ?? "")
        .digest("hex"),
      expected,
    );
  } finally {
    await bridge.close();
    await cleanup(dir);
  }
});
