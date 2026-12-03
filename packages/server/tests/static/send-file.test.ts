import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { sendFile, realpathInside } from "../../src/static/send-file";

let tmp: string;
let app: FastifyInstance;
let file: string;
let empty: string;
let big: string;
const BODY = "0123456789abcdefghij"; // 20 bytes
const BIG_BYTES = 32 * 1024 * 1024;

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "send-file-")));
  file = path.join(tmp, "clip.mp4");
  fs.writeFileSync(file, BODY);
  fs.utimesSync(file, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z"));
  empty = path.join(tmp, "empty.bin");
  fs.writeFileSync(empty, "");
  big = path.join(tmp, "big.bin");
  fs.writeFileSync(big, Buffer.alloc(BIG_BYTES, 7));
  fs.mkdirSync(path.join(tmp, "dir"));

  app = Fastify();
  app.get<{ Params: { "*": string } }>("/f/*", async (req, reply) => {
    const target = path.join(tmp, req.params["*"]);
    const sent = sendFile(req, reply, target, {
      contentType: "video/mp4",
      cacheControl: "private, max-age=60",
    });
    return sent ?? reply.code(404).send("missing");
  });
  app.get("/nolm", async (req, reply) =>
    sendFile(req, reply, file, { contentType: "video/mp4", lastModified: false })
  );
  await app.ready();
});

afterAll(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
  app.inject({ method, url, headers });

describe("static/send-file full responses", () => {
  it("serves the whole file with length, ranges, validators and cache-control", async () => {
    const res = await get("/f/clip.mp4");
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(BODY);
    expect(res.headers["content-length"]).toBe("20");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(res.headers["cache-control"]).toBe("private, max-age=60");
    expect(res.headers["etag"]).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(res.headers["last-modified"]).toBe("Fri, 02 Jan 2026 03:04:05 GMT");
    expect(res.headers["content-range"]).toBeUndefined();
  });

  it("returns null for a missing file or a directory so the caller answers", async () => {
    expect((await get("/f/nope.mp4")).statusCode).toBe(404);
    expect((await get("/f/dir")).body).toBe("missing");
  });

  it("omits Last-Modified when asked, keeping the ETag", async () => {
    const res = await get("/nolm");
    expect(res.headers["last-modified"]).toBeUndefined();
    expect(res.headers["etag"]).toBeDefined();
  });

  it("answers HEAD with the headers and no body", async () => {
    const res = await get("/f/clip.mp4", {}, "HEAD");
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("");
    expect(res.headers["content-length"]).toBe("20");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["etag"]).toBeDefined();
  });

  it("serves an empty file as 200 with length 0", async () => {
    const res = await get("/f/empty.bin");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-length"]).toBe("0");
    expect(res.body).toBe("");
  });
});

