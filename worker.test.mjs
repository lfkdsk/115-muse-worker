import { test } from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual, randomUUID } from "node:crypto";
import worker from "./worker.mjs";

crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const env = {
  API_KEY: randomUUID(),
  SIGN_KEY: randomUUID(),
  COOKIE: "mock",
  ROOT: "0",
};
const request = (path, data, config = env) => {
  const body = JSON.stringify(data);
  return worker.fetch(
    new Request("https://example.invalid/" + path, {
      method: "POST",
      body,
      headers: {
        Authorization: "Bearer " + env.API_KEY,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      },
    }),
    config,
  );
};

test("requires authentication and configuration", async () => {
  assert.equal((await request("files", {}, {})).status, 401);
  assert.equal(
    (await request("files", {}, { API_KEY: env.API_KEY })).status,
    503,
  );
});
test("returns quota, hashes and rejects stale operations", async (t) => {
  const file = {
    fid: "12",
    cid: "0",
    n: "sample.txt",
    s: 42,
    sha: "a".repeat(40),
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.method, "GET");
    if (url.includes("index_info"))
      return Response.json({
        state: true,
        data: {
          space_info: {
            all_total: { size: "100" },
            all_use: { size: 35 },
            all_remain: { size: 65 },
          },
        },
      });
    return Response.json({ state: true, cid: "0", count: 1, data: [file] });
  });
  const quota = await (await request("quota", {})).json();
  assert.equal(quota.used_percent, 35);
  const {
    items: [{ item }],
  } = await (await request("files", {})).json();
  const result = await (await request("hash", { item })).json();
  assert.equal(result.sha1, file.sha.toUpperCase());
  assert.equal(
    (await request("delete", { item, confirm: "wrong" })).status,
    409,
  );
  file.n = "changed.txt";
  assert.equal(
    (await request("rename", { item, name: "other.txt" })).status,
    409,
  );
});

test("uploads validate arguments before contacting storage", async (t) => {
  const net = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected request");
  });
  const file = { name: "x.bin", size: 512, sha1: "F".repeat(40) };
  for (const [route, input, reason] of [
    ["upload/init", file, "invalid_md5"],
    ["upload/rapid", { ...file, sha1: "bad" }, "invalid_sha1"],
    ["upload/rapid", { ...file, dir: "1.bad" }, "invalid_dir"],
    ["upload/rapid", { ...file, sign_key: "x" }, "invalid_proof"],
    ["upload/init", { ...file, name: "../x" }, "invalid_name_or_dir"],
  ]) {
    const res = await request(route, input);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, reason);
  }
  assert.equal(net.mock.callCount(), 0);
});
