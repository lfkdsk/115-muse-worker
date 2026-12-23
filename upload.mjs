// Upload protocol adapted from SheltonZhu/115driver v1.3.5 (licenses/115driver.txt).
import { Buffer } from "node:buffer";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { weierstrass } from "@noble/curves/abstract/weierstrass.js";
import { cbc } from "@noble/ciphers/aes.js";
import lz4 from "lz4js";

const version = "36.0.1";
const digest = (s, alg = "sha1") => createHash(alg).update(s).digest("hex");
const md5 = (s) => digest(s, "md5");
const p = (1n << 224n) - (1n << 96n) + 1n;
const Point = weierstrass({
  p,
  a: p - 3n,
  h: 1n,
  n: 0xffffffffffffffffffffffffffff16a2e0b8f03e13dd29455c5c2a3dn,
  b: 0xb4050a850c04b3abf54132565044b0b7d7bfd8ba270b39432355ffb4n,
  Gx: 0xb70e0cbd6bb4bf7f321390b94a03c1d356c21122343280d6115c1d21n,
  Gy: 0xbd376388b5f723fb4c22dfe6cd4375a05a07476444d5819985007e34n,
});
const peer = Point.fromHex(
  "0457a29257cd2320e5d6d143322fa4bb8a3cf9d3cc623ef5edac62b7678a89c91a83ba800d6129f522d034c895dd2465243addc250953beeba",
);
function envelope(t, form) {
  let sk;
  do {
    sk = BigInt("0x" + randomBytes(28).toString("hex"));
  } while (!sk || sk >= Point.Fn.ORDER);
  const pub = Buffer.from([29, ...Point.BASE.multiply(sk).toBytes(true)]);
  const secret = Buffer.from(peer.multiply(sk).toBytes(true)).subarray(1);
  const key = secret.subarray(0, 16),
    iv = secret.subarray(-16);
  const ec = Buffer.alloc(48);
  pub.copy(ec, 0, 0, 15);
  pub.copy(ec, 24, 15);
  ec[16] = 115;
  ec[40] = 1;
  ec.writeUInt32LE(t >>> 0, 20);
  for (const section of [ec.subarray(0, 24), ec.subarray(24, 44)]) {
    const mask = randomBytes(1)[0];
    for (let i = 0; i < section.length; i++) section[i] ^= mask;
  }
  let crc = -1;
  for (const v of Buffer.concat([
    Buffer.from("^j>WD3Kr?J2gLFjD4W2y@"),
    ec.subarray(0, 44),
  ])) {
    crc ^= v;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  ec.writeUInt32LE(~crc >>> 0, 44);
  const c = cbc(key, iv);
  const sorted = new URLSearchParams(form);
  sorted.sort();
  const body = c.encrypt(Buffer.from(sorted.toString()));
  return {
    body,
    token: encodeURIComponent(ec.toString("base64")),
    decode(raw) {
      const block = Buffer.from(
        cbc(key, iv, { disablePadding: true }).decrypt(
          raw.subarray(0, raw.length - (raw.length % 16)),
        ),
      );
      const length = block.readUInt16LE();
      if (!length || length > block.length - 2) throw Error("bad_block");
      const out = Buffer.alloc(65536);
      const n = lz4.decompressBlock(block, out, 2, length, 0);
      if (n < 1 || n > out.length) throw Error("bad_response");
      return JSON.parse(out.subarray(0, n).toString());
    },
  };
}
async function request(cookie, url, body) {
  const r = await fetch(url, {
    headers: {
      Cookie: cookie,
      "User-Agent": "Mozilla/5.0 115Browser/" + version,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    method: body === undefined ? "GET" : "POST",
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw Error("upstream_http_" + r.status);
  return r;
}
export async function init(cookie, cid, input, rapidOnly = false) {
  const { name, size, sha1, md5_base64, sign_key = "", sign_val = "" } = input;
  const fail = (error, status = 400, code) => ({
    status,
    data: { error, code },
  });
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 120 ||
    /[\\/\x00-\x1f]/.test(name) ||
    /^\.{1,2}$/.test(name) ||
    !/^\d{1,24}$/.test(cid)
  )
    return fail("invalid_name_or_dir");
  if (!Number.isSafeInteger(size) || size <= 0) return fail("invalid_size");
  if (typeof sha1 !== "string" || !/^[a-f0-9]{40}$/i.test(sha1))
    return fail("invalid_sha1");
  if (
    !rapidOnly &&
    (typeof md5_base64 !== "string" ||
      !/^[A-Za-z0-9+/]{22}==$/.test(md5_base64))
  )
    return fail("invalid_md5");
  if (
    typeof sign_key !== "string" ||
    typeof sign_val !== "string" ||
    sign_key.length > 512 ||
    !!sign_key !== !!sign_val ||
    (sign_val && !/^[a-f0-9]{40}$/i.test(sign_val))
  )
    return fail("invalid_proof");
  let stage = "info";
  try {
    const info = await (
      await request(cookie, "https://proapi.115.com/app/uploadinfo", "")
    ).json();
    if (!info.user_id || !info.userkey)
      return fail("upload_unavailable", 422, info.errno);
    if (info.size_limit > 0 && size > Number(info.size_limit))
      return fail("size_limit", 413);
    const userid = String(info.user_id),
      fileid = sha1.toUpperCase(),
      target = "U_1_" + cid,
      t = Math.floor(Date.now() / 1000);
    stage = "digest";
    const sig = digest(
      info.userkey + digest(userid + fileid + target + "0") + "000000",
    ).toUpperCase();
    const token = md5(
      "Qclm8MGWUv59TnrR0XPg" +
        fileid +
        size +
        sign_key +
        sign_val.toUpperCase() +
        userid +
        t +
        md5(userid) +
        version,
    );
    stage = "envelope";
    const packet = envelope(t, {
      appid: 0,
      appversion: version,
      userid,
      filename: name,
      filesize: size,
      fileid,
      target,
      sig,
      t,
      token,
      ...(sign_key ? { sign_key, sign_val: sign_val.toUpperCase() } : {}),
    });
    stage = "submit";
    const resp = await request(
      cookie,
      "https://uplb.115.com/4.0/initupload.php?k_ec=" + packet.token,
      packet.body,
    );
    stage = "decode";
    const d = packet.decode(Buffer.from(await resp.arrayBuffer()));
    if (+d.status === 7) {
      const m = /^(\d+)-(\d+)$/.exec(d.sign_check);
      if (!d.sign_key || !m || +m[1] > +m[2] || +m[2] >= size)
        throw Error("bad_range");
      return {
        status: 200,
        data: {
          mode: "challenge",
          sign_key: d.sign_key,
          start: +m[1],
          end: +m[2],
        },
      };
    }
    if (+d.status === 2)
      return { status: 200, data: { mode: "rapid", sha1: fileid } };
    if (+d.status !== 1) return fail("init_rejected", 422, d.statuscode);
    if (rapidOnly) return { status: 200, data: { mode: "upload_required" } };
    if (size > 5 * 1024 ** 3) return fail("multipart_required", 413);
    stage = "storage";
    const sts = await (
      await request(cookie, "https://uplb.115.com/3.0/gettoken.php")
    ).json();
    if (
      !sts.AccessKeySecret ||
      !sts.SecurityToken ||
      (!sts.AccessKeyId && !sts.AccessKeyID)
    )
      throw Error("missing_sts");
    stage = "ticket";
    return { status: 200, data: putTicket(d, sts, md5_base64) };
  } catch (e) {
    const reason = /^upstream_http_\d+$/.test(e.message) ? e.message : e.name;
    return fail("upload_" + stage + "_" + reason, 502);
  }
}
function putTicket({ bucket, object, callback }, sts, checksum) {
  if (
    !/^[a-z0-9-]+$/.test(bucket) ||
    !/^[-a-zA-Z0-9_./]+$/.test(object) ||
    object.includes("..")
  )
    throw Error("bad_object");
  const date = new Date().toUTCString();
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-MD5": checksum,
    "x-oss-callback": Buffer.from(callback.callback).toString("base64"),
    "x-oss-callback-var": Buffer.from(callback.callback_var).toString("base64"),
    "x-oss-date": date,
    "x-oss-security-token": sts.SecurityToken,
  };
  const canonical = Object.keys(headers)
    .filter((k) => k.startsWith("x-oss-"))
    .sort()
    .map((k) => k + ":" + headers[k] + "\n")
    .join("");
  const msg = [
    "PUT",
    checksum,
    headers["Content-Type"],
    date,
    canonical + "/" + bucket + "/" + object,
  ].join("\n");
  const sig = createHmac("sha1", sts.AccessKeySecret)
    .update(msg)
    .digest("base64");
  headers.Authorization =
    "OSS " + (sts.AccessKeyId || sts.AccessKeyID) + ":" + sig;
  return {
    mode: "put",
    url: "https://" + bucket + ".oss-cn-shenzhen.aliyuncs.com/" + object,
    headers,
  };
}
