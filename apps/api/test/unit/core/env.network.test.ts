import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const testSecret = "test-only-auth-secret-for-network-configuration";

function configuration(overrides: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "import { env } from './src/core/env.ts'; " +
        "console.log(JSON.stringify({ host: env.host ?? null, allowDevLan: env.allowDevLan }))",
    ],
    {
      cwd: new URL("../../../", import.meta.url),
      env: { NODE_ENV: "development", ...overrides },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  return result;
}

test("development defaults to loopback, including an empty template HOST", () => {
  for (const host of [undefined, "", "localhost"]) {
    const result = configuration({ HOST: host });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      host: "127.0.0.1",
      allowDevLan: false,
    });
  }
});

test("development permits an explicit IPv6 loopback bind", () => {
  const result = configuration({ HOST: "::1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).host, "::1");
});

test("a non-loopback development bind requires explicit LAN opt-in", () => {
  const result = configuration({ HOST: "0.0.0.0" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HOST.*DEV_ALLOW_LAN=true/);
});

test("LAN mode rejects absent, short and built-in authentication secrets", () => {
  for (const secret of [
    undefined,
    "short",
    "dev-only-secret-do-not-use-in-prod",
  ]) {
    const result = configuration({
      DEV_ALLOW_LAN: "true",
      BETTER_AUTH_SECRET: secret,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /BETTER_AUTH_SECRET/);
  }
});

test("LAN mode allows an explicit bind and otherwise uses IPv4 wildcard", () => {
  for (const host of [undefined, "192.0.2.10"]) {
    const result = configuration({
      DEV_ALLOW_LAN: "true",
      BETTER_AUTH_SECRET: testSecret,
      HOST: host,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      host: host ?? "0.0.0.0",
      allowDevLan: true,
    });
  }
});

test("test defaults to loopback and production retains its container bind", () => {
  const testConfig = configuration({ NODE_ENV: "test" });
  assert.equal(testConfig.status, 0, testConfig.stderr);
  assert.equal(JSON.parse(testConfig.stdout).host, "127.0.0.1");

  const prodConfig = configuration({
    NODE_ENV: "production",
    BETTER_AUTH_SECRET: testSecret,
  });
  assert.equal(prodConfig.status, 0, prodConfig.stderr);
  assert.deepEqual(JSON.parse(prodConfig.stdout), {
    host: null,
    allowDevLan: false,
  });
});

test("LAN opt-in is rejected outside development", () => {
  for (const mode of ["test", "production"]) {
    const result = configuration({
      NODE_ENV: mode,
      DEV_ALLOW_LAN: "true",
      BETTER_AUTH_SECRET: testSecret,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /DEV_ALLOW_LAN/);
  }
});
