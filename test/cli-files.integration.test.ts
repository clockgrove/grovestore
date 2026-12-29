import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { cleanPackedCli, runPackedCli } from "./helpers/packed-cli.ts";

let root = "";
let count = 0;
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(AWS_|AZURE_)/.test(name)),
);

before(async () => {
  root = await tempDir("cli-files");
});
after(async () => {
  await cleanup(root);
  await cleanPackedCli();
});

async function newStore() {
  const dir = join(root, `store${count++}`);
  await mkdir(dir);
  return { dir, uri: pathToFileURL(dir).href };
}

const run = (args: string[], input?: Buffer | string) => runPackedCli(args, { input, env });
const lines = (out: Buffer) => out.toString("utf8").split("\n").filter(Boolean);
const json = (out: Buffer) => lines(out).map((line) => JSON.parse(line));

async function put(uri: string, name: string, body: string | Buffer) {
  const result = await run(["put", uri, name, "--json"], body);
  assert.equal(result.code, 0, result.stderr);
  return json(result.stdout)[0].id as string;
}

describe("grovestore file commands", () => {
  it("puts from stdin and a path, and gets byte for byte", async () => {
    const { uri, dir } = await newStore();
    const binary = randomBytes(100_000);
    const id = await put(uri, "bin/blob", binary);
    const got = await run(["get", uri, "bin/blob"]);
    assert.equal(got.code, 0);
    assert.ok(got.stdout.equals(binary));
    assert.ok((await run(["get", uri, id, "-"])).stdout.equals(binary));
    const source = join(dir, "..", `source${count}.txt`);
    await writeFile(source, "from a path");
    const put2 = await run(["put", uri, "docs/a.txt", source, "--type", "text/plain"]);
    assert.equal(put2.code, 0, put2.stderr);
    assert.match(
      lines(put2.stdout)[0] as string,
      /^[0-9a-z]{9}-[0-9a-z]{16}\/docs\/a\.txt\t11\t\S+\tdocs\/a\.txt$/,
    );
    const out = join(root, `out${count}`);
    assert.equal((await run(["get", uri, "docs/a.txt", out])).code, 0);
    assert.equal(await readFile(out, "utf8"), "from a path");
    const stat = json((await run(["stat", uri, "docs/a.txt", "--json"])).stdout)[0];
    assert.equal(stat.contentType, "text/plain");
  });

  it("lists, finds and prints JSON lines", async () => {
    const { uri } = await newStore();
    await put(uri, "photos/a.txt", "a");
    await put(uri, "photos/b.txt", "bb");
    await put(uri, "docs/c.md", "ccc");
    assert.equal(lines((await run(["ls", uri])).stdout).length, 3);
    const some = lines((await run(["ls", uri, "photos/"])).stdout);
    assert.equal(some.length, 2);
    assert.ok(some.every((line) => line.split("\t")[3]?.startsWith("photos/")));
    const found = json((await run(["find", uri, "**/*.md", "--json"])).stdout);
    assert.deepEqual(
      found.map((entry) => entry.name),
      ["docs/c.md"],
    );
    assert.equal(typeof found[0].storedAt, "string");
    assert.equal(found[0].size, 3);
  });

  it("copies and moves, moving only with --yes", async () => {
    const { uri } = await newStore();
    const id = await put(uri, "one", "payload");
    assert.equal((await run(["cp", uri, "one", "two"])).code, 0);
    assert.equal(lines((await run(["ls", uri])).stdout).length, 2);
    const shown = await run(["mv", uri, id, "three", "--json"]);
    assert.equal(shown.code, 5);
    assert.deepEqual(json(shown.stdout)[0], { action: "would move", id, name: "one", to: "three" });
    assert.equal(lines((await run(["ls", uri])).stdout).length, 2);
    assert.equal((await run(["mv", uri, id, "three", "--yes"])).code, 0);
    const names = lines((await run(["ls", uri])).stdout).map((line) => line.split("\t")[3]);
    assert.deepEqual(names.sort(), ["three", "two"]);
    assert.equal((await run(["get", uri, "three"])).stdout.toString(), "payload");
  });

  it("keeps a file's expiry when it is copied or moved", async () => {
    const { uri } = await newStore();
    const stored = await run(["put", uri, "exp", "-", "--expires", "2030-01-01", "--json"], "e");
    assert.equal(stored.code, 0, stored.stderr);
    const expiresAt = json(stored.stdout)[0].expiresAt;
    assert.equal(expiresAt, "2030-01-01T00:00:00.000Z");
    const copied = await run(["cp", uri, "exp", "exp2", "--json"]);
    assert.equal(json(copied.stdout)[0].expiresAt, expiresAt);
    const moved = await run(["mv", uri, "exp", "exp3", "--yes", "--json"]);
    assert.equal(json(moved.stdout)[0].expiresAt, expiresAt);
  });

  it("removes only with --yes", async () => {
    const { uri } = await newStore();
    const id = await put(uri, "gone", "x");
    const shown = await run(["rm", uri, "gone"]);
    assert.equal(shown.code, 5);
    assert.match(shown.stdout.toString(), /would remove/);
    assert.equal((await run(["stat", uri, id])).code, 0);
    const done = await run(["rm", uri, id, "--yes", "--json"]);
    assert.equal(done.code, 0);
    assert.deepEqual(json(done.stdout)[0], { removed: true, id });
    assert.equal((await run(["stat", uri, id])).code, 3);
  });

  it("lists every file of a shared name and changes nothing", async () => {
    const { uri } = await newStore();
    const first = await put(uri, "same", "1");
    const second = await put(uri, "same", "2");
    for (const args of [
      ["get", uri, "same"],
      ["stat", uri, "same"],
      ["rm", uri, "same", "--yes"],
    ]) {
      const result = await run(args);
      assert.equal(result.code, 4, args[0]);
      const text = result.stdout.toString();
      assert.ok(text.includes(first) && text.includes(second));
      assert.match(result.stderr, /grovestore: 2 files share the name "same"; pass an id/);
    }
    const replace = await run(["put", uri, "same", "--replace"], "3");
    assert.equal(replace.code, 4);
    assert.equal(lines((await run(["ls", uri])).stdout).length, 2);
  });

  it("replaces a single entry with --replace", async () => {
    const { uri } = await newStore();
    await put(uri, "n", "old");
    assert.equal((await run(["put", uri, "n", "--replace"], "new")).code, 0);
    assert.equal(lines((await run(["ls", uri])).stdout).length, 1);
    assert.equal((await run(["get", uri, "n"])).stdout.toString(), "new");
  });

  it("exits 3 for a missing name and 2 for usage errors", async () => {
    const { uri } = await newStore();
    const missing = await run(["get", uri, "nothing"]);
    assert.equal(missing.code, 3);
    assert.match(missing.stderr, /^grovestore: not_found: /);
    assert.equal((await run(["stat", uri])).code, 2);
    assert.equal((await run(["ls", uri, "--bogus"])).code, 2);
    assert.equal((await run([])).code, 2);
    assert.equal((await run(["lfs", "bogus"])).code, 2);
    const help = await run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(
      help.stdout.toString(),
      /grovestore lfs agent <store-uri> {3}the transfer agent Git LFS runs/,
    );
    assert.match(help.stdout.toString(), /grovestore mcp <store-uri>/);
  });

  it("syncs, and shows a mirror that would remove before doing it", async () => {
    const source = await newStore();
    const target = await newStore();
    await put(source.uri, "kept", "k");
    await put(target.uri, "extra", "e");
    const copied = await run(["sync", source.uri, target.uri]);
    assert.equal(copied.code, 0, copied.stderr);
    assert.equal(lines((await run(["ls", target.uri])).stdout).length, 2);
    const shown = await run(["sync", source.uri, target.uri, "--mirror", "--json"]);
    assert.equal(shown.code, 5);
    assert.equal(json(shown.stdout)[0].dryRun, true);
    assert.equal(lines((await run(["ls", target.uri])).stdout).length, 2);
    const done = await run(["sync", source.uri, target.uri, "--mirror", "--yes"]);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(lines((await run(["ls", target.uri])).stdout).length, 1);
  });

  it("copies nothing on a mirror without --yes, even one that only copies", async () => {
    const source = await newStore();
    const target = await newStore();
    await put(source.uri, "a", "a");
    const shown = await run(["sync", source.uri, target.uri, "--mirror"]);
    assert.equal(shown.code, 5, shown.stderr);
    assert.match(shown.stderr, /nothing was changed/);
    assert.equal(lines((await run(["ls", target.uri])).stdout).length, 0);
    assert.equal((await run(["sync", source.uri, target.uri, "--mirror", "--yes"])).code, 0);
    assert.equal(lines((await run(["ls", target.uri])).stdout).length, 1);
    assert.equal((await run(["sync", source.uri, target.uri, "--mirror"])).code, 0);
  });

  it("imports a plain file beside the store's own", async () => {
    const { uri, dir } = await newStore();
    await put(uri, "own", "x");
    await mkdir(join(dir, "inbox"));
    await writeFile(join(dir, "inbox", "plain.txt"), "plain");
    const planned = json((await run(["import", uri, "inbox/", "--dry-run", "--json"])).stdout);
    assert.equal(planned[0].kind, "planned");
    const done = await run(["import", uri, "inbox/"]);
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout.toString(), /^imported\tinbox\/plain\.txt\t/);
    assert.equal((await run(["get", uri, "inbox/plain.txt"])).stdout.toString(), "plain");
  });

  it("a bounded sweep with --yes preserves earlier names", async () => {
    const { uri } = await newStore();
    for (const name of ["abc", "hello"]) {
      const stored = await run(["put", uri, name, "-", "--expires", "1970-01-01"], name);
      assert.equal(stored.code, 0, stored.stderr);
    }
    const result = await run(["sweep", uri, "--from", "c", "--after", "0".repeat(64), "--yes"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.length, 0);
    assert.equal(result.stderr, "");
    const found = await run(["find", uri, "*", "--json"]);
    assert.equal(found.code, 0, found.stderr);
    assert.deepEqual(
      json(found.stdout)
        .map((entry) => entry.name)
        .sort(),
      ["abc", "hello"],
    );
  });

  it("reports a sweep and removes only with --yes", async () => {
    const { uri, dir } = await newStore();
    const id = await put(uri, "doomed", "unused soon");
    assert.equal((await run(["rm", uri, id, "--yes"])).code, 0);
    const report = await run(["sweep", uri, "--keep-written-within-ms", "0", "--json"]);
    assert.equal(report.code, 5, report.stderr);
    const finding = json(report.stdout)[0];
    assert.equal(finding.kind, "unused");
    assert.equal(finding.deleted, false);
    const before = await readdir(dir, { recursive: true });
    const done = await run(["sweep", uri, "--keep-written-within-ms", "0", "--yes", "--json"]);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(json(done.stdout)[0].deleted, true);
    assert.ok((await readdir(dir, { recursive: true })).length < before.length);
    assert.equal((await run(["sweep", uri, "--keep-written-within-ms", "0"])).code, 0);
  });

  it("shares as the store allows", async () => {
    const { uri } = await newStore();
    await put(uri, "shared", "s");
    const result = await run(["share", uri, "shared"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^grovestore: unsupported: /);
  });

  it("keeps credentials out of output", async () => {
    const secret = "SENTINEL-secret-key-1a2b3c";
    const token = "SENTINEL-session-token-4d5e6f";
    const result = await runPackedCli(
      ["ls", "s3://bucket/prefix?region=us-east-1&endpoint=http://127.0.0.1:9"],
      {
        env: {
          ...env,
          AWS_ACCESS_KEY_ID: "AKIDTEST",
          AWS_SECRET_ACCESS_KEY: secret,
          AWS_SESSION_TOKEN: token,
        },
      },
    );
    assert.equal(result.code, 1);
    for (const text of [result.stdout.toString(), result.stderr]) {
      assert.ok(!text.includes(secret) && !text.includes(token));
    }
    const echoed = await runPackedCli(["stat", `s3://user:${secret}@bucket/p`, "x"], {
      env: { ...env, AWS_SECRET_ACCESS_KEY: secret },
    });
    assert.ok(!echoed.stderr.includes(secret));
  });

  it("redacts a credential that a name or an error would echo", async () => {
    const secret = "SENTINEL-secret-key-1a2b3c";
    const token = "SENTINEL-session-token-4d5e6f";
    const withSecrets = { ...env, AWS_SECRET_ACCESS_KEY: secret, AWS_SESSION_TOKEN: token };
    const { uri } = await newStore();
    const stored = await runPackedCli(["put", uri, `notes-${secret}`, "-"], {
      input: "x",
      env: withSecrets,
    });
    assert.equal(stored.code, 0, stored.stderr);
    assert.match(stored.stdout.toString(), /\tnotes-\[redacted\]/);
    const listed = await runPackedCli(["ls", uri, "--json"], { env: withSecrets });
    assert.equal(json(listed.stdout)[0].name, "notes-[redacted]");
    assert.ok(!listed.stdout.toString().includes(secret));
    const missing = await runPackedCli(["stat", uri, `missing-${token}`], { env: withSecrets });
    assert.equal(missing.code, 3);
    assert.match(missing.stderr, /missing-\[redacted\]/);
    assert.ok(!missing.stderr.includes(token));
  });

  it("refuses a share link that would carry a session token, wherever the keys came from", async () => {
    const { refuseCredentialLink } = await import("../src/cli-common.ts");
    const link = "https://b.s3.amazonaws.com/k?X-Amz-Security-Token=FwoG&X-Amz-Signature=abc";
    assert.throws(() => refuseCredentialLink(link), /would carry a credential/);
    refuseCredentialLink("https://b.s3.amazonaws.com/k?X-Amz-Signature=abc");
  });
});
