import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { boundedAuthHandler } from "../../../src/auth/http.js";

test("auth body limit", { timeout: 15_000 }, async (t) => {
  const app = express();
  let calls = 0;
  app.all(
    "/api/auth/{*splat}",
    boundedAuthHandler(async (req) => {
      calls += 1;
      return new Response(req.method === "GET" ? "get" : await req.text());
    }),
  );
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  function send(method: string, chunks: string[], length?: number) {
    return new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: "/api/auth/test",
          headers: {
            "content-type": "application/json",
            ...(length === undefined ? {} : { "content-length": length }),
          },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on("error", reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
  }

  try {
    await t.test("replays accepted bodies unchanged", async () => {
      const declared = await send("POST", ['{"a":1}'], 7);
      assert.deepEqual(declared, { status: 200, body: '{"a":1}' });
      const chunked = await send("POST", ['{"a"', ":1}"]);
      assert.deepEqual(chunked, { status: 200, body: '{"a":1}' });
      assert.equal((await send("GET", [])).body, "get");
      const limit = 64 * 1024;
      const exact = await send("POST", ["a".repeat(limit)], limit);
      assert.equal(exact.body.length, limit);
    });

    await t.test("rejects an oversized declared length unread", async () => {
      const before = calls;
      const size = 64 * 1024 + 1;
      const result = await send("POST", [], size);
      assert.equal(result.status, 413);
      assert.equal(JSON.parse(result.body).code, "AUTH_BODY_TOO_LARGE");
      assert.equal(calls, before);
    });

    await t.test("bounds a chunked body without a length", async () => {
      const before = calls;
      const result = await send("POST", Array(4).fill("a".repeat(20_000)));
      assert.equal(result.status, 413);
      assert.equal(JSON.parse(result.body).code, "AUTH_BODY_TOO_LARGE");
      assert.equal(calls, before);
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
