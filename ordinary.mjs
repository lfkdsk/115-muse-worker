import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { init } from "./upload.mjs";

const limit = 10 * 1024 ** 2;
const sha1 = (data) =>
  createHash("sha1").update(data).digest("hex").toUpperCase();
const reject = (error, status = 400) => ({ status, data: { error } });

export async function readUpload(req) {
  const type = req.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  const length = Number(req.headers.get("content-length") ?? -1);
  if (!Number.isSafeInteger(length) || length < 0)
    return reject("length_required", 411);
  if (length > limit + 16384) return reject("use_direct_upload", 413);
  let name, dir, content;
  try {
    if (type === "multipart/form-data") {
      const form = await req.formData();
      const files = form.getAll("file");
      if (files.length !== 1 || typeof files[0]?.arrayBuffer !== "function")
        return reject("one_file_required");
      name = form.get("name") ?? files[0].name;
      dir = form.get("dir") ?? undefined;
      content = new Uint8Array(await files[0].arrayBuffer());
    } else if (type === "application/octet-stream") {
      name = decodeURIComponent(req.headers.get("x-file-name") ?? "");
      dir = req.headers.get("x-dir") ?? undefined;
      content = new Uint8Array(await req.arrayBuffer());
    } else if (type === "application/json") {
      if (length > 2 * 1024 ** 2) return reject("use_multipart", 413);
      const body = await req.json();
      name = body.name;
      dir = body.dir;
      if (typeof body.base64 !== "string") return reject("base64_required");
      content = Buffer.from(body.base64, "base64");
      if (content.toString("base64") !== body.base64)
        return reject("invalid_base64");
    } else return reject("unsupported_media_type", 415);
  } catch {
    return reject("invalid_upload");
  }
  if (!content.length) return reject("empty_file");
  if (content.length > limit) return reject("use_direct_upload", 413);
  if (dir !== undefined && typeof dir !== "string")
    return reject("invalid_dir");
  return { name, dir, content };
}

export async function uploadFile(
  cookie,
  cid,
  { name, content },
  initialize = init,
) {
  const file = { name, size: content.length, sha1: sha1(content) };
  const input = {
    ...file,
    md5_base64: createHash("md5").update(content).digest("base64"),
  };
  for (let i = 0; i < 4; i++) {
    let result = await initialize(cookie, cid, input);
    // Only retry a failed metadata lookup before any write was attempted.
    if (result.data.error === "upload_info_upstream_http_525") {
      result = await initialize(cookie, cid, input);
    }
    const { data } = result;
    if (result.status !== 200) return result;
    if (data.mode === "challenge") {
      input.sign_key = data.sign_key;
      input.sign_val = sha1(content.subarray(data.start, data.end + 1));
      continue;
    }
    if (data.mode === "rapid")
      return { status: 201, data: { ...file, mode: "rapid" } };
    if (data.mode !== "put") return reject("unexpected_upload_mode", 502);
    try {
      const r = await fetch(data.url, {
        method: "PUT",
        body: content,
        headers: data.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(90000),
      });
      if (!r.ok) return reject("verify_destination", 502);
      const callback = await r.json();
      if (callback.state !== true && callback.state !== 1)
        return reject("verify_destination", 502);
      return { status: 201, data: { ...file, mode: "uploaded" } };
    } catch {
      return reject("verify_destination", 502);
    }
  }
  return reject("too_many_challenges", 502);
}
