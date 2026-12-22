import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { environmentCredentials } from "../src/lfs-agent.ts";
import { versionManagerOf } from "../src/lfs-setup.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const cli = resolve(import.meta.dirname, "../src/cli.ts");
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

let root = "";
let env: NodeJS.ProcessEnv = {};
let count = 0;

before(async () => {
  root = await tempDir("lfs");
  // Only these tests' own Git settings, and no credential of the machine that runs them.
  const kept = Object.entries(process.env).filter(([name]) => !/^(GIT_|AWS_)/.test(name));
  env = {
    ...Object.fromEntries(kept),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
  };
  await writeFile(
    join(root, "gitconfig"),
    "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n",
  );
  await ok(root, "git", "lfs", "install", "--skip-repo");
});
after(() => cleanup(root));

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

function exec(cwd: string, cmd: string, ...args: string[]): Promise<Result> {
  return new Promise((done) => {
    execFile(cmd, args, { cwd, env, timeout: 120_000 }, (error, stdout, stderr) => {
      done({ code: error ? Number(error.code) || 1 : 0, stdout, stderr });
    });
  });
}

async function ok(cwd: string, cmd: string, ...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await exec(cwd, cmd, ...args);
  assert.equal(code, 0, `${cmd} ${args.join(" ")}: ${stdout}${stderr}`);
  return stdout;
}

const grove = (cwd: string, ...args: string[]) => exec(cwd, process.execPath, cli, ...args);

/** A repository with one LFS file, pushed through the agent to a `file` store. The folder's name
 * has a space and a quote, which the saved command line must survive. */
async function pushed(options: { setup?: boolean } = {}) {
  const dir = join(root, `it's case ${count++}`);
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  const storeDir = join(dir, "store");
  await mkdir(work, { recursive: true });
  await ok(dir, "git", "init", "--bare", remote);
  await ok(work, "git", "init");
  await ok(work, "git", "remote", "add", "origin", remote);
  await ok(work, "git", "lfs", "track", "*.bin");
  const uri = pathToFileURL(storeDir).href;
  if (options.setup ?? true) await ok(work, process.execPath, cli, "lfs", "setup", uri);
  const bytes = randomBytes(300_000);
  await writeFile(join(work, "a.bin"), bytes);
  await ok(work, "git", "add", ".");
  await ok(work, "git", "commit", "-m", "media");
  await ok(work, "git", "push", "origin", "main");
  const clone = async (storeUri = uri) => {
    const target = join(dir, "clone");
    await ok(dir, "git", "clone", "--no-checkout", remote, target);
    await ok(target, process.execPath, cli, "lfs", "setup", storeUri);
    return target;
  };
  return { dir, remote, work, storeDir, uri, bytes, hash: sha256(bytes), clone };
}

/** Checks out with the pointer files in place of the media, for `git lfs pull` to replace. */
async function checkoutPointers(cwd: string): Promise<void> {
  env.GIT_LFS_SKIP_SMUDGE = "1";
  try {
    await ok(cwd, "git", "checkout", "main");
  } finally {
    delete env.GIT_LFS_SKIP_SMUDGE;
  }
}

const pointers = (cwd: string) =>
  Promise.all(["a.bin", ".gitattributes"].map((f) => ok(cwd, "git", "show", `HEAD:${f}`)));

test("git push stores LFS objects and a fresh clone pulls the same bytes", async () => {
  const { remote, storeDir, bytes, hash, clone } = await pushed();
  assert.deepEqual(await readdir(join(storeDir, "sha256")), [hash]);
  assert.equal(existsSync(join(remote, "lfs")), false, "the host holds no media");

  const target = await clone();
  await checkoutPointers(target);
  assert.match(await readFile(join(target, "a.bin"), "utf8"), /^version https:\/\/git-lfs/);
  await ok(target, "git", "lfs", "pull");
  assert.deepEqual(await readFile(join(target, "a.bin")), bytes);
  assert.deepEqual(
    (await readdir(join(target, ".git", "lfs", "tmp"))).filter((n) => n.startsWith("grovestore-")),
    [],
  );
});

