import { transferRoute } from "./transfers.mjs";
export { TransferQueue } from "./transfers.mjs";
import { download } from "./download.mjs";
import { readUpload, uploadFile } from "./ordinary.mjs";
import { init } from "./upload.mjs";
import { encode } from "./codec.mjs";
const bytes = (s) => new TextEncoder().encode(s);
function equal(a, b) {
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}
const reply = (obj, status = 200) =>
  Response.json(obj, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error, status = 400) => reply({ error }, status);
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/transfer" || path.startsWith("/transfer/")) return transferRoute(req, env, env.API_KEY);
    const signed = path.startsWith("/d/");
    let body = {};
    if (signed) {
      if (!["GET", "HEAD"].includes(req.method))
        return fail("method_not_allowed", 405);
      if (!env.SIGN_KEY || !env.COOKIE || !env.ROOT)
        return fail("configuration_incomplete", 503);
    } else {
      if (
        !env.API_KEY ||
        !equal(
          bytes(req.headers.get("Authorization") || ""),
          bytes("Bearer " + env.API_KEY),
        )
      )
        return fail("unauthorized", 401);
      if (!env.SIGN_KEY || !env.COOKIE || !/^\d{1,24}$/.test(env.ROOT))
        return fail("configuration_incomplete", 503);
      if (
        req.method !== "POST" ||
        ![
          "/files",
          "/mkdir",
          "/offline",
          "/delete",
          "/rename",
          "/move",
          "/copy",
          "/search",
          "/upload",
          "/upload/init",
          "/upload/rapid",
          "/quota",
          "/download",
          "/download/link",
          "/hash",
          "/share/preview",
          "/share/receive",
        ].includes(path)
      )
        return fail("not_found", 404);

      if (path === "/upload") {
        body = await readUpload(req);
        if (body.status) return reply(body.data, body.status);
      } else {
        if (
          !/^application\/json\b/i.test(
            req.headers.get("content-type") || "",
          ) ||
          !(Number(req.headers.get("content-length") ?? Infinity) <= 8192)
        )
          return fail("expected_small_json");

        try {
          body = await req.json();
        } catch {
          return fail("invalid_json");
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
          return fail("invalid_json");
      }
    }
    try {
      const key = await crypto.subtle.importKey(
        "raw",
        bytes(env.SIGN_KEY + "|" + env.ROOT),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sign = async (id) =>
        btoa(
          String.fromCharCode(
            ...new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(id))),
          ),
        );
      const tag = async (id) => id + "." + (await sign(id));
      const validName = (n) =>
        typeof n === "string" &&
        n.trim() &&
        n.length <= 120 &&
        !/[\\/\x00-\x1f]/.test(n) &&
        !/^\.{1,2}$/.test(n);
      const web = "https://webapi.115.com/";
      async function entry(f) {
        const id = f.fid || f.cid;
        const parent = f.fid ? f.cid : f.pid;
        if (
          typeof id !== "string" ||
          !/^[1-9]\d{0,23}$/.test(id) ||
          typeof f.n !== "string"
        )
          throw Error();
        const item =
          id +
          "." +
          (await sign(JSON.stringify(["item", id, parent, f.n, !!f.fid])));
        const sha1 =
          typeof f.sha === "string" && /^[a-f0-9]{40}$/i.test(f.sha)
            ? f.sha.toUpperCase()
            : null;
        return {
          name: f.n,
          item,
          ...(f.fid ? { size: f.s, sha1 } : { dir: await tag(id) }),
        };
      }
      let cid = env.ROOT;
      if (body.dir !== undefined) {
        const id = String(body.dir).split(".")[0];
        if (
          !/^\d{1,24}$/.test(id) ||
          !equal(bytes(await tag(id)), bytes(String(body.dir)))
        )
          return fail("invalid_dir");
        cid = id;
      }
      if (path === "/upload") {
        const result = await uploadFile(env.COOKIE, cid, body);
        return reply(result.data, result.status);
      }
      if (path === "/upload/init" || path === "/upload/rapid") {
        const result = await init(
          env.COOKIE,
          cid,
          body,
          path === "/upload/rapid",
        );
        return reply(result.data, result.status);
      }
      async function api(url, form) {
        const r = await fetch(url, {
          headers: {
            Cookie: env.COOKIE,
            "User-Agent": "Mozilla/5.0 115Browser/27.0.5.7",
            ...(form
              ? { "Content-Type": "application/x-www-form-urlencoded" }
              : {}),
            Referer: "https://115.com/",
          },
          redirect: "manual",
          signal: AbortSignal.timeout(15000),
          method: form ? "POST" : "GET",
          body: form ? new URLSearchParams(form) : undefined,
        });
        if (!r.ok) throw Error("http_" + r.status);
        return r.json().catch(() => {
          throw Error("invalid_json_115");
        });
      }
      const now = Math.floor(Date.now() / 1000);
      const ticket = async (id, exp, item) =>
        (await sign(JSON.stringify(["download", id, exp, item])))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replaceAll("=", "");
      if (signed) {
        const m = path.match(
          /^\/d\/([1-9]\d{0,23})\/(\d{10})\/([A-Za-z0-9_-]{43})$/,
        );
        if (!m) return fail("invalid_link", 403);
        const [, id, expiry, signature] = m,
          exp = Number(expiry);
        if (exp <= now) return fail("expired", 410);
        const stamp = new URL(req.url).searchParams.get("v");
        if (
          !stamp ||
          stamp.length !== 44 ||
          !equal(bytes(signature), bytes(await ticket(id, exp, stamp)))
        )
          return fail("invalid_link", 403);
        const info = await api(web + "files/get_info?file_id=" + id);
        const file = info.data?.[0];
        if (
          !info.state ||
          file?.fid !== id ||
          (await sign("stamp:" + (await entry(file)).item)) !== stamp
        )
          return fail("stale_link", 410);
        return await download(req, file, env.COOKIE);
      }
      function parseShare(value) {
        if (typeof value !== "string" || value.length > 4096) return null;
        const raw = value.trim();
        let url;
        try {
          url = new URL(raw);
        } catch {}
        let shareCode = "",
          receiveCode = "";
        if (
          url &&
          /^https?:$/.test(url.protocol) &&
          /(?:^|\.)115(?:\.com|cdn\.com)$/i.test(url.hostname)
        ) {
          const parts = url.pathname.split("/").filter(Boolean);
          if (parts.length >= 2 && parts[0].toLowerCase() === "s")
            shareCode = decodeURIComponent(parts[1]);
          else if (
            url.hostname.toLowerCase().startsWith("share.") &&
            parts.length
          )
            shareCode = decodeURIComponent(parts[0]);
          receiveCode =
            url.searchParams.get("password") ||
            url.searchParams.get("receive_code") ||
            url.searchParams.get("pwd") ||
            "";
        } else if (/^[A-Za-z0-9_-]{6,128}-[A-Za-z0-9]{1,32}$/.test(raw)) {
          const at = raw.lastIndexOf("-");
          shareCode = raw.slice(0, at);
          receiveCode = raw.slice(at + 1);
        }
        if (
          !/^[A-Za-z0-9_-]{6,128}$/.test(shareCode) ||
          !/^[A-Za-z0-9]{0,32}$/.test(receiveCode)
        )
          return null;
        return { shareCode, receiveCode };
      }
      function shareRows(d) {
        const rows = Array.isArray(d?.data)
          ? d.data
          : Array.isArray(d?.list)
            ? d.list
            : Array.isArray(d?.result)
              ? d.result
              : Array.isArray(d?.data?.list)
                ? d.data.list
                : [];
        return rows
          .map((f) => {
            const id = String(f.file_id ?? f.fid ?? f.cid ?? f.id ?? "");
            return {
              id,
              name: f.file_name ?? f.n ?? f.name ?? "",
              is_dir: Boolean(f.fc ?? f.is_dir ?? f.is_directory),
              size: f.file_size ?? f.s ?? null,
            };
          })
          .filter((f) => /^[1-9]\d{0,23}$/.test(f.id) && f.name);
      }
      async function shareApi(url, form) {
        const r = await fetch(url, {
          headers: {
            Cookie: env.COOKIE,
            "User-Agent": "Mozilla/5.0",
            Referer: "https://115.com/",
            Origin: "https://115.com",
            ...(form
              ? { "Content-Type": "application/x-www-form-urlencoded" }
              : {}),
          },
          method: form ? "POST" : "GET",
          body: form ? new URLSearchParams(form) : undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw Error("http_" + r.status);
        return r.json().catch(() => {
          throw Error("invalid_json_115");
        });
      }
      if (path === "/share/preview") {
        const share = parseShare(body.url);
        if (!share) return fail("invalid_share_url");
        const d = await shareApi(
          "https://115cdn.com/webapi/share/snap?_v=2&share_code=" +
            encodeURIComponent(share.shareCode) +
            "&receive_code=" +
            encodeURIComponent(share.receiveCode) +
            "&cid=&limit=1150&offset=0",
        );
        if (d.state === false) return denied(d);
        return reply({
          share_code: share.shareCode,
          receive_code: share.receiveCode,
          items: shareRows(d),
        });
      }
      if (path === "/share/receive") {
        const share = parseShare(body.url);
        if (!share) return fail("invalid_share_url");
        const fileIds = Array.isArray(body.file_ids)
          ? body.file_ids.map(String)
          : typeof body.file_id === "string"
            ? body.file_id.split(",").map((x) => x.trim())
            : [];
        if (
          !fileIds.length ||
          fileIds.length > 500 ||
          fileIds.some((id) => !/^[1-9]\d{0,23}$/.test(id))
        )
          return fail("file_ids_required");
        if (body.dir !== undefined) {
          const id = String(body.dir).split(".")[0];
          if (
            !/^\d{1,24}$/.test(id) ||
            !equal(bytes(await tag(id)), bytes(String(body.dir)))
          )
            return fail("invalid_dir");
          cid = id;
        }
        const d = await shareApi("https://115cdn.com/webapi/share/receive", {
          share_code: share.shareCode,
          receive_code: share.receiveCode,
          file_id: fileIds.join(","),
          cid,
        });
        if (d.state === false) return denied(d);
        return reply(
          { accepted: true, target_cid: cid, file_ids: fileIds, upstream: d },
          202,
        );
      }
      const denied = (d) =>
        reply(
          {
            error: "115_rejected",
            code: Number(d.errno || d.errcode || d.code || 0),
          },
          422,
        );
      if (path === "/quota") {
        if (body.dir !== undefined) return fail("unexpected_dir");
        const d = await api(web + "files/index_info?count_space_nums=1");
        if (!d.state) return denied(d);
        const space = d.data?.space_info;
        function size(field) {
          const n = space?.[field]?.size;
          return typeof n === "string" && n.trim() ? Number(n) : n;
        }
        const total_bytes = size("all_total"),
          used_bytes = size("all_use"),
          free_bytes = size("all_remain");
        if (
          ![total_bytes, used_bytes, free_bytes].every(
            (n) => Number.isSafeInteger(n) && n >= 0,
          ) ||
          !total_bytes
        )
          return fail("quota_unavailable", 502);
        return reply({
          total_bytes,
          used_bytes,
          free_bytes,
          used_percent: Number(((100 * used_bytes) / total_bytes).toFixed(2)),
        });
      }
      if (path === "/files" || path === "/search") {
        const offset = body.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0)
          return fail("invalid_offset");
        const search = path === "/search";
        if (
          search &&
          (typeof body.q !== "string" || !body.q.trim() || body.q.length > 120)
        )
          return fail("invalid_query");
        const params = new URLSearchParams({
          aid: 1,
          show_dir: 1,
          limit: 50,
          cid,
          offset,
        });
        if (search) {
          params.set("search_value", body.q.trim());
          params.set("count_folders", "1");
        }
        const d = await api(
          web + (search ? "files/search?" : "files?") + params,
        );
        if (!d.state) return denied(d);
        if (!search && String(d.cid ?? d.path?.at(-1)?.cid) !== cid)
          return fail("directory_mismatch", 409);
        return reply({
          total: d.count,
          items: await Promise.all(d.data.map(entry)),
        });
      }
      if (
        [
          "/delete",
          "/rename",
          "/move",
          "/copy",
          "/download",
          "/download/link",
          "/hash",
        ].includes(path)
      ) {
        const target = path === "/move" || path === "/copy";
        if (target && body.dir === undefined && body.root !== true)
          return fail("destination_required");
        if ((!target || body.root === true) && body.dir !== undefined)
          return fail("unexpected_dir");
        if (path === "/rename" && !validName(body.name))
          return fail("invalid_name");
        if (
          path === "/delete" &&
          (typeof body.confirm !== "string" || !body.confirm || body.permanent)
        )
          return fail("confirm_name_required");
        if (
          typeof body.item !== "string" ||
          !/^[1-9]\d{0,23}\.[a-zA-Z0-9+/]{43}=$/.test(body.item)
        )
          return fail("invalid_item");
        const id = body.item.split(".")[0];
        if (id === env.ROOT || id === cid) return fail("invalid_target");
        const info = await api(web + "files/get_info?file_id=" + id);
        if (!info.state || !info.data?.[0])
          return fail("item_unavailable", 409);
        const current = await entry(info.data[0]);
        if (!equal(bytes(current.item), bytes(body.item)))
          return fail("stale_item", 409);
        if (path === "/download" || path === "/download/link") {
          if (current.dir) return fail("file_required");
          if (path === "/download")
            return await download(req, info.data[0], env.COOKIE);
          const ttl = body.ttl_seconds ?? 900;
          if (!Number.isInteger(ttl) || ttl < 60 || ttl > 3600)
            return fail("invalid_ttl");
          const check = await download(
            new Request(req.url, { headers: { Range: "bytes=0-0" } }),
            info.data[0],
            env.COOKIE,
          );
          if (!check.ok) return check;
          await check.body?.cancel();
          const exp = now + ttl,
            stamp = await sign("stamp:" + current.item);
          const url = new URL(
            "/d/" + id + "/" + exp + "/" + (await ticket(id, exp, stamp)),
            req.url,
          );
          url.searchParams.set("v", stamp);
          return reply({
            url: url.href,
            expires_at: new Date(exp * 1000).toISOString(),
          });
        }
        if (path === "/hash") {
          if (current.dir) return fail("file_required");
          return reply({
            name: current.name,
            size: current.size,
            sha1: current.sha1,
          });
        }
        if (path === "/delete" && body.confirm !== current.name)
          return fail("name_mismatch", 409);
        if (target && current.dir && cid !== "0") {
          const dest = await api(web + "files?aid=1&limit=1&cid=" + cid);
          if (
            !dest.state ||
            !Array.isArray(dest.path) ||
            String(dest.cid) !== cid
          )
            return fail("invalid_destination", 409);
          if (dest.path.some((p) => String(p.cid) === id))
            return fail("descendant_destination", 409);
        }
        let d;
        if (path === "/delete")
          d = await api(web + "rb/delete", { "fid[0]": id });
        else if (path === "/rename")
          d = await api(web + "files/batch_rename", {
            fid: id,
            file_name: body.name,
            ["files_new_name[" + id + "]"]: body.name,
          });
        else d = await api(web + "files" + path, { pid: cid, "fid[0]": id });
        return d.state ? reply({ ok: true, action: path.slice(1) }) : denied(d);
      }
      if (path === "/mkdir") {
        const name = body.name;
        if (!validName(name)) return fail("invalid_name");
        const d = await api("https://webapi.115.com/files/add", {
          pid: cid,
          cname: name,
        });
        return d.state
          ? reply(await entry({ cid: String(d.cid), pid: cid, n: name }), 201)
          : denied(d);
      }
      const url = body.dry_run === true ? "invalid" : body.url;
      if (body.dry_run !== true)
        if (
          typeof url !== "string" ||
          url.length > 2048 ||
          /\s/.test(url) ||
          !/^(https?:\/\/[^/]+|ed2k:\/\/\|file\||magnet:\?xt=urn:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})(?:&|$))/i.test(
            url,
          )
        )
          return fail("invalid_url");
      const uid = env.COOKIE.match(/\bUID=(\d+)/)[1];
      const packet = encode({
        ac: "add_task_urls",
        wp_path_id: cid,
        app_ver: "27.0.5.7",
        uid,
        "url[0]": url,
      });
      const d = await api(
        "https://lixian.115.com/lixianssp/?ac=add_task_urls&t=" +
          Math.floor(Date.now() / 1000),
        { data: packet.data },
      );
      if (!d.data || typeof d.data !== "string") return denied(d);
      const result = packet.decode(d.data),
        task = result.result?.[0];
      if (body.dry_run === true && task?.state === false)
        return reply({ dry_run: true, upstream_code: task.errno });
      if (!d.state || !task?.info_hash || task.state === false)
        return denied(task || result);
      return reply({ accepted: true, hash: task.info_hash }, 202);
    } catch (e) {
      return fail(
        /^(http_[0-9]+|invalid_json_115)$/.test(e.message)
          ? e.message
          : "upstream_error",
        502,
      );
    }
  },
};
