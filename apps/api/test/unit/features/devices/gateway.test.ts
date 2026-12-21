import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createConnection, type Socket } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import { attachDeviceUpgrade } from "../../../../src/features/devices/gateway.js";

const host = "127.0.0.1";

async function exchange(
  port: number,
  request: string,
  expectUpgrade = false,
): Promise<string> {
  const socket = createConnection({ host, port });
  socket.setTimeout(2000, () => {
    socket.destroy(new Error("Timed out waiting for the server"));
  });
  socket.setEncoding("utf8");
  socket.write(request);

  let response = "";
  try {
    for await (const chunk of socket) {
      response += chunk;
      if (expectUpgrade && response.includes("\r\n\r\n")) break;
    }
    return response;
  } finally {
    socket.destroy();
  }
}

function upgradeRequest(path: string): string {
  return [
    `GET ${path} HTTP/1.1`,
    `Host: ${host}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "",
    "",
  ].join("\r\n");
}

test("the HTTP server still serves requests after rejecting upgrades", async (t) => {
  const server = createServer((_req, res) => res.end("ok"));
  const wss = new WebSocketServer({ noServer: true });
  attachDeviceUpgrade(server, wss);
  // A socket left open by a failing upgrade would keep server.close() waiting.
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => sockets.add(socket));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    for (const client of wss.clients) client.terminate();
    const closed = once(wss, "close");
    wss.close();
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await closed;
  });

  await once(server.listen(0, host), "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;

  assert.equal(await exchange(port, upgradeRequest("/wrong-path")), "");
  // Targets the URL parser rejects must only cost the client its own socket.
  for (const target of ["//", "//:99999/x"]) {
    assert.equal(await exchange(port, upgradeRequest(target)), "");
  }

  const response = await exchange(
    port,
    `GET /health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
  assert.ok(response.endsWith("\r\n\r\nok"));

  for (const path of [
    "/api/device-gateway",
    "/api/device-gateway?source=test",
  ]) {
    assert.match(
      await exchange(port, upgradeRequest(path), true),
      /^HTTP\/1\.1 101 Switching Protocols\r\n/,
    );
  }
});