test("a checkout after setup downloads through the agent", async () => {
  const { bytes, clone } = await pushed();
  const target = await clone();
  await ok(target, "git", "checkout", "main");
  assert.deepEqual(await readFile(join(target, "a.bin")), bytes);
});

test("pointers and .gitattributes match a repository on the host's LFS", async () => {
  const ours = await pushed();
  const host = await pushed({ setup: false });
  assert.ok(existsSync(join(host.remote, "lfs", "objects")));
  await writeFile(join(host.work, "a.bin"), ours.bytes);
  await ok(host.work, "git", "commit", "-am", "same media");
  assert.deepEqual(await pointers(ours.work), await pointers(host.work));
});

test("a corrupted object fails the pull and leaves the pointer", async () => {
  const { storeDir, hash, clone } = await pushed();
  await writeFile(join(storeDir, "sha256", hash), randomBytes(300_000));
  const target = await clone();
  await checkoutPointers(target);
  const { code, stdout, stderr } = await exec(target, "git", "lfs", "pull");
  assert.notEqual(code, 0);
  assert.match(stdout + stderr, /hash_mismatch/);
  assert.match(await readFile(join(target, "a.bin"), "utf8"), /^version https:\/\/git-lfs/);
});

/** Runs the agent on a conversation and returns what it answered. */
function converse(uri: string, requests: object[], cwd: string, extra: NodeJS.ProcessEnv = {}) {
  return new Promise<Record<string, unknown>[]>((done, fail) => {
    const child = spawn(process.execPath, [cli, "lfs", "agent", uri], {
      cwd,
      env: { ...env, ...extra },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", fail);
    child.on("close", () =>
      done(
        out
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ),
    );
    child.stdin.end(requests.map((r) => `${JSON.stringify(r)}\n`).join(""));
  });
}

/** An HTTP bucket stand-in that answers every read with one status. */
async function refusing(status: number, run: (endpoint: string) => Promise<void>) {
  const server = createServer((_, response) => response.writeHead(status).end());
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const keys = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret-example" };

test("a forbidden download says so and a missing one says not_found", async () => {
  const { work } = await pushed();
  const oid = "0".repeat(64);
  const requests = [
    { event: "init", operation: "download" },
    { event: "download", oid, size: 1 },
    { event: "terminate" },
  ];
  for (const [status, code, kind] of [
    [403, 403, /^forbidden: /],
    [404, 404, /^not_found: /],
  ] as const) {
    await refusing(status, async (endpoint) => {
      const uri = `s3://bucket/media?endpoint=${endpoint}&forcePathStyle=true`;
      const [init, done] = await converse(uri, requests, work, keys);
      assert.deepEqual(init, {});
      const error = done?.error as { code: number; message: string };
      assert.equal(error.code, code);
      assert.match(error.message, kind);
    });
  }
});

test("a download only reads, so a read-only key is enough", async () => {
  const { work } = await pushed();
  const body = randomBytes(1000);
  const oid = sha256(body);
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url?.split("?")[0]}`);
    response.writeHead(200, { "content-length": body.length }).end(body);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const port = (server.address() as AddressInfo).port;
    const uri = `s3://bucket/media?endpoint=http://127.0.0.1:${port}&forcePathStyle=true`;
    const requests = [
      { event: "init", operation: "download" },
      { event: "download", oid, size: body.length },
      { event: "terminate" },
    ];
    const done = (await converse(uri, requests, work, keys)).at(-1);
    assert.equal(done?.error, undefined);
    assert.deepEqual(await readFile(String(done?.path)), body);
    assert.deepEqual(seen, [`GET /bucket/media/sha256/${oid}`]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a read-only store refuses new media with its own error in the push output", async () => {
  const { work } = await pushed();
  // Nothing listens on this port: the store refuses the write before any request.
  await ok(work, process.execPath, cli, "lfs", "setup", "https://127.0.0.1:9/media");
  await writeFile(join(work, "b.bin"), randomBytes(1000));
  await ok(work, "git", "add", ".");
  await ok(work, "git", "commit", "-m", "more media");
  const { code, stderr } = await exec(work, "git", "push", "origin", "main");
  assert.notEqual(code, 0);
  assert.match(stderr, /unsupported: The https store does not accept writes/);
});

test("an upload reports progress up to the full size and skips an object the store holds", async () => {
  const { dir, work, uri } = await pushed();
  const path = join(dir, "big");
  const bytes = randomBytes(5_000_000);
  await writeFile(path, bytes);
  const oid = sha256(bytes);
  const upload = { event: "upload", oid, size: bytes.length, path };
  const init = { event: "init", operation: "upload" };
  const answers = await converse(uri, [init, upload, upload], work);
  const progress = answers.filter((a) => a.event === "progress");
  assert.equal(progress.at(-1)?.bytesSoFar, bytes.length);
  assert.equal(
    progress.reduce((sum, a) => sum + Number(a.bytesSinceLast), 0),
    bytes.length,
  );
  assert.deepEqual(answers.slice(-2), [
    { event: "complete", oid },
    { event: "complete", oid },
  ]);
});

test("a large object goes both ways in flat memory", async () => {
  const { dir, work, uri } = await pushed();
  const path = join(dir, "large");
  const bytes = Buffer.alloc(200 * 1024 * 1024, 7);
  await writeFile(path, bytes);
  const item = { oid: sha256(bytes), size: bytes.length };
  // Buffers live outside V8's heap, so the peak resident size is what shows a held file.
  const hook = join(dir, "peak.mjs");
  await writeFile(
    hook,
    'import { writeFileSync } from "node:fs";\nprocess.on("exit", () => writeFileSync(process.env.PEAK_FILE, String(process.resourceUsage().maxRSS)));\n',
  );
  for (const operation of ["init", "upload", "download"]) {
    const PEAK_FILE = join(dir, `peak-${operation}`);
    const requests: object[] = [{ event: "init", operation: "download" }];
    if (operation !== "init") requests.push({ event: operation, ...item, path });
    const answers = await converse(uri, requests, work, {
      PEAK_FILE,
      NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
    });
    assert.equal(answers.at(-1)?.error, undefined);
  }
  const peak = async (name: string) => Number(await readFile(join(dir, `peak-${name}`), "utf8"));
  const idle = await peak("init");
  for (const operation of ["upload", "download"]) {
    const grownMiB = ((await peak(operation)) - idle) / 1024;
    assert.ok(grownMiB < 130, `${operation} grew ${grownMiB} MiB for a 200 MiB object`);
  }
});

test("setup prints each setting it writes, touches only the clone's config, and remove undoes it", async () => {
  const { work, uri } = await pushed({ setup: false });
  const config = () => ok(work, "git", "config", "--local", "--list");
  const globalBefore = await readFile(join(root, "gitconfig"), "utf8");
  const was = (await config()).split("\n");

  const { stdout } = await grove(work, "lfs", "setup", uri);
  const added = (await config()).split("\n").filter((line) => !was.includes(line));
  assert.equal(added.length, 3);
  assert.deepEqual(stdout.trim().split("\n").slice(1).sort(), added.sort());
  assert.equal(await readFile(join(root, "gitconfig"), "utf8"), globalBefore);

  await ok(work, process.execPath, cli, "lfs", "setup", uri); // a repeat replaces
  assert.equal((await config()).split("\n").length, was.length + 3);
  await ok(work, process.execPath, cli, "lfs", "remove");
  assert.deepEqual((await config()).split("\n"), was);
  assert.match(await ok(work, process.execPath, cli, "lfs", "remove"), /^Nothing to remove/);
});

test("setup and remove leave another transfer agent alone", async () => {
  const { work, uri } = await pushed({ setup: false });
  await ok(work, "git", "config", "lfs.standalonetransferagent", "other");
  const { code, stderr } = await grove(work, "lfs", "setup", uri);
  assert.equal(code, 1);
  assert.match(stderr, /already other/);
  await ok(work, process.execPath, cli, "lfs", "remove");
  assert.equal(await ok(work, "git", "config", "lfs.standalonetransferagent"), "other\n");
});

test("setup refuses a URI that could carry a secret and never repeats it", async () => {
  const { work } = await pushed({ setup: false });
  for (const uri of [
    "s3://id:hunter2@bucket/media",
    "s3://bucket/media?endpoint=https://id:hunter2@example.com",
    "s3://bucket/media?secret=hunter2",
    "az://account/container?sig=hunter2",
    "https://cdn.example.com/media?token=hunter2",
    "file:///srv/media#hunter2",
  ]) {
    const { code, stdout, stderr } = await grove(work, "lfs", "setup", uri);
    assert.equal(code, 1, uri);
    assert.match(stderr, /invalid_input/);
    assert.doesNotMatch(stdout + stderr, /hunter2/);
  }
  assert.doesNotMatch(await ok(work, "git", "config", "--local", "--list"), /hunter2|standalone/);
});

test("a wrong command prints the usage, and setup outside a repository fails", async () => {
  for (const args of [
    [],
    ["lfs"],
    ["lfs", "setup"],
    ["lfs", "remove", "x"],
    ["lfs", "repair", "x"],
    ["other"],
  ]) {
    const { code, stderr } = await grove(root, ...args);
    assert.equal(code, 2);
    assert.match(stderr, /^usage:/);
  }
  const { code, stderr } = await grove(root, "lfs", "setup", pathToFileURL(root).href);
  assert.equal(code, 1);
  assert.match(stderr, /not a git repository/);
});

test("repair restores a clone whose saved Node path is gone", async () => {
  const { dir, bytes, clone } = await pushed();
  const target = await clone();
  await ok(
    target,
    "git",
    "config",
    "--local",
    "lfs.customtransfer.grovestore.path",
    join(dir, "gone", "node"),
  );
  await checkoutPointers(target);
  assert.notEqual((await exec(target, "git", "lfs", "pull")).code, 0);
  assert.match(await readFile(join(target, "a.bin"), "utf8"), /^version https:\/\/git-lfs/);

  const { code, stdout } = await grove(target, "lfs", "repair");
  assert.equal(code, 0);
  assert.match(stdout, /^Wrote to this clone's Git config:/);
  await ok(target, "git", "lfs", "pull");
  assert.deepEqual(await readFile(join(target, "a.bin")), bytes);
});

test("repair leaves a working clone's settings as setup wrote them, and needs a setup first", async () => {
  const { work, clone } = await pushed();
  const target = await clone();
  const config = () => ok(target, "git", "config", "--local", "--list");
  const before = await config();
  assert.equal((await grove(target, "lfs", "repair")).code, 0);
  assert.equal(await config(), before);

  const bare = await pushed({ setup: false });
  const none = await grove(bare.work, "lfs", "repair");
  assert.equal(none.code, 1);
  assert.match(none.stderr, /no GroveStore settings/);

  await ok(work, "git", "config", "--local", "lfs.customtransfer.grovestore.args", "x");
  const odd = await grove(work, "lfs", "repair");
  assert.equal(odd.code, 1);
  assert.match(odd.stderr, /not one grovestore lfs setup wrote/);
});

test("setup under a version manager's folder says how to repair", async () => {
  const { work, uri } = await pushed({ setup: false });
  const clean = { ...env };
  for (const name of ["NVM_DIR", "NVM_HOME", "NVM_SYMLINK", "FNM_DIR", "VOLTA_HOME"])
    delete clean[name];
  const setup = (extra: NodeJS.ProcessEnv) =>
    new Promise<Result>((done) => {
      execFile(
        process.execPath,
        [cli, "lfs", "setup", uri],
        { cwd: work, env: { ...clean, ...extra }, timeout: 120_000 },
        (error, stdout, stderr) => done({ code: error ? 1 : 0, stdout, stderr }),
      );
    });
  // The suite's own Node may sit in a version manager's folder (nvm, fnm, Volta):
  // expect what versionManagerOf names for the paths this run of setup sees.
  const running = (extra: NodeJS.ProcessEnv) =>
    versionManagerOf([process.execPath, cli], { ...clean, ...extra });
  const plain = await setup({});
  assert.equal(plain.code, 0);
  const plainManager = running({});
  if (plainManager === undefined) assert.equal(plain.stderr, "");
  else assert.match(plain.stderr, new RegExp(`${plainManager}'s folder`));

  const fnm = { FNM_DIR: dirname(process.execPath) };
  const notedManager = running(fnm);
  assert.notEqual(notedManager, undefined);
  if (plainManager === undefined) assert.equal(notedManager, "fnm");
  const noted = await setup(fnm);
  assert.equal(noted.code, 0);
  assert.equal(noted.stdout, plain.stdout);
  assert.match(noted.stderr, new RegExp(`${notedManager}'s folder`));
  assert.match(noted.stderr, /grovestore lfs repair/);
});

test("version manager folders are recognised on POSIX and Windows paths", () => {
  const nvmHome = { NVM_HOME: "C:\\Users\\a\\AppData\\Roaming\\nvm" };
  const cases: [string, NodeJS.ProcessEnv, string | undefined][] = [
    ["/home/a/.nvm/versions/node/v26.1.0/bin/node", {}, "nvm"],
    ["/home/a/.local/share/fnm/node-versions/v26.1.0/installation/bin/node", {}, "fnm"],
    ["/run/user/1000/fnm_multishells/123_456/bin/node", {}, "fnm"],
    ["/home/a/.volta/tools/image/node/26.1.0/bin/node", {}, "Volta"],
    ["C:\\Users\\a\\AppData\\Roaming\\nvm\\v26.1.0\\node.exe", nvmHome, "nvm"],
    ["C:\\Users\\a\\AppData\\Local\\Volta\\tools\\image\\node\\26.1.0\\node.exe", {}, "Volta"],
    ["C:\\Program Files\\nodejs\\node.exe", nvmHome, undefined],
    [
      "C:\\Program Files\\nodejs\\node_modules\\@clockgrove\\grovestore\\dist\\cli.js",
      { ...nvmHome, NVM_SYMLINK: "C:\\Program Files\\nodejs" },
      "nvm",
    ],
    ["/usr/local/bin/node", {}, undefined],
    ["/opt/x/bc/node", { FNM_DIR: "/opt/x/b" }, undefined],
    ["/opt/x/b/v1/node", { FNM_DIR: "/opt/x/b" }, "fnm"],
  ];
  for (const [path, vars, manager] of cases) {
    assert.equal(versionManagerOf([path], vars), manager, path);
  }
  assert.equal(
    versionManagerOf(["/usr/bin/node", "/home/a/.nvm/versions/node/v1/bin/gs"], {}),
    "nvm",
  );
});

test("credentials come from the environment, a profile or the platform identity", async () => {
  const names = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AZURE_STORAGE_KEY",
    "AZURE_STORAGE_SAS_TOKEN",
    "BLOB_READ_WRITE_TOKEN",
  ];
  const saved = names.map((name) => [name, process.env[name]] as const);
  const ask = (scheme: string, vars: Record<string, string>) => {
    for (const name of names) delete process.env[name];
    Object.assign(process.env, vars);
    return environmentCredentials.resolve({ scheme, uri: "", accepts: [], operations: [] });
  };
  try {
    assert.deepEqual(await ask("s3", { ...keys, AWS_PROFILE: "dev" }), {
      kind: "key",
      id: "AKIDEXAMPLE",
      secret: "secret-example",
      sessionToken: undefined,
    });
    assert.deepEqual(await ask("s3", { AWS_PROFILE: "dev" }), { kind: "profile", profile: "dev" });
    assert.deepEqual(await ask("az", { AZURE_STORAGE_KEY: "k" }), {
      kind: "accountKey",
      accountKey: "k",
    });
    assert.deepEqual(await ask("az", { AZURE_STORAGE_SAS_TOKEN: "t" }), {
      kind: "sas",
      token: "t",
    });
    assert.deepEqual(await ask("vercel-blob", { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_a_b" }), {
      kind: "bearer",
      token: "vercel_blob_rw_a_b",
    });
    for (const scheme of ["s3", "az", "gs", "vercel-blob"]) {
      assert.deepEqual(await ask(scheme, {}), { kind: "identity" });
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
