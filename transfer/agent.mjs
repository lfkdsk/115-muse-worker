// Node 22+, one executor per queue. Keep both credentials on this machine.
import fs from "node:fs";
import path from "node:path/posix";
import { setTimeout as sleep } from "node:timers/promises";
const {
  BASE_URL,
  TRANSFER_KEY,
  OPENLIST_PASSWORD,
  OPENLIST_PORT = "15244",
} = process.env;
const base = new URL(BASE_URL);
if (
  base.protocol !== "https:" ||
  !TRANSFER_KEY ||
  !OPENLIST_PASSWORD ||
  !/^\d{1,5}$/.test(OPENLIST_PORT)
)
  throw Error("configuration");
const local = "http://127.0.0.1:" + OPENLIST_PORT + "/api/";
const error = (code) => Object.assign(new Error(code), { safe: code });
let token = "";
async function post(url, data, auth) {
  const r = await fetch(url, {
    method: "POST",
    body: JSON.stringify(data),
    headers: {
      "Content-Type": "application/json",
      Authorization: auth,
      "User-Agent": "MuseTransfer/1.0",
    },
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw error("http_" + r.status);
  return r.json();
}
async function ol(route, data, refresh = true) {
  if (!token)
    token = (
      await post(
        local + "auth/login",
        { username: "admin", password: OPENLIST_PASSWORD },
        "",
      )
    ).data?.token;
  if (!token) throw error("login_failed");
  const r = await post(local + route, data, token);
  if (r.code === 401 && refresh) {
    token = "";
    return ol(route, data, false);
  }
  if (r.code !== 200)
    throw error(
      (data.path?.startsWith("/quark")
        ? "source"
        : route.split("?")[0].replaceAll("/", "_")) +
        "_" +
        Number(r.code),
    );
  return r.data;
}
const queue = (op, b) =>
  post(base.origin + "/transfer/" + op, b, "Bearer " + TRANSFER_KEY);
function check(p) {
  if (
    typeof p !== "string" ||
    p.length > 2048 ||
    !p.startsWith("/") ||
    /[\\\x00-\x1f]|%(2e|2f|5c)/i.test(p) ||
    (p !== "/" &&
      p
        .slice(1)
        .split("/")
        .some((s) => !s || s === "." || s === ".."))
  )
    throw error("invalid_path");
  return p;
}
const list = (p, page = 1, per_page = 50) =>
  ol("fs/list", { path: p, page, per_page, refresh: page === 1 });
export async function handle(j, report) {
  if (j.from !== "quark" || j.to !== "115") throw error("invalid_drive");
  const src = "/quark" + (j.source === "/" ? "" : check(j.source)),
    dst = "/115" + (j.destination === "/" ? "" : check(j.destination));
  if (j.kind === "browse") {
    const d = await list(src, j.page, 30);
    return {
      state: "completed",
      total: d.total,
      items: (d.content || []).map(({ name, is_dir, size }) => ({
        name,
        is_dir,
        size,
      })),
    };
  }
  if (j.source === "/" || j.kind !== "copy") throw error("invalid_source");
  let copied = 0,
    skipped = 0,
    bytes = 0,
    last = 0,
    task;
  const status = () => ({ copied, skipped, bytes });
  async function tick(progress = 0, force = false) {
    if (!force && Date.now() - last < 8000) return;
    last = Date.now();
    if ((await report({ state: "running", progress, ...status() })).cancel) {
      if (task)
        await ol("task/copy/cancel?tid=" + encodeURIComponent(task), {});
      throw error("cancelled");
    }
  }
  async function find(parent, name) {
    for (let page = 1; ; page++) {
      const d = await list(parent, page, 200);
      const f = d.content?.find((x) => x.name === name);
      if (f) return f;
      if (!d.content?.length || page * 200 >= d.total) return;
      await tick();
    }
  }
  async function copy(p, dest, entry) {
    await tick();
    check(p);
    check(dest);
    const name = path.basename(p);
    if (name !== entry.name) throw error("invalid_name");
    const existing = await find(dest, name);
    if (entry.is_dir) {
      if (existing && !existing.is_dir) throw error("name_conflict");
      const sub = check(path.join(dest, name));
      if (!existing) await ol("fs/mkdir", { path: sub });
      for (let page = 1; ; page++) {
        await tick();
        const d = await list(p, page, 100);
        for (const row of d.content || []) {
          if (!row.name || row.name.includes("/")) throw error("invalid_name");
          await copy(p + "/" + row.name, sub, row);
        }
        if (!d.content?.length || page * 100 >= d.total) break;
      }
      return;
    }
    if (existing) {
      if (existing.is_dir || existing.size !== entry.size)
        throw error("name_conflict");
      skipped++;
      return;
    }
    if (
      fs.statfsSync(".").bavail * fs.statfsSync(".").bsize <
      Number(entry.size) + 2 ** 30
    )
      throw error("disk_space");
    await tick(0, true);
    const result = await ol("fs/copy", {
      src_dir: path.dirname(p),
      dst_dir: dest,
      names: [name],
      overwrite: false,
      skip_existing: true,
    });
    task = result?.tasks?.[0]?.id;
    while (task) {
      await sleep(2500);
      const t = await ol("task/copy/info?tid=" + encodeURIComponent(task), {});
      if (t.state === 2) {
        task = null;
        break;
      }
      if ([4, 7].includes(t.state)) throw error("copy_failed");
      await tick(t.progress);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const added = await find(dest, name);
      if (added && !added.is_dir && added.size === entry.size) {
        copied++;
        bytes += Number(entry.size);
        return;
      }
      await sleep(2500);
    }
    throw error("verify_destination");
  }
  const source = await find(path.dirname(src), path.basename(src));
  if (!source) throw error("source_missing");
  await copy(src, dst, source);
  return {
    state: !copied && skipped ? "skipped" : "completed",
    progress: 100,
    ...status(),
  };
}
export async function run() {
  for (;;) {
    try {
      const { job } = await queue("poll", {});
      if (!job) {
        await sleep(20000);
        continue;
      }
      const report = (fields) =>
        queue("report", { id: job.id, lease: job.lease, ...fields });
      let result;
      try {
        result = await handle(job, report);
      } catch (e) {
        result = {
          state: e.safe === "cancelled" ? "cancelled" : "failed",
          error: e.safe || "transport_error",
        };
      }
      await report(result);
    } catch (e) {
      console.error(e.safe || "transport_error");
      await sleep(30000);
    }
  }
}
if (process.argv[1] === import.meta.filename) await run();
