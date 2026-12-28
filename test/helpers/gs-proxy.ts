import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import type { TestContext } from "node:test";

export async function tunnel(t: TestContext, onStall?: () => void) {
  const seen: string[] = [];
  const proxy = createServer();
  const sockets = new Set<Duplex>();
  proxy.on("connect", (req, socket, head) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    seen.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    const upstream = connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      if (onStall) {
        socket.once("data", (chunk: Buffer) => {
          if (!chunk.toString("ascii", 0, 4).startsWith("PUT ")) return;
          socket.unpipe(upstream);
          socket.pause();
          onStall();
        });
      }
      socket.pipe(upstream);
    });
    socket.on("close", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    proxy.close();
    proxy.closeAllConnections();
    await once(proxy, "close");
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const saved = { ...process.env };
  for (const name of Object.keys(process.env)) if (/proxy/i.test(name)) delete process.env[name];
  process.env.HTTP_PROXY = "http://127.0.0.1:" + address.port;
  t.after(() => {
    for (const name of Object.keys(process.env)) if (/proxy/i.test(name)) delete process.env[name];
    for (const [name, value] of Object.entries(saved)) {
      if (/proxy/i.test(name) && value !== undefined) process.env[name] = value;
    }
  });
  return seen;
}