describe("static/send-file ranges", () => {
  it("bytes=a-b", async () => {
    const res = await get("/f/clip.mp4", { range: "bytes=2-5" });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("2345");
    expect(res.headers["content-length"]).toBe("4");
    expect(res.headers["content-range"]).toBe("bytes 2-5/20");
    expect(res.headers["accept-ranges"]).toBe("bytes");
  });

  it("treats the range unit case-insensitively", async () => {
    for (const range of ["Bytes=0-1", "BYTES=0-1"]) {
      const res = await get("/f/clip.mp4", { range });
      expect(res.statusCode, range).toBe(206);
      expect(res.body, range).toBe("01");
    }
  });

  it("clamps an end past the file", async () => {
    const res = await get("/f/clip.mp4", { range: "bytes=18-999" });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("ij");
    expect(res.headers["content-range"]).toBe("bytes 18-19/20");
  });

  it("bytes=a-", async () => {
    const res = await get("/f/clip.mp4", { range: "bytes=15-" });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("fghij");
    expect(res.headers["content-range"]).toBe("bytes 15-19/20");
    expect(res.headers["content-length"]).toBe("5");
  });

  it("bytes=0- (what a video element sends first)", async () => {
    const res = await get("/f/clip.mp4", { range: "bytes=0-" });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe(BODY);
    expect(res.headers["content-range"]).toBe("bytes 0-19/20");
  });

  it("suffix bytes=-n, and a suffix longer than the file", async () => {
    const res = await get("/f/clip.mp4", { range: "bytes=-3" });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("hij");
    expect(res.headers["content-range"]).toBe("bytes 17-19/20");
    const all = await get("/f/clip.mp4", { range: "bytes=-500" });
    expect(all.statusCode).toBe(206);
    expect(all.body).toBe(BODY);
    expect(all.headers["content-range"]).toBe("bytes 0-19/20");
  });

  it("416 carries no cache-control, ETag or Last-Modified", async () => {
    const res = await get("/f/clip.mp4", { range: "bytes=99-" });
    expect(res.statusCode).toBe(416);
    expect(res.headers["cache-control"]).toBeUndefined();
    expect(res.headers["etag"]).toBeUndefined();
    expect(res.headers["last-modified"]).toBeUndefined();
  });

  it("416 with bytes */size for unsatisfiable ranges", async () => {
    for (const range of ["bytes=20-", "bytes=25-30", "bytes=-0"]) {
      const res = await get("/f/clip.mp4", { range });
      expect(res.statusCode, range).toBe(416);
      expect(res.headers["content-range"], range).toBe("bytes */20");
      expect(res.body, range).toBe("");
    }
    const e = await get("/f/empty.bin", { range: "bytes=0-" });
    expect(e.statusCode).toBe(416);
    expect(e.headers["content-range"]).toBe("bytes */0");
  });

  it("ignores multi-range and malformed headers (200 full)", async () => {
    for (const range of ["bytes=0-1,4-5", "bytes=5-2", "bytes=abc", "items=0-5", "bytes=", "bytes=-", "bytes= 1-2", "bytes=1-2-3"]) {
      const res = await get("/f/clip.mp4", { range });
      expect(res.statusCode, range).toBe(200);
      expect(res.body, range).toBe(BODY);
      expect(res.headers["content-range"], range).toBeUndefined();
    }
  });

  it("HEAD with a range answers 206 headers and no body", async () => {
    const res = await get("/f/clip.mp4", { range: "bytes=2-5" }, "HEAD");
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("");
    expect(res.headers["content-length"]).toBe("4");
    expect(res.headers["content-range"]).toBe("bytes 2-5/20");
  });
});

