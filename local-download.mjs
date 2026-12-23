// Read-only loopback adapter. Keep credentials in the local process.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readFileSync } from "node:fs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import worker from "./worker.mjs";

crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const {
  OPENLIST_CONFIG,
  API_KEY,
  API_KEY_FILE,
  ROOT = "0",
  PORT = "15115",
} = process.env;
let cookie = process.env.COOKIE;
if (OPENLIST_CONFIG) {
  const config = JSON.parse(readFileSync(OPENLIST_CONFIG, "utf8"));
  const drives = config.storages.filter((d) => d.driver === "115 Cloud");
  if (drives.length !== 1) throw Error("Expected one 115 Cloud account");
  cookie = JSON.parse(drives[0].addition).cookie;
}
const key = API_KEY_FILE ? readFileSync(API_KEY_FILE, "utf8").trim() : API_KEY;
if (!key || !cookie || !/^\d{1,24}$/.test(ROOT) || !/^\d{1,5}$/.test(PORT))
  throw Error("Check API_KEY, COOKIE, ROOT and PORT");
const env = {
  API_KEY: key,
  MUSE_KEY: key,
  COOKIE: cookie,
  ROOT,
  SIGN_KEY: randomUUID(),
};
const address = "127.0.0.1:" + PORT;
const routes = new Set([
  "/files",
  "/search",
  "/hash",
  "/download",
  "/download/link",
]);
createServer(async (req, res) => {
  try {
    if (
      req.headers.host !== address ||
      req.headers.origin ||
      !req.url.startsWith("/") ||
      req.url.startsWith("//")
    ) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL("http://" + address + req.url);
    if (
      !(routes.has(url.pathname) && req.method === "POST") &&
      !(url.pathname.startsWith("/d/") && ["GET", "HEAD"].includes(req.method))
    ) {
      res.writeHead(404).end();
      return;
    }
    const headers = new Headers();
    for (const k of ["authorization", "content-type", "range"])
      if (req.headers[k]) headers.set(k, req.headers[k]);
    let body;
    if (req.method === "POST") {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 8192) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
      headers.set("content-length", String(length));
    }
    const result = await worker.fetch(
      new Request(url, { method: req.method, headers, body }),
      env,
    );
    res.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body && req.method !== "HEAD")
      await pipeline(Readable.fromWeb(result.body), res);
    else res.end();
  } catch {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  }
}).listen(Number(PORT), "127.0.0.1", () => console.log("http://" + address));
