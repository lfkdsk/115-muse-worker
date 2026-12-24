import { test } from "node:test";
import assert from "node:assert/strict";
import { TransferQueue, transferRoute } from "./transfers.mjs";
import { timingSafeEqual } from "node:crypto";
crypto.subtle.timingSafeEqual ??= timingSafeEqual;
test("separate keys, dedup, cancellation, retry, lease and heartbeat", async () => {
  const db = new Map();
  const q = new TransferQueue({
    storage: {
      list: ({ prefix }) =>
        new Map([...db].filter(([k]) => k.startsWith(prefix))),
      get: (k) => db.get(k),
      put: (k, v) => db.set(k, structuredClone(v)),
    },
    blockConcurrencyWhile: (f) => f(),
  });
  const env = {
    TRANSFER_KEY: "agent",
    TRANSFERS: {
      idFromName: (s) => s,
      get: () => ({ fetch: (u, o) => q.fetch(new Request(u, o)) }),
    },
  };
  async function call(op = "", data = {}, key = "client") {
    const body = JSON.stringify(data);
    const r = await transferRoute(
      new Request("https://example.invalid/transfer" + op, {
        method: "POST",
        headers: {
          "Content-Length": String(Buffer.byteLength(body)),
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
        },
        body,
      }),
      env,
      "client",
    );
    return r.json();
  }
  assert.equal((await call("/poll")).error, "unauthorized");
  for (const source of ["/", "/../file", "/a/%2f"])
    assert.equal((await call("", { source })).error, "invalid_transfer");
  const { id } = await call("", { source: "/a", destination: "/b/" });
  assert.ok(id);
  assert.equal((await call("", { source: "/a", destination: "/b" })).id, id);
  assert.equal((await call("/cancel", { id })).state, "cancelled");
  assert.equal((await call("/retry", { id })).state, "queued");
  const { job } = await call("/poll", {}, "agent");
  assert.equal(job.id, id);
  assert.equal((await call("/status", { id })).lease, undefined);
  assert.equal(
    (await call("/report", { id, lease: "bad", state: "completed" }, "agent"))
      .error,
    "stale_job",
  );
  await call("/cancel", { id });
  assert.equal(
    (await call("/report", { id, lease: job.lease, state: "running" }, "agent"))
      .cancel,
    true,
  );
  await call("/report", { id, lease: job.lease, state: "cancelled" }, "agent");
  assert.equal((await call("/tasks")).online, true);
});
test("copy tree, verify size, skip duplicate, reject conflict and cancel", async (t) => {
  Object.assign(process.env, {
    BASE_URL: "https://example.invalid",
    TRANSFER_KEY: "agent",
    OPENLIST_PASSWORD: "test",
  });
  const { handle } = await import("./transfer/agent.mjs");
  const file = { name: "sample", size: 10, is_dir: false };
  const tree = {
    "/quark": [{ name: "folder", is_dir: true }],
    "/quark/folder": [file],
    "/115": [],
  };
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const body = JSON.parse(opts.body);
    const route = url.split("/api/")[1];
    let data;
    if (route === "auth/login") data = { token: "mock" };
    else if (route === "fs/list")
      data = { content: tree[body.path], total: tree[body.path].length };
    else if (route === "fs/mkdir") {
      tree[body.path] = [];
      tree["/115"].push({ name: "folder", is_dir: true });
    } else if (route === "fs/copy") {
      count++;
      tree[body.dst_dir].push({ ...file });
      data = { tasks: [{ id: "x" }] };
    } else if (route === "task/copy/info?tid=x") data = { state: 2 };
    else assert.fail(route);
    return Response.json({ code: 200, data });
  });
  const j = {
    kind: "copy",
    source: "/folder",
    destination: "/",
    from: "quark",
    to: "115",
  };
  const report = async () => ({});
  assert.equal((await handle(j, report)).bytes, 10);
  assert.equal((await handle(j, report)).state, "skipped");
  tree["/115/folder"][0].size = 12;
  await assert.rejects(handle(j, report), /name_conflict/);
  await assert.rejects(
    handle(j, async () => ({ cancel: true })),
    /cancelled/,
  );
  assert.equal(count, 1);
});