describe("static/send-file conditional requests", () => {
  it("If-None-Match with the ETag (or *, or in a list) is 304 with no body", async () => {
    const etag = (await get("/f/clip.mp4")).headers["etag"] as string;
    for (const inm of [etag, `"x", ${etag}`, "*", etag.replace(/^W\//, "")]) {
      const res = await get("/f/clip.mp4", { "if-none-match": inm });
      expect(res.statusCode, inm).toBe(304);
      expect(res.body, inm).toBe("");
      expect(res.headers["etag"]).toBe(etag);
      expect(res.headers["cache-control"]).toBe("private, max-age=60");
    }
    expect((await get("/f/clip.mp4", { "if-none-match": '"other"' })).statusCode).toBe(200);
  });

  it("If-Modified-Since at or after mtime is 304, before it is 200", async () => {
    expect((await get("/f/clip.mp4", { "if-modified-since": "Fri, 02 Jan 2026 03:04:05 GMT" })).statusCode).toBe(304);
    expect((await get("/f/clip.mp4", { "if-modified-since": "Sat, 03 Jan 2026 00:00:00 GMT" })).statusCode).toBe(304);
    expect((await get("/f/clip.mp4", { "if-modified-since": "Thu, 01 Jan 2026 00:00:00 GMT" })).statusCode).toBe(200);
    expect((await get("/f/clip.mp4", { "if-modified-since": "garbage" })).statusCode).toBe(200);
  });

  it("If-None-Match wins over If-Modified-Since", async () => {
    const res = await get("/f/clip.mp4", {
      "if-none-match": '"other"',
      "if-modified-since": "Sat, 03 Jan 2026 00:00:00 GMT",
    });
    expect(res.statusCode).toBe(200);
  });

  it("a conditional 304 takes precedence over a Range", async () => {
    const etag = (await get("/f/clip.mp4")).headers["etag"] as string;
    expect((await get("/f/clip.mp4", { "if-none-match": etag, range: "bytes=0-1" })).statusCode).toBe(304);
  });

  it("If-Range serves the range only when the validator matches", async () => {
    const first = await get("/f/clip.mp4");
    const etag = first.headers["etag"] as string;
    const lm = first.headers["last-modified"] as string;
    // If-Range needs a strong comparison: our weak ETag can never satisfy it.
    const weak = await get("/f/clip.mp4", { range: "bytes=0-1", "if-range": etag });
    expect(weak.statusCode).toBe(200);
    expect(weak.body).toBe(BODY);
    const stripped = await get("/f/clip.mp4", { range: "bytes=0-1", "if-range": etag.replace(/^W\//, "") });
    expect(stripped.statusCode).toBe(200);
    const okDate = await get("/f/clip.mp4", { range: "bytes=0-1", "if-range": lm });
    expect(okDate.statusCode).toBe(206);
    const stale = await get("/f/clip.mp4", { range: "bytes=0-1", "if-range": '"stale"' });
    expect(stale.statusCode).toBe(200);
    expect(stale.body).toBe(BODY);
    const staleDate = await get("/f/clip.mp4", { range: "bytes=0-1", "if-range": "Thu, 01 Jan 2026 00:00:00 GMT" });
    expect(staleDate.statusCode).toBe(200);
  });

  it("the ETag changes when the file changes", async () => {
    const p = path.join(tmp, "changing.txt");
    fs.writeFileSync(p, "one");
    const a = (await get("/f/changing.txt")).headers["etag"];
    fs.writeFileSync(p, "three");
    const b = (await get("/f/changing.txt")).headers["etag"];
    expect(a).not.toBe(b);
  });
});

describe("static/send-file streaming", () => {
  it("streams a large file instead of reading it whole", async () => {
    const spy = (await import("vitest")).vi.spyOn(fs, "readFileSync");
    const res = await get("/f/big.bin", { range: "bytes=1000-1999" });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.length).toBe(1000);
    expect(spy.mock.calls.filter((c) => String(c[0]).endsWith("big.bin"))).toHaveLength(0);
    spy.mockRestore();
  });

  it("leaks no descriptor on 304, 416, HEAD, empty files or directories", async () => {
    const fdCount = () => fs.readdirSync("/dev/fd").length;
    const etag = (await get("/f/clip.mp4")).headers["etag"] as string;
    const before = fdCount();
    for (let i = 0; i < 20; i++) {
      await get("/f/clip.mp4", { "if-none-match": etag });
      await get("/f/clip.mp4", { range: "bytes=99-" });
      await get("/f/clip.mp4", {}, "HEAD");
      await get("/f/empty.bin");
      await get("/f/dir");
    }
    expect(fdCount()).toBeLessThanOrEqual(before);
  });

  it("closes the file when the client aborts mid-download", async () => {
    const fdCount = () => fs.readdirSync("/dev/fd").length;
    const server = Fastify();
    let closed = false;
    server.get("/big", async (req, reply) => {
      const sent = sendFile(req, reply, big, { contentType: "application/octet-stream" });
      reply.raw.on("close", () => {
        closed = true;
      });
      return sent;
    });
    await server.listen({ port: 0, host: "127.0.0.1" });
    const port = (server.server.address() as { port: number }).port;
    const before = fdCount();
    await new Promise<void>((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/big" }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => resolve());
    });
    // Give the server a moment to notice the abort and tear the stream down.
    for (let i = 0; i < 50 && (!closed || fdCount() > before); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(closed).toBe(true);
    expect(fdCount()).toBeLessThanOrEqual(before);
    await server.close();
  });
});

describe("static/send-file realpathInside", () => {
  it("accepts a file inside the root and refuses a symlink that leaves it", () => {
    const root = path.join(tmp, "root");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "ok.txt"), "ok");
    fs.writeFileSync(path.join(tmp, "outside.txt"), "secret");
    fs.symlinkSync(path.join(tmp, "outside.txt"), path.join(root, "link.txt"));
    fs.symlinkSync(path.join(root, "ok.txt"), path.join(root, "inner-link.txt"));
    // Returns the resolved real path, which is what gets opened.
    expect(realpathInside(root, path.join(root, "ok.txt"))).toBe(path.join(root, "ok.txt"));
    expect(realpathInside(root, path.join(root, "inner-link.txt"))).toBe(path.join(root, "ok.txt"));
    expect(realpathInside(root, path.join(root, "link.txt"))).toBeNull();
    expect(realpathInside(root, path.join(root, "missing.txt"))).toBeNull();
  });

  it("sendFile refuses to open a symlink itself (callers pass the real path)", async () => {
    fs.symlinkSync(file, path.join(tmp, "alias.mp4"));
    expect((await get("/f/alias.mp4")).statusCode).toBe(404);
    // The real file is served exactly as before.
    const res = await get("/f/clip.mp4", { range: "bytes=0-1" });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("01");
  });
});
