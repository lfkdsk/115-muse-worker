// Node.js CLI. Local mode never contacts the Worker.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
const env = process.env;
async function main() {
  const [file, name = file && basename(file)] = process.argv.slice(2);
  if (!file) throw Error("usage: node upload-client.mjs FILE [NAME]");
  const local = env.UPLOAD_MODE === "local";
  if (!local && env.UPLOAD_MODE && env.UPLOAD_MODE !== "worker")
    throw Error("invalid UPLOAD_MODE");
  let cookie = env.COOKIE;
  if (local && env.OPENLIST_CONFIG) {
    const config = JSON.parse(await readFile(env.OPENLIST_CONFIG, "utf8"));
    const accounts = config.storages.filter((s) => s.driver === "115 Cloud");
    if (accounts.length !== 1)
      throw Error("expected exactly one 115 Cloud account");
    cookie = JSON.parse(accounts[0].addition).cookie;
  }
  if (local && !cookie) throw Error("missing COOKIE or OPENLIST_CONFIG");
  if (!local && (!env.API_KEY || !env.BASE_URL?.startsWith("https://")))
    throw Error("missing API_KEY or HTTPS BASE_URL");
  const rapid = env.RAPID_ONLY === "1";
  const { size } = await stat(file);
  if (!size) throw Error("empty file");
  const sha = createHash("sha1"),
    md5 = createHash("md5");
  for await (const chunk of createReadStream(file)) {
    sha.update(chunk);
    md5.update(chunk);
  }
  const input = {
    name,
    size,
    sha1: sha.digest("hex").toUpperCase(),
    md5_base64: md5.digest("base64"),
  };
  if (!local && env.DIR) input.dir = env.DIR;
  if (local && env.DIR) throw Error("local mode uses CID");
  if (!local && env.CID) throw Error("worker mode uses DIR");
  for (let n = 0; n < 4; n++) {
    let data;
    if (local) {
      const { init } = await import("./upload.mjs");
      data = (await init(cookie, env.CID ?? "0", input, rapid)).data;
    } else {
      const endpoint = new URL(
        rapid ? "/upload/rapid" : "/upload/init",
        env.BASE_URL,
      );
      const r = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + env.API_KEY,
          "Content-Type": "application/json",
          "User-Agent": "UploadClient/1.0",
        },
        body: JSON.stringify(input),
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      });
      data = await r.json();
      if (!r.ok)
        throw Error("worker " + r.status + " " + (data.error || "failed"));
    }
    if (data.error) throw Error(data.error);
    if (data.mode === "challenge") {
      const { start, end } = data;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start > end ||
        end >= size
      )
        throw Error("invalid range");
      const proof = createHash("sha1");
      for await (const chunk of createReadStream(file, { start, end }))
        proof.update(chunk);
      input.sign_key = data.sign_key;
      input.sign_val = proof.digest("hex").toUpperCase();
      continue;
    }
    if (data.mode === "rapid") {
      console.log("rapid");
      return;
    }
    if (data.mode === "upload_required") {
      console.log("upload_required");
      process.exitCode = 2;
      return;
    }
    if (
      rapid ||
      data.mode !== "put" ||
      !/^https:\/\/[a-z0-9-]+\.oss-cn-shenzhen\.aliyuncs\.com\//.test(data.url)
    )
      throw Error("unexpected target");
    const r = await fetch(data.url, {
      method: "PUT",
      headers: { ...data.headers, "Content-Length": String(size) },
      body: createReadStream(file),
      duplex: "half",
      redirect: "error",
    });
    if (!r.ok)
      throw Error("OSS " + r.status + " (check destination before retrying)");
    const result = await r.json();
    if (!result.state) throw Error("callback rejected");
    console.log("uploaded");
    return;
  }
  throw Error("too many range checks");
}
main().catch((e) => {
  console.error(
    e instanceof SyntaxError
      ? "Invalid config or upstream response"
      : e.message.slice(0, 100),
  );
  process.exitCode = 1;
});
