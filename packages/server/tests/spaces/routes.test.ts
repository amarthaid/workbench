import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

let tmp: string;
vi.mock("../../src/spaces/dir", () => ({ spacesRoot: () => tmp }));

import { config } from "../../src/config";
import { registerSpaceRoutes, spaceCsp } from "../../src/spaces/routes";
import { WEBRTC_GUARD } from "../../src/spaces/webrtc-guard";
import { mint } from "../../src/spaces/pending";
import { mintSig, SIG_TTL_MS } from "../../src/spaces/sig";
import { getSpace, upsertSpace, deleteSpace } from "../../src/spaces/store";
import { SDK_SOURCE } from "../../src/spaces/sdk";
import { isServerOwnedSpacePath } from "../../src/portal";
import { resetSpacesDb, tarball, writeSpaceFiles } from "./helpers";

let app: FastifyInstance;
function cspFor(origins: string): string {
  return (
    "sandbox allow-scripts allow-forms; default-src 'none'; " +
    `script-src 'self' ${origins} 'unsafe-inline' 'unsafe-eval'; ` +
    `style-src 'self' ${origins} 'unsafe-inline'; ` +
    `img-src 'self' ${origins} data: blob:; ` +
    `font-src 'self' ${origins} data:; ` +
    `media-src 'self' ${origins} data: blob:; ` +
    "connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'; " +
    `frame-ancestors ${origins}`
  );
}

const saved = { server: config.SERVER_PUBLIC_URL, portal: config.PORTAL_URL };
// The default test layout: portal and server on different origins (dev).
const SPLIT = "https://wb.example.com https://portal.example.com";
const EXPECTED_CSP = cspFor(SPLIT);

