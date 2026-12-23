const ua = "Mozilla/5.0 115Browser/27.0.5.7";
const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const fail = (error, status, code) =>
  Response.json({ error, code }, { status, headers });
export async function download(req, file, cookie) {
  if (!file.fid || !file.pc) return fail("file_required", 400);
  const range = req.headers.get("Range");
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))
    return fail("invalid_range", 416);
  const common = { "User-Agent": ua, Referer: "https://115.com/" };
  const api = await fetch(
    "https://webapi.115.com/files/download?pickcode=" +
      encodeURIComponent(file.pc),
    {
      headers: { ...common, Cookie: cookie },
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!api.ok) return fail("download_init_failed", 502, api.status);
  const data = await api.json();
  if (!data.state || !data.file_url)
    return fail(
      "download_unavailable",
      422,
      Number(data.msg_code || data.errno || data.errcode || data.code || 0),
    );
  const target = new URL(data.file_url);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.port ||
    !target.hostname.endsWith(".115.com")
  )
    return fail("unexpected_download_host", 502);
  // The web download ticket is scoped to .115.com. Never forward account cookies.
  const cookies =
    api.headers.getSetCookie?.() ?? api.headers.getAll("Set-Cookie");
  const ticket = cookies
    .filter(
      (v) =>
        /^[a-f0-9]{32}=/i.test(v) && /;\s*domain=\.?115\.com(?:;|$)/i.test(v),
    )
    .map((v) => v.split(";")[0])
    .join("; ");
  const response = await fetch(target.href, {
    headers: {
      ...common,
      ...(ticket ? { Cookie: ticket } : {}),
      ...(range ? { Range: range } : {}),
    },
    method: req.method === "HEAD" ? "HEAD" : "GET",
    redirect: "manual",
  });
  if (![200, 206].includes(response.status)) {
    await response.body?.cancel();
    return fail(
      "download_failed",
      response.status === 416 ? 416 : 502,
      response.status,
    );
  }
  const h = new Headers(headers);
  for (const k of ["Content-Length", "Content-Range", "Accept-Ranges"])
    if (response.headers.has(k)) h.set(k, response.headers.get(k));
  h.set("Content-Type", "application/octet-stream");
  h.set(
    "Content-Disposition",
    "attachment; filename*=UTF-8''" +
      encodeURIComponent(file.n).replace(
        /['()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16),
      ),
  );
  return new Response(response.body, { status: response.status, headers: h });
}
