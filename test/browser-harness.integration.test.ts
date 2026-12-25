import assert from "node:assert/strict";
import { test } from "node:test";
import { type Browser, browserSkip, launchBrowser, serveHandler } from "./helpers/browser.ts";

const skip = browserSkip();

test("browser harness", { skip }, async (t) => {
  const server = await serveHandler(
    async (request) => {
      let length = 0;
      if (request.body) for await (const chunk of request.body) length += chunk.byteLength;
      return Response.json({ method: request.method, length });
    },
    {
      "/index.html": {
        type: "text/html",
        body: '<!doctype html><script type="module">window.ready = 42</script>',
      },
    },
  );
  let browser: Browser | undefined;
  try {
    browser = await launchBrowser();
    const page = await browser.open(`${server.url}/index.html`);
    await t.test("runs page scripts", async () => {
      assert.equal(await page.evaluate("window.ready"), 42);
    });
    await t.test("streams an upload to the handler", async () => {
      const r = await page.evaluate<{ length: number }>(
        "fetch('/echo',{method:'PUT',body:new Uint8Array(5_000_000)}).then(r=>r.json())",
      );
      assert.equal(r.length, 5_000_000);
    });
    await t.test("rejects with the page's exception", async () => {
      await assert.rejects(page.evaluate("(() => { throw new Error('boom') })()"), /boom/);
    });
    await t.test("runs a worker from a Blob URL", async () => {
      assert.equal(
        await page.evaluate(
          "new Promise(r=>{const w=new Worker(URL.createObjectURL(new Blob(['postMessage(7)'])));w.onmessage=e=>r(e.data)})",
        ),
        7,
      );
    });
  } finally {
    await browser?.close();
    await server.close();
  }
});