beforeEach(async () => {
  config.SERVER_PUBLIC_URL = "https://wb.example.com/";
  config.PORTAL_URL = "https://portal.example.com";
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-routes-"));
  await resetSpacesDb();
  app = Fastify();
  await registerSpaceRoutes(app);
  await app.ready();
});
afterEach(async () => {
  config.SERVER_PUBLIC_URL = saved.server;
  config.PORTAL_URL = saved.portal;
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function upload(token: string, files: Array<{ name: string; content: string }>) {
  return app.inject({
    method: "POST",
    url: `/s/upload/${token}`,
    payload: await tarball(files),
    headers: { "content-type": "application/gzip" },
  });
}

async function seedSpace(name = "s1", owner = "u1") {
  await upsertSpace({ name, ownerId: owner, title: "T", tools: [], visibility: "org" });
}

describe("spaces/routes upload", () => {
  it("publishes a tarball, then a second use of the token 404s", async () => {
    await seedSpace();
    const before = (await getSpace("s1"))!.updatedAt;
    const { token } = await mint({ owner: "u1", name: "s1" });
    const res = await upload(token, [
      { name: "index.html", content: "<h1>hi</h1>" },
      { name: "app.js", content: "1" },
    ]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: "s1", url: `${config.PORTAL_URL}/s/s1` });
    expect(fs.readFileSync(path.join(tmp, "s1", "index.html"), "utf8")).toBe("<h1>hi</h1>");
    expect((await getSpace("s1"))!.updatedAt).toBeGreaterThanOrEqual(before);
    expect((await upload(token, [{ name: "index.html", content: "x" }])).statusCode).toBe(404);
  });

  it("requires a root index.html and keeps the live tree on failure", async () => {
    await seedSpace();
    writeSpaceFiles(tmp, "s1", { "index.html": "live" });
    const { token } = await mint({ owner: "u1", name: "s1" });
    const res = await upload(token, [{ name: "page.html", content: "x" }]);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "NO_INDEX" });
    expect(fs.readFileSync(path.join(tmp, "s1", "index.html"), "utf8")).toBe("live");
  });

  it("rejects traversal in the archive", async () => {
    await seedSpace();
    const { token } = await mint({ owner: "u1", name: "s1" });
    const res = await upload(token, [{ name: "../escape.html", content: "x" }, { name: "index.html", content: "x" }]);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_PATH" });
    expect(fs.existsSync(path.join(tmp, "escape.html"))).toBe(false);
  });

  it("413s an archive over SPACES_MAX_BYTES", async () => {
    await seedSpace();
    const prev = config.SPACES_MAX_BYTES;
    config.SPACES_MAX_BYTES = 10;
    try {
      const { token } = await mint({ owner: "u1", name: "s1" });
      const res = await upload(token, [{ name: "index.html", content: "x".repeat(100) }]);
      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({ error: "TOO_LARGE" });
    } finally {
      config.SPACES_MAX_BYTES = prev;
    }
  });

  it("defaults to 50 MiB and 1000 files for Spaces, 5 MiB for jots", () => {
    expect(config.SPACES_MAX_BYTES).toBe(52_428_800);
    expect(config.SPACES_MAX_FILES).toBe(1000);
    expect(config.JOTS_MAX_BYTES).toBe(5_242_880);
  });

  it("accepts a 6 MiB bundle (over the jot cap) with a video in it", async () => {
    await seedSpace();
    const { token } = await mint({ owner: "u1", name: "s1" });
    const res = await upload(token, [
      { name: "index.html", content: "<video src=explainer.mp4 controls></video>" },
      { name: "explainer.mp4", content: "v".repeat(6 * 1024 * 1024) },
    ]);
    expect(res.statusCode).toBe(200);
    expect(fs.statSync(path.join(tmp, "s1", "explainer.mp4")).size).toBe(6 * 1024 * 1024);
  });

  it("ignores JOTS_MAX_* for Spaces", async () => {
    await seedSpace();
    const prev = { b: config.JOTS_MAX_BYTES, f: config.JOTS_MAX_FILES };
    config.JOTS_MAX_BYTES = 10;
    config.JOTS_MAX_FILES = 1;
    try {
      const { token } = await mint({ owner: "u1", name: "s1" });
      const res = await upload(token, [{ name: "index.html", content: "x".repeat(100) }, { name: "a.js", content: "1" }]);
      expect(res.statusCode).toBe(200);
    } finally {
      config.JOTS_MAX_BYTES = prev.b;
      config.JOTS_MAX_FILES = prev.f;
    }
  });

  it("413s over SPACES_MAX_FILES", async () => {
    await seedSpace();
    const prev = config.SPACES_MAX_FILES;
    config.SPACES_MAX_FILES = 1;
    try {
      const { token } = await mint({ owner: "u1", name: "s1" });
      const res = await upload(token, [{ name: "index.html", content: "x" }, { name: "a.js", content: "1" }]);
      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({ error: "TOO_MANY_FILES" });
    } finally {
      config.SPACES_MAX_FILES = prev;
    }
  });

  it("413s a patch whose merged tree passes SPACES_MAX_BYTES, keeping the live tree", async () => {
    await seedSpace();
    writeSpaceFiles(tmp, "s1", { "index.html": "x".repeat(60) });
    const prev = config.SPACES_MAX_BYTES;
    config.SPACES_MAX_BYTES = 100;
    try {
      const { token } = await mint({ owner: "u1", name: "s1", mode: "patch" });
      const res = await upload(token, [{ name: "more.js", content: "y".repeat(60) }]);
      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({ error: "TOO_LARGE" });
      expect(fs.existsSync(path.join(tmp, "s1", "more.js"))).toBe(false);
    } finally {
      config.SPACES_MAX_BYTES = prev;
    }
  });

  it("400s an archive whose paths collide, cleans up and keeps serving", async () => {
    await seedSpace();
    writeSpaceFiles(tmp, "s1", { "index.html": "live", a: "file" });
    const full = await mint({ owner: "u1", name: "s1" });
    const r1 = await upload(full.token, [{ name: "index.html", content: "x" }, { name: "b", content: "1" }, { name: "b/c", content: "2" }]);
    expect(r1.statusCode).toBe(400);
    expect(r1.json()).toEqual({ error: "BAD_ARCHIVE" });
    // A patch whose file sits under a live file.
    const patch = await mint({ owner: "u1", name: "s1", mode: "patch" });
    const r2 = await upload(patch.token, [{ name: "a/b", content: "2" }]);
    expect(r2.statusCode).toBe(400);
    expect(r2.json()).toEqual({ error: "BAD_ARCHIVE" });
    expect(fs.readdirSync(tmp).filter((d) => d.includes(".up-"))).toEqual([]);
    expect(fs.readFileSync(path.join(tmp, "s1", "index.html"), "utf8")).toBe("live");
    const again = await app.inject({ method: "GET", url: `/s/s1/app/${mintSig("s1", "u1")}/` });
    expect(again.statusCode).toBe(200);
  });

  it("patch overlays, applies deletes, and keeps unmentioned files", async () => {
    await seedSpace();
    writeSpaceFiles(tmp, "s1", { "index.html": "old", "keep.js": "k", "gone.js": "g" });
    const { token } = await mint({ owner: "u1", name: "s1", mode: "patch", deletes: ["gone.js"] });
    const res = await upload(token, [{ name: "index.html", content: "new" }]);
    expect(res.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(tmp, "s1", "index.html"), "utf8")).toBe("new");
    expect(fs.existsSync(path.join(tmp, "s1", "keep.js"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "s1", "gone.js"))).toBe(false);
  });

  it("404s when the Space was deleted after mint, 403s when it changed owner", async () => {
    await seedSpace();
    const a = await mint({ owner: "u1", name: "s1" });
    await deleteSpace("s1");
    expect((await upload(a.token, [{ name: "index.html", content: "x" }])).statusCode).toBe(404);
    await seedSpace("s1", "u2");
    const b = await mint({ owner: "u1", name: "s1" });
    expect((await upload(b.token, [{ name: "index.html", content: "x" }])).statusCode).toBe(403);
  });
});

