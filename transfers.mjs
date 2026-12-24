// One durable queue, one trusted local executor. Only metadata crosses this boundary.
const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error, status = 400) => reply({ error }, status);
const validPath = (p) =>
  typeof p === "string" &&
  p.startsWith("/") &&
  p.length <= 2048 &&
  !/[\\\x00-\x1f]/.test(p) &&
  (p === "/" ||
    p
      .slice(1)
      .split("/")
      .every((s) => s && s !== "." && s !== ".." && !/%(2f|5c|2e)/i.test(s)));
export async function transferRoute(req, env, apiKey) {
  const path = new URL(req.url).pathname;
  const agent = ["/transfer/poll", "/transfer/report"].includes(path);
  const secret = agent ? env.TRANSFER_KEY : apiKey;
  const bytes = (s) => new TextEncoder().encode(s);
  const a = bytes(req.headers.get("authorization") || ""),
    b = bytes("Bearer " + secret);
  if (!secret || a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b))
    return fail("unauthorized", 401);
  if (!env.TRANSFERS || !env.TRANSFER_KEY)
    return fail("transfer_not_configured", 503);
  if (
    req.method !== "POST" ||
    !req.headers.get("content-type")?.startsWith("application/json") ||
    !(
      Number(req.headers.get("content-length") ?? Infinity) <=
      (agent ? 65536 : 8192)
    )
  )
    return fail("expected_small_json");
  let data;
  try {
    data = await req.json();
  } catch {
    return fail("invalid_json");
  }
  if (!data || Array.isArray(data) || typeof data !== "object")
    return fail("invalid_json");
  return env.TRANSFERS.get(env.TRANSFERS.idFromName("queue")).fetch(
    "https://queue" + path,
    { method: "POST", body: JSON.stringify(data) },
  );
}
export class TransferQueue {
  constructor(ctx) {
    this.ctx = ctx;
  }
  async fetch(req) {
    const b = await req.json();
    const path = new URL(req.url).pathname;
    return this.ctx.blockConcurrencyWhile(async () => {
      const store = this.ctx.storage;
      const jobs = [...(await store.list({ prefix: "job:" })).values()].sort(
        (x, y) => x.created - y.created,
      );
      const now = Date.now();
      const done = (j) =>
        ["completed", "failed", "cancelled", "skipped"].includes(j.state);
      const save = async (j) => {
        j.updated = now;
        await store.put("job:" + j.id, j);
        return j;
      };
      const show = ({ lease, ...j }) => j;
      if (path === "/transfer/tasks") {
        const seen = await store.get("seen");
        return reply({
          online: !!seen && now - seen < 90000,
          last_seen: seen ?? null,
          jobs: jobs.reverse().map(({ items, ...j }) => show(j)),
        });
      }
      if (path === "/transfer" || path === "/transfer/browse") {
        const browse = path.endsWith("/browse");
        const from = b.from ?? "quark",
          source =
            typeof b.source === "string"
              ? b.source.replace(/\/+$/, "") || (b.source ? "/" : "")
              : (b.source ?? "/"),
          destination =
            typeof b.destination === "string"
              ? b.destination.replace(/\/+$/, "") || (b.destination ? "/" : "")
              : (b.destination ?? "/");
        if (
          from !== "quark" ||
          (b.to ?? "115") !== "115" ||
          (b.strategy ?? "auto") !== "auto" ||
          !validPath(source) ||
          !validPath(destination) ||
          (!browse && source === "/") ||
          b.overwrite
        )
          return fail("invalid_transfer");
        const page = b.page ?? 1;
        if (!Number.isSafeInteger(page) || page < 1)
          return fail("invalid_page");
        const kind = browse ? "browse" : "copy";
        const same = jobs.find(
          (j) =>
            !done(j) &&
            j.source === source &&
            j.destination === destination &&
            j.kind === kind &&
            j.page === page,
        );
        if (same) return reply(show(same), 202);
        if (jobs.length >= 50) {
          const old = jobs.find(done);
          if (!old) return fail("queue_full", 429);
          await store.delete("job:" + old.id);
        }
        return reply(
          show(
            await save({
              id: crypto.randomUUID(),
              kind,
              from,
              to: "115",
              source,
              destination,
              page,
              created: now,
              state: "queued",
            }),
          ),
          202,
        );
      }
      const j = jobs.find((x) => x.id === b.id);
      if (path === "/transfer/poll") {
        await store.put("seen", now);
        const current = jobs.find((x) => x.state === "running");
        if (current) {
          if (b.lease === current.lease) return reply({ job: current });
          if (now - current.updated > 600000) {
            current.state = "failed";
            current.error = "verify_destination";
            await save(current);
          }
          return reply({ job: null });
        }
        const next = jobs.find((x) => x.state === "queued");
        if (!next) return reply({ job: null });
        next.lease = crypto.randomUUID();
        next.state = "running";
        return reply({ job: await save(next) });
      }
      if (!j) return fail("unknown_job", 404);
      if (path === "/transfer/status") return reply(show(j));
      if (path === "/transfer/report") {
        if (!b.lease || j.lease !== b.lease || j.state !== "running")
          return fail("stale_job", 409);
        if (
          !["running", "completed", "failed", "cancelled", "skipped"].includes(
            b.state,
          )
        )
          return fail("invalid_state");
        for (const k of [
          "state",
          "progress",
          "copied",
          "skipped",
          "total",
          "items",
          "error",
          "bytes",
        ])
          if (b[k] !== undefined) j[k] = b[k];
        await store.put("seen", now);
        await save(j);
        return reply({ cancel: !!j.cancel });
      }
      if (path === "/transfer/cancel" && !done(j)) {
        if (j.state === "queued") j.state = "cancelled";
        else j.cancel = true;
        return reply(show(await save(j)));
      }
      if (
        path === "/transfer/retry" &&
        ["cancelled", "failed"].includes(j.state)
      ) {
        if (
          jobs.some(
            (x) =>
              !done(x) &&
              x.source === j.source &&
              x.destination === j.destination,
          )
        )
          return fail("already_queued", 409);
        for (const k of [
          "lease",
          "cancel",
          "error",
          "items",
          "progress",
          "copied",
          "skipped",
          "total",
          "bytes",
        ])
          delete j[k];
        j.state = "queued";
        return reply(show(await save(j)), 202);
      }
      return fail("invalid_action", 409);
    });
  }
}
