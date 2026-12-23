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

import { uploadFile } from "./ordinary.mjs";
import { createHash } from "node:crypto";

test("ordinary upload checks file, size, auth and target before network access", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected request");
  });
  for (const [body, error] of [
    [{ name: "a", base64: "!!" }, "invalid_base64"],
    [{ name: "../a", base64: "eA==" }, "invalid_name_or_dir"],
    [{ name: "a", dir: "123", base64: "eA==" }, "invalid_dir"],
    [{ name: "a", base64: "" }, "empty_file"],
  ]) {
    const res = await request("upload", body);
    assert.equal((await res.json()).error, error);
  }
  assert.equal((await request("upload", { base64: "eA==" }, {})).status, 401);
  const req = new Request("https://example.invalid/upload", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.API_KEY,
      "Content-Length": "11000000",
      "Content-Type": "application/octet-stream",
    },
  });
  assert.equal((await worker.fetch(req, env)).status, 413);
  assert.equal(network.mock.callCount(), 0);
});
test("ordinary upload answers inclusive range and sends only storage headers", async (t) => {
  const content = Buffer.from("test data");
  let calls = 0;
  const storage = t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.method, "PUT");
    assert.deepEqual(opts.headers, { Authorization: "OSS test" });
    assert.deepEqual(opts.body, content);
    return Response.json({ state: true });
  });
  const r = await uploadFile(
    "mock",
    "0",
    { name: "file", content },
    async (_, cid, input) => {
      assert.equal(cid, "0");
      if (!calls++)
        return {
          status: 200,
          data: { mode: "challenge", start: 1, end: 3, sign_key: "id" },
        };
      assert.equal(
        input.sign_val,
        createHash("sha1").update("est").digest("hex").toUpperCase(),
      );
      return {
        status: 200,
        data: {
          mode: "put",
          headers: { Authorization: "OSS test" },
          url: "https://example.invalid/put",
        },
      };
    },
  );
  assert.equal(r.status, 201);
  assert.equal(r.data.mode, "uploaded");
  assert.equal(storage.mock.callCount(), 1);
});

test("download links bind one file and never forward account credentials to storage", async (t) => {
  const file = { fid: "123", cid: "0", n: "file.txt", s: 3, pc: "test" };
  const ticket = "a".repeat(32) + "=test";
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls++;
    if (String(url).includes("files/download?"))
      return Response.json(
        { state: true, file_url: "https://cdn.115.com/test" },
        { headers: { "Set-Cookie": ticket + "; Domain=.115.com; Path=/" } },
      );
    if (String(url).startsWith("https://cdn.115.com/")) {
      assert.equal(opts.headers.Cookie, ticket);
      return new Response("a", {
        status: 206,
        headers: { "Content-Range": "bytes 0-0/3", "Set-Cookie": "bad" },
      });
    }
    return Response.json({ state: true, cid: "0", data: [file], count: 1 });
  });
  const {
    items: [{ item }],
  } = await (await request("files", {})).json();
  const { url } = await (await request("download/link", { item })).json();
  const before = calls;
  assert.equal((await worker.fetch(new Request(url + "X"), env)).status, 403);
  assert.equal(calls, before);
  const r = await worker.fetch(
    new Request(url, { headers: { Range: "bytes=0-0" } }),
    env,
  );
  assert.equal(r.status, 206);
  assert.equal(r.headers.has("set-cookie"), false);
  assert.equal(await r.text(), "a");
  file.n = "changed";
  assert.equal((await worker.fetch(new Request(url), env)).status, 410);
});