describe("spaces/routes app files", () => {
  beforeEach(async () => {
    await seedSpace();
    writeSpaceFiles(tmp, "s1", { "index.html": "<p>space</p>", "js/app.js": "run()", "sub/index.html": "sub" });
  });

  it("serves with a valid sig and the exact headers", async () => {
    const sig = mintSig("s1", "u1");
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/` });
    expect(res.statusCode).toBe(200);
    // The WebRTC guard runs before any author script; nothing else changes.
    expect(res.body).toBe(`<script>${WEBRTC_GUARD}</script><p>space</p>`);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["content-security-policy"]).toBe(EXPECTED_CSP);
    expect(spaceCsp()).toBe(EXPECTED_CSP);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["cache-control"]).toBe("private, no-store");

    const js = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/js/app.js` });
    expect(js.statusCode).toBe(200);
    expect(js.body).toBe("run()");
    expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(js.headers["content-security-policy"]).toBe(EXPECTED_CSP);

    const dir = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/sub/` });
    expect(dir.body).toBe(`<script>${WEBRTC_GUARD}</script>sub`);
  });

  it("the CSP lists the server and portal origins, once each", async () => {
    expect(spaceCsp()).toBe(cspFor(SPLIT));
    config.PORTAL_URL = "https://wb.example.com";
    expect(spaceCsp()).toBe(cspFor("https://wb.example.com"));
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${mintSig("s1", "u1")}/` });
    expect(res.headers["content-security-policy"]).toBe(cspFor("https://wb.example.com"));
  });

  it("redirects a directory without a trailing slash, keeping the query", async () => {
    const sig = mintSig("s1", "u1");
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/sub?x=1&y=2` });
    expect(res.statusCode).toBe(301);
    expect(res.headers["location"]).toBe(`/s/s1/app/${sig}/sub/?x=1&y=2`);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    const plain = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/sub` });
    expect(plain.headers["location"]).toBe(`/s/s1/app/${sig}/sub/`);
  });

  it("never redirects a directory that would 404, or with a bad sig", async () => {
    fs.mkdirSync(path.join(tmp, "s1", "noindex"));
    const sig = mintSig("s1", "u1");
    expect((await app.inject({ method: "GET", url: `/s/s1/app/${sig}/noindex` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/s/s1/app/${sig}/nothere` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/s/s1/app/bad/sub" })).statusCode).toBe(404);
  });

  it("serves a sig for a user id far past find-my-way's 100-char param cap", async () => {
    const sig = mintSig("s1", "x".repeat(300));
    expect(sig.length).toBeGreaterThan(100);
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/` });
    expect(res.statusCode).toBe(200);
  });

  it("404s a sig with no trailing path segment", async () => {
    expect((await app.inject({ method: "GET", url: `/s/s1/app/${mintSig("s1", "u1")}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/s/s1/app/" })).statusCode).toBe(404);
  });

  it("404s a bad, expired, other-Space or other-user sig", async () => {
    const good = mintSig("s1", "u1");
    const expired = mintSig("s1", "u1", Date.now() - SIG_TTL_MS - 1000);
    const otherSpace = mintSig("s2", "u1");
    const [e, , m] = good.split(".");
    const otherUser = [e, Buffer.from("u2").toString("base64url"), m].join(".");
    for (const sig of ["nope", expired, otherSpace, otherUser]) {
      const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/` });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain("space");
    }
  });

  it("a sig minted for another viewer still serves only that Space's files", async () => {
    // The sig is a capability for files, not data: any valid viewer sig works.
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${mintSig("s1", "u2")}/` });
    expect(res.statusCode).toBe(200);
  });

  it("blocks traversal out of the Space directory", async () => {
    writeSpaceFiles(tmp, "secret", { "index.html": "secret" });
    const sig = mintSig("s1", "u1");
    for (const p of ["..%2fsecret%2findex.html", "%2e%2e/secret/index.html", "../secret/index.html"]) {
      const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/${p}` });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain("secret");
    }
  });

  it("404s a Space with no upload yet, and an unknown file", async () => {
    await seedSpace("empty");
    expect((await app.inject({ method: "GET", url: `/s/empty/app/${mintSig("empty", "u1")}/` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/s/s1/app/${mintSig("s1", "u1")}/missing.js` })).statusCode).toBe(404);
  });
});

describe("spaces/routes streaming, ranges and caching", () => {
  // 64 KiB of known bytes standing in for an MP4.
  const VIDEO = Buffer.from(Array.from({ length: 65536 }, (_, i) => i % 251));
  beforeEach(async () => {
    await seedSpace();
    writeSpaceFiles(tmp, "s1", { "index.html": '<video src="explainer.mp4" controls></video>', "app.js": "run()" });
    fs.writeFileSync(path.join(tmp, "s1", "explainer.mp4"), VIDEO);
  });

  it("serves a Range of an mp4 as 206 with every Space header kept", async () => {
    const sig = mintSig("s1", "u1");
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/explainer.mp4`, headers: { range: "bytes=1000-1999" } });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.equals(VIDEO.subarray(1000, 2000))).toBe(true);
    expect(res.headers["content-range"]).toBe(`bytes 1000-1999/${VIDEO.length}`);
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(res.headers["content-security-policy"]).toBe(EXPECTED_CSP);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["etag"]).toBeDefined();
  });

  it("serves the whole mp4 without a Range, and HEAD with no body", async () => {
    const sig = mintSig("s1", "u1");
    const full = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/explainer.mp4` });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(VIDEO)).toBe(true);
    expect(full.headers["content-length"]).toBe(String(VIDEO.length));
    const head = await app.inject({ method: "HEAD", url: `/s/s1/app/${sig}/explainer.mp4` });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe("");
    expect(head.headers["content-length"]).toBe(String(VIDEO.length));
    expect(head.headers["content-security-policy"]).toBe(EXPECTED_CSP);
  });

  it("416s a range past the end, still with the Space headers", async () => {
    const sig = mintSig("s1", "u1");
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/explainer.mp4`, headers: { range: "bytes=999999-" } });
    expect(res.statusCode).toBe(416);
    expect(res.headers["content-range"]).toBe(`bytes */${VIDEO.length}`);
    expect(res.headers["content-security-policy"]).toBe(EXPECTED_CSP);
  });

  it("HTML stays private, no-store; media, images, fonts and captions cache for an hour", async () => {
    const sig = mintSig("s1", "u1");
    const html = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/` });
    expect(html.headers["cache-control"]).toBe("private, no-store");
    const index = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/index.html` });
    expect(index.headers["cache-control"]).toBe("private, no-store");
    for (const f of ["explainer.mp4", "voice.mp3", "logo.png", "font.woff2", "captions.vtt"]) {
      fs.writeFileSync(path.join(tmp, "s1", f), "x");
      const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/${f}` });
      expect(res.headers["cache-control"], f).toBe("private, max-age=3600");
    }
  });

  it("code and data revalidate every time (a redeploy within one open is never stale)", async () => {
    const sig = mintSig("s1", "u1");
    for (const f of ["app.js", "style.css", "data.json", "app.js.map", "mod.wasm", "notes.txt", "blob.bin"]) {
      fs.writeFileSync(path.join(tmp, "s1", f), "x");
      const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/${f}` });
      expect(res.headers["cache-control"], f).toBe("private, no-cache");
      expect(res.headers["etag"], f).toBeDefined();
    }
    // A redeploy of app.js inside the same open (same sig) is seen at once.
    const url = `/s/s1/app/${sig}/app.js`;
    const etag = (await app.inject({ method: "GET", url })).headers["etag"] as string;
    expect((await app.inject({ method: "GET", url, headers: { "if-none-match": etag } })).statusCode).toBe(304);
    fs.writeFileSync(path.join(tmp, "s1", "app.js"), "redeployed()");
    const after = await app.inject({ method: "GET", url, headers: { "if-none-match": etag } });
    expect(after.statusCode).toBe(200);
    expect(after.body).toBe("redeployed()");
  });

  it("never caches a file past the sig's own expiry", async () => {
    // A sig with ten minutes left.
    const sig = mintSig("s1", "u1", Date.now() - SIG_TTL_MS + 10 * 60 * 1000);
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/explainer.mp4` });
    const m = /^private, max-age=(\d+)$/.exec(res.headers["cache-control"] as string);
    expect(m).not.toBeNull();
    const age = Number(m![1]);
    expect(age).toBeLessThanOrEqual(600);
    expect(age).toBeGreaterThan(590);
  });

  it("a 416 is private, no-store with no validators", async () => {
    const sig = mintSig("s1", "u1");
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/app.js`, headers: { range: "bytes=999999-" } });
    expect(res.statusCode).toBe(416);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.headers["etag"]).toBeUndefined();
    expect(res.headers["last-modified"]).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)("a file that stats but cannot be opened is a 404 with no-store", async () => {
    const p = path.join(tmp, "s1", "app.js");
    fs.chmodSync(p, 0o000);
    try {
      const res = await app.inject({ method: "GET", url: `/s/s1/app/${mintSig("s1", "u1")}/app.js` });
      expect(res.statusCode).toBe(404);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.headers["etag"]).toBeUndefined();
    } finally {
      fs.chmodSync(p, 0o644);
    }
  });

  it("answers a matching If-None-Match with 304", async () => {
    const sig = mintSig("s1", "u1");
    const url = `/s/s1/app/${sig}/explainer.mp4`;
    const etag = (await app.inject({ method: "GET", url })).headers["etag"] as string;
    const res = await app.inject({ method: "GET", url, headers: { "if-none-match": etag } });
    expect(res.statusCode).toBe(304);
    expect(res.body).toBe("");
  });

  it("does not stream a file whose sig is bad", async () => {
    const res = await app.inject({ method: "GET", url: "/s/s1/app/nope/explainer.mp4", headers: { range: "bytes=0-1" } });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-range"]).toBeUndefined();
  });

  it("serves a symlink that stays inside the Space, from its real file", async () => {
    fs.symlinkSync(path.join(tmp, "s1", "app.js"), path.join(tmp, "s1", "alias.js"));
    const res = await app.inject({ method: "GET", url: `/s/s1/app/${mintSig("s1", "u1")}/alias.js` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("run()");
  });

  it("404s a symlink that points out of the Space directory", async () => {
    fs.writeFileSync(path.join(tmp, "outside-secret.txt"), "secret");
    fs.symlinkSync(path.join(tmp, "outside-secret.txt"), path.join(tmp, "s1", "leak.txt"));
    fs.mkdirSync(path.join(tmp, "other"));
    fs.writeFileSync(path.join(tmp, "other", "index.html"), "secret");
    fs.symlinkSync(path.join(tmp, "other"), path.join(tmp, "s1", "linkdir"));
    const sig = mintSig("s1", "u1");
    for (const p of ["leak.txt", "linkdir/", "linkdir/index.html"]) {
      const res = await app.inject({ method: "GET", url: `/s/s1/app/${sig}/${p}` });
      expect(res.statusCode, p).toBe(404);
      expect(res.body, p).not.toContain("secret");
    }
  });
});

