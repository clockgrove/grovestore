import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { delimiter, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cleanup, tempDir } from "./fixture.ts";

export function findBrowser(): string | undefined {
  const fromEnv = process.env.GROVESTORE_BROWSER;
  if (fromEnv) return fromEnv;
  const names = process.platform === "win32" ? ["firefox.exe"] : ["firefox"];
  const candidates = [
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)
      .flatMap((d) => names.map((n) => join(d, n))),
    "/usr/bin/firefox",
    "/snap/bin/firefox",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    // Firefox's Windows installer does not add its folder to PATH.
    ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
      .filter((d): d is string => Boolean(d))
      .map((d) => join(d, "Mozilla Firefox", "firefox.exe")),
  ];
  return candidates.find((c) => {
    try {
      return existsSync(c) && statSync(c).isFile();
    } catch {
      return false;
    }
  });
}

export function browserSkip(): string | false {
  if (findBrowser()) return false;
  if (process.env.CI) throw new Error("No Firefox was found; set GROVESTORE_BROWSER or install it");
  return "no Firefox found (set GROVESTORE_BROWSER)";
}

export interface Page {
  evaluate<T>(expression: string, timeoutMs?: number): Promise<T>;
  close(): Promise<void>;
}

export interface Browser {
  open(url: string): Promise<Page>;
  close(): Promise<void>;
}

type Remote = { type: string; value?: unknown };
type Result = {
  type?: string;
  result: Remote;
  exceptionDetails: {
    text: string;
    stackTrace?: { callFrames: { functionName: string; url: string; lineNumber: number }[] };
  };
  context: string;
};

function decode(v: Remote): unknown {
  switch (v.type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "number":
      return typeof v.value === "string"
        ? v.value === "-0"
          ? -0
          : v.value === "NaN"
            ? Number.NaN
            : v.value === "Infinity"
              ? Number.POSITIVE_INFINITY
              : Number.NEGATIVE_INFINITY
        : v.value;
    case "bigint":
      return BigInt(v.value as string);
    case "array":
    case "set":
      return ((v.value as Remote[] | undefined) ?? []).map(decode);
    case "object":
    case "map": {
      const out: Record<string, unknown> = {};
      for (const [k, val] of (v.value as [string | Remote, Remote][] | undefined) ?? []) {
        out[typeof k === "string" ? k : String(decode(k))] = decode(val);
      }
      return out;
    }
    case "date":
      return v.value;
    default:
      return v.value;
  }
}

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

class Bidi {
  ws: WebSocket;
  #id = 0;
  #pending = new Map<number, { ok: (v: Result) => void; fail: (e: Error) => void }>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.type === "event") {
        if (msg.method === "log.entryAdded") {
          if (process.env.GROVESTORE_BROWSER_LOG) {
            console.error(`[page ${msg.params.level}] ${msg.params.text}`);
          }
        }
        return;
      }
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      if (msg.type === "error") p.fail(new Error(`${msg.error}: ${msg.message}`));
      else p.ok(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const p of this.#pending.values()) p.fail(new Error("browser connection closed"));
      this.#pending.clear();
    });
  }

  send(method: string, params: object = {}, timeoutMs?: number): Promise<Result> {
    const id = ++this.#id;
    return new Promise((ok, fail) => {
      let timer: NodeJS.Timeout | undefined;
      const done = { ok, fail };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          fail(new Error(`${method} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this.#pending.set(id, {
        ok: (v) => {
          clearTimeout(timer);
          done.ok(v);
        },
        fail: (e) => {
          clearTimeout(timer);
          done.fail(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

export async function launchBrowser(): Promise<Browser> {
  const exe = findBrowser();
  if (!exe) throw new Error("No Firefox found");
  const profile = await tempDir("firefox");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(profile, "user.js"),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("app.update.enabled", false);',
      'user_pref("app.update.auto", false);',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("startup.homepage_welcome_url", "");',
    ].join("\n"),
  );
  const port = await freePort();
  const child: ChildProcess = spawn(
    exe,
    ["--headless", "--remote-debugging-port", String(port), "--profile", profile],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  let stderr = "";
  const teardown = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    await cleanup(profile);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Firefox did not become ready in 30 s. stderr:\n${stderr}`)),
        30_000,
      );
      child.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Firefox exited early (${code}). stderr:\n${stderr}`));
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
        if (stderr.includes("WebDriver BiDi listening on")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`cannot connect to BiDi. ${stderr}`)), {
        once: true,
      });
    });
    const bidi = new Bidi(ws);
    await bidi.send("session.new", { capabilities: {} });
    await bidi.send("session.subscribe", { events: ["log.entryAdded"] });

    const makePage = (context: string): Page => ({
      async evaluate<T>(expression: string, timeoutMs?: number): Promise<T> {
        const r = await bidi.send(
          "script.evaluate",
          {
            expression,
            target: { context },
            awaitPromise: true,
            resultOwnership: "none",
            serializationOptions: { maxObjectDepth: 100 },
          },
          timeoutMs,
        );
        if (r.type === "exception") {
          const d = r.exceptionDetails;
          const stack = (d.stackTrace?.callFrames ?? [])
            .map(
              (f: { functionName: string; url: string; lineNumber: number }) =>
                `  at ${f.functionName} (${f.url}:${f.lineNumber})`,
            )
            .join("\n");
          throw new Error(`${d.text}${stack ? `\n${stack}` : ""}`);
        }
        return decode(r.result) as T;
      },
      async close() {
        await bidi.send("browsingContext.close", { context }).catch(() => {});
      },
    });

    return {
      async open(url) {
        const { context } = await bidi.send("browsingContext.create", { type: "tab" });
        await bidi.send("browsingContext.navigate", { context, url, wait: "complete" });
        return makePage(context);
      },
      async close() {
        try {
          await bidi.send("session.end", {}, 5000).catch(() => {});
          await bidi.send("browser.close", {}, 5000).catch(() => {});
          ws.close();
        } finally {
          await teardown();
        }
      },
    };
  } catch (e) {
    await teardown();
    throw e;
  }
}

export async function serveHandler(
  handler: (request: Request) => Promise<Response>,
  pages: Record<string, { type: string; body: string | Uint8Array }>,
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createHttpServer(async (req, res) => {
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) ac.abort();
    });
    try {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const page = Object.hasOwn(pages, path) ? pages[path] : undefined;
      if (page) {
        res.writeHead(200, { "content-type": page.type });
        res.end(page.body);
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x);
      }
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers,
        signal: ac.signal,
        ...(hasBody
          ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" }
          : {}),
      } as RequestInit);
      const response = await handler(request);
      const out: Record<string, string | string[]> = {};
      response.headers.forEach((v, k) => {
        out[k] = v;
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) out["set-cookie"] = cookies;
      res.writeHead(response.status, out);
      if (req.method === "HEAD" || !response.body) {
        res.end();
        return;
      }
      await pipeline(Readable.fromWeb(response.body as never), res);
    } catch (e) {
      if (!res.headersSent) {
        console.error(e);
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal error");
      } else res.destroy();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}