describe("spaces/routes SDK and route ownership", () => {
  it("serves the SDK with the strict headers, revalidated on every load", async () => {
    const res = await app.inject({ method: "GET", url: "/s/_sdk/workbench.js" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(SDK_SOURCE);
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(res.headers["content-security-policy"]).toBe(EXPECTED_CSP);
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    // A CDN or browser must not keep an old SDK after a deploy: always ask, a matching ETag answers 304.
    expect(res.headers["cache-control"]).toBe("public, no-cache");
    expect(res.headers["etag"]).toMatch(/^"[0-9a-f]{16,}"$/);
  });

  it("answers 304 for the SDK when the ETag still matches, and the full SDK when it does not", async () => {
    const first = await app.inject({ method: "GET", url: "/s/_sdk/workbench.js" });
    const etag = String(first.headers["etag"]);
    const same = await app.inject({ method: "GET", url: "/s/_sdk/workbench.js", headers: { "if-none-match": etag } });
    expect(same.statusCode).toBe(304);
    expect(same.body).toBe("");
    expect(same.headers["cache-control"]).toBe("public, no-cache");
    const other = await app.inject({ method: "GET", url: "/s/_sdk/workbench.js", headers: { "if-none-match": '"stale"' } });
    expect(other.statusCode).toBe(200);
    expect(other.body).toBe(SDK_SOURCE);
  });

  it("registers nothing for /s/:name or /s/:name/ (the SPA owns them)", async () => {
    await seedSpace();
    writeSpaceFiles(tmp, "s1", { "index.html": "x" });
    expect((await app.inject({ method: "GET", url: "/s/s1" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/s/s1/" })).statusCode).toBe(404);
  });

  it("the portal fallback leaves /s/<name> to the SPA and keeps server paths non-HTML", () => {
    expect(isServerOwnedSpacePath("/s/pr-timeline")).toBe(false);
    expect(isServerOwnedSpacePath("/s/pr-timeline/")).toBe(false);
    expect(isServerOwnedSpacePath("/s/_sdk/missing.js")).toBe(true);
    expect(isServerOwnedSpacePath("/s/upload/abc")).toBe(true);
    expect(isServerOwnedSpacePath("/s/pr-timeline/app/sig/x.js")).toBe(true);
    expect(isServerOwnedSpacePath("/s/pr-timeline/app")).toBe(true);
    expect(isServerOwnedSpacePath("/spaces")).toBe(false);
  });
});
