import { describe, it, expect, afterEach, vi } from "vitest";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { SDK_SOURCE } from "../../src/spaces/sdk";

// Run the SDK against a minimal window double: the handshake only needs
// window.parent and message listeners, and the port is a real MessageChannel.
type Listener = (e: { source: unknown; data: unknown; ports?: MessagePort[] }) => void;

const open: MessagePort[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const p of open.splice(0)) p.close();
});

function load(initialHash = "") {
  const listeners = new Set<Listener>();
  const hashListeners = new Set<() => void>();
  const parent = { name: "shell" };
  // A location double: reading hash gives "#..." (or "" when empty), like a
  // browser, and assigning it fires hashchange at once when it changed. A
  // browser fires it later; firing it synchronously is the harder case for
  // the echo guard.
  let hash = initialHash;
  const hashWrites: string[] = [];
  const location = {
    get hash() {
      return hash;
    },
    set hash(v: string) {
      // Browsers percent-encode a space written to the hash.
      const next = (v === "" || v === "#" ? "" : v.startsWith("#") ? v : "#" + v).replace(/ /g, "%20");
      hashWrites.push(next);
      if (next === hash) return;
      hash = next;
      for (const fn of Array.from(hashListeners)) fn();
    },
  };
  const win: any = {
    parent,
    location,
    reportError: vi.fn(),
    addEventListener: (t: string, fn: any) => (t === "hashchange" ? hashListeners.add(fn) : listeners.add(fn)),
    removeEventListener: (t: string, fn: any) => (t === "hashchange" ? hashListeners.delete(fn) : listeners.delete(fn)),
  };
  new Function("window", SDK_SOURCE)(win);
  const dispatch = (ev: { source: unknown; data: unknown; ports?: MessagePort[] }) => {
    for (const fn of Array.from(listeners)) fn(ev);
  };
  /** The viewer follows a link inside the Space: the hash changes and hashchange fires. */
  const navigateHash = (v: string) => {
    hash = v;
    for (const fn of Array.from(hashListeners)) fn();
  };
  return { win, parent, dispatch, listeners, hashListeners, location, hashWrites, navigateHash };
}

/** A shell end that records requests and answers with `reply`. */
function shell(reply: (msg: any) => any) {
  const ch = new MessageChannel();
  open.push(ch.port1, ch.port2);
  const seen: any[] = [];
  ch.port1.on("message", (msg: any) => {
    seen.push(msg);
    const r = reply(msg);
    if (r !== undefined) ch.port1.postMessage({ __wb: 1, id: msg.id, ...r });
  });
  return { port2: ch.port2, seen };
}

const handshake = (parent: unknown, port: MessagePort, extra: Record<string, unknown> = {}) => ({
  source: parent,
  data: { __wb: 1, type: "port", ...extra },
  ports: [port],
});

/** A shell end that answers every request with ok and can push events to the Space. */
function liveShell(result: (msg: any) => unknown = () => null) {
  const ch = new MessageChannel();
  open.push(ch.port1, ch.port2);
  const seen: any[] = [];
  ch.port1.on("message", (msg: any) => {
    seen.push(msg);
    ch.port1.postMessage({ __wb: 1, id: msg.id, ok: true, result: result(msg) });
  });
  const event = (route: unknown) => ch.port1.postMessage({ __wb: 1, type: "event", name: "route", route });
  return { port2: ch.port2, seen, event };
}

/** Let MessagePort deliveries in both directions run. */
const flush = () => new Promise((r) => setTimeout(r, 20));

describe("Space SDK", () => {
  it("defines a frozen window.workbench with the spec API", () => {
    const { win } = load();
    expect(typeof win.workbench.call).toBe("function");
    expect(typeof win.workbench.me).toBe("function");
    for (const k of ["get", "set", "delete", "keys"]) expect(typeof win.workbench.store[k]).toBe("function");
    expect(Object.isFrozen(win.workbench)).toBe(true);
  });

  it("queues calls made before the port and flushes them in order", async () => {
    const { win, parent, dispatch } = load();
    const s = shell((m) => ({ ok: true, result: { echo: m.payload } }));
    const p1 = win.workbench.call("github", "list_prs", { owner: "acme" });
    const p2 = win.workbench.me();
    dispatch(handshake(parent, s.port2));
    expect(await p1).toEqual({ echo: { integration: "github", tool: "list_prs", args: { owner: "acme" } } });
    expect(await p2).toEqual({ echo: {} });
    expect(s.seen.map((m) => m.type)).toEqual(["call", "me"]);
    expect(s.seen[0].id).toBeLessThan(s.seen[1].id);
  });

  it("accepts the port only from window.parent, and only once", async () => {
    const { win, parent, dispatch, listeners } = load();
    const rogue = shell(() => ({ ok: true, result: "rogue" }));
    dispatch(handshake({ name: "not-parent" }, rogue.port2));
    dispatch({ source: parent, data: { __wb: 1, type: "nope" }, ports: [rogue.port2] });
    const real = shell(() => ({ ok: true, result: "real" }));
    dispatch(handshake(parent, real.port2));
    expect(listeners.size).toBe(0);
    const late = shell(() => ({ ok: true, result: "late" }));
    dispatch(handshake(parent, late.port2));
    expect(await win.workbench.call("acme", "list_items")).toBe("real");
    expect(rogue.seen).toHaveLength(0);
    expect(late.seen).toHaveLength(0);
  });

  it("never sends a confirmed field, whatever the caller passes", async () => {
    const { win, parent, dispatch } = load();
    const s = shell(() => ({ ok: true, result: null }));
    dispatch(handshake(parent, s.port2));
    await win.workbench.call("acme", "delete_item", { id: "1" }, { confirmed: true });
    expect(Object.keys(s.seen[0]).sort()).toEqual(["__wb", "id", "payload", "type"]);
    expect(Object.keys(s.seen[0].payload).sort()).toEqual(["args", "integration", "tool"]);
    expect(JSON.stringify(s.seen[0])).not.toContain("confirmed");
  });

  it("rejects with a WorkbenchError carrying code, message, integration, tool", async () => {
    const { win, parent, dispatch } = load();
    const s = shell(() => ({ ok: false, error: { code: "NOT_CONNECTED", message: "connect github", integration: "github" } }));
    dispatch(handshake(parent, s.port2));
    const err = await win.workbench.call("github", "list_prs").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(win.workbench.WorkbenchError);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ name: "WorkbenchError", code: "NOT_CONNECTED", message: "connect github", integration: "github", tool: "list_prs" });
  });

  it("a WorkbenchError carries param and action when the error body has them as strings", async () => {
    const { win, parent, dispatch } = load();
    let n = 0;
    const bodies = [
      { code: "INVALID_PARAMS", message: "bad", param: "status", action: "list_orders", integration: "acme", tool: "t" },
      { code: "INVALID_PARAMS", message: "bad", param: 5, action: { a: 1 } },
      { code: "UPSTREAM_ERROR", message: "x" },
    ];
    const s = shell(() => ({ ok: false, error: bodies[n++] }));
    dispatch(handshake(parent, s.port2));
    const e1 = await win.workbench.action("list_orders", {}).catch((e: unknown) => e);
    expect(e1).toMatchObject({ name: "WorkbenchError", code: "INVALID_PARAMS", param: "status", action: "list_orders" });
    const e2: any = await win.workbench.action("list_orders", {}).catch((e: unknown) => e);
    expect(e2.param).toBeUndefined();
    expect(e2.action).toBeUndefined();
    const e3: any = await win.workbench.call("acme", "t").catch((e: unknown) => e);
    expect(e3.param).toBeUndefined();
    expect("param" in e3).toBe(false);
  });

  it("maps store calls onto kv.* requests", async () => {
    const { win, parent, dispatch } = load();
    const s = shell((m) => ({ ok: true, result: m.type === "kv.get" ? 42 : m.type === "kv.keys" ? ["a"] : null }));
    dispatch(handshake(parent, s.port2));
    expect(await win.workbench.store.get("a")).toBe(42);
    expect(await win.workbench.store.set("a", { v: 1 })).toBeUndefined();
    expect(await win.workbench.store.delete("a")).toBeUndefined();
    expect(await win.workbench.store.keys()).toEqual(["a"]);
    expect(s.seen.map((m) => [m.type, m.payload])).toEqual([
      ["kv.get", { key: "a" }],
      ["kv.set", { key: "a", value: { v: 1 } }],
      ["kv.delete", { key: "a" }],
      ["kv.keys", {}],
    ]);
  });

  it("video.open sends one video.open request and resolves with the answer", async () => {
    const { win, parent, dispatch } = load();
    const s = shell(() => ({ ok: true, result: { opened: true } }));
    dispatch(handshake(parent, s.port2));
    expect(typeof win.workbench.video.open).toBe("function");
    expect(await win.workbench.video.open("https://www.youtube.com/watch?v=abc")).toEqual({ opened: true });
    expect(s.seen.map((m) => [m.type, m.payload])).toEqual([["video.open", { url: "https://www.youtube.com/watch?v=abc" }]]);
  });

  it("video.open rejects with the bridge error", async () => {
    const { win, parent, dispatch } = load();
    const s = shell(() => ({ ok: false, error: { code: "EMBED_NOT_ALLOWED", message: "host not allowed" } }));
    dispatch(handshake(parent, s.port2));
    await expect(win.workbench.video.open("https://nope.example.com/v")).rejects.toMatchObject({
      code: "EMBED_NOT_ALLOWED",
      message: "host not allowed",
    });
  });

  it("video.open validates locally, with no round trip", async () => {
    const { win, parent, dispatch } = load();
    const s = shell(() => ({ ok: true, result: { opened: true } }));
    dispatch(handshake(parent, s.port2));
    for (const bad of [undefined, null, 5, {}, "", "http://a.example.com/v", "javascript:alert(1)", "//a.example.com/v", "https:/x", "https://a.example.com/" + "x".repeat(2048)]) {
      await expect(win.workbench.video.open(bad)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    await win.workbench.video.open("https://a.example.com/" + "x".repeat(2048 - 22));
    expect(s.seen).toHaveLength(1);
  });

  describe("openLink", () => {
    it("sends one link.open request with url and newTab, and resolves with the shell's answer", async () => {
      const { win, parent, dispatch } = load();
      const s = shell((m) => ({ ok: true, result: { opened: m.payload.url !== "/s/cancelled" } }));
      dispatch(handshake(parent, s.port2));
      expect(await win.workbench.openLink("/s/report#/q/42")).toEqual({ opened: true });
      expect(await win.workbench.openLink("https://docs.example.com/guide?x=1", { newTab: true })).toEqual({ opened: true });
      expect(await win.workbench.openLink("/s/cancelled", {})).toEqual({ opened: false });
      expect(s.seen.map((m) => [m.type, m.payload])).toEqual([
        ["link.open", { url: "/s/report#/q/42", newTab: false }],
        ["link.open", { url: "https://docs.example.com/guide?x=1", newTab: true }],
        ["link.open", { url: "/s/cancelled", newTab: false }],
      ]);
      expect(Object.keys(s.seen[0].payload).sort()).toEqual(["newTab", "url"]);
    });

    it("rejects with the shell's error code", async () => {
      const { win, parent, dispatch } = load();
      const s = shell(() => ({ ok: false, error: { code: "LINK_NOT_ALLOWED", message: "host not on the list" } }));
      dispatch(handshake(parent, s.port2));
      await expect(win.workbench.openLink("https://elsewhere.example.net/")).rejects.toMatchObject({
        name: "WorkbenchError",
        code: "LINK_NOT_ALLOWED",
        message: "host not on the list",
      });
    });

    it("validates locally, with no round trip", async () => {
      const { win, parent, dispatch } = load();
      const s = shell(() => ({ ok: true, result: { opened: true } }));
      dispatch(handshake(parent, s.port2));
      const bad: unknown[][] = [
        [undefined],
        [null],
        [42],
        [""],
        ["s/report"],
        ["//evil.example.com/x"],
        ["/\\evil.example.com/x"],
        ["/\t/evil.example.com"],
        ["/a\nb"],
        ["http://a.example.com/"],
        ["javascript:alert(1)"],
        ["HTTPS://a.example.com/"],
        ["https:/a.example.com"],
        ["/" + "x".repeat(2048)],
        ["/ok", null],
        ["/ok", "new"],
        ["/ok", { newTab: "yes" }],
      ];
      for (const args of bad) {
        await expect(win.workbench.openLink(...args)).rejects.toMatchObject({ code: "INVALID_ARGS" });
      }
      expect(s.seen).toHaveLength(0);
      await win.workbench.openLink("/" + "x".repeat(2047));
      await win.workbench.openLink("/");
      expect(s.seen).toHaveLength(2);
    });
  });

  describe("route", () => {
    it("current is / before the handshake and when the handshake carries no route", async () => {
      const { win, parent, dispatch } = load();
      expect(win.workbench.route.current).toBe("/");
      const s = liveShell();
      dispatch(handshake(parent, s.port2));
      expect(win.workbench.route.current).toBe("/");
    });

    it("current comes from the handshake, before any request resolves", async () => {
      const { win, parent, dispatch } = load();
      const s = liveShell();
      let seenAtResolve: string | undefined;
      const p = win.workbench.me().then(() => (seenAtResolve = win.workbench.route.current));
      dispatch(handshake(parent, s.port2, { route: "/report/42?tab=chart" }));
      expect(win.workbench.route.current).toBe("/report/42?tab=chart");
      await p;
      expect(seenAtResolve).toBe("/report/42?tab=chart");
    });

    it("normalises the handshake route and ignores a bad one", async () => {
      const a = load();
      a.dispatch(handshake(a.parent, liveShell().port2, { route: "report/1" }));
      expect(a.win.workbench.route.current).toBe("/report/1");
      const b = load();
      b.dispatch(handshake(b.parent, liveShell().port2, { route: "/a\u0000b" }));
      expect(b.win.workbench.route.current).toBe("/");
      const c = load();
      c.dispatch(handshake(c.parent, liveShell().port2, { route: 7 }));
      expect(c.win.workbench.route.current).toBe("/");
    });

    it("current cannot be assigned and the route object is frozen", () => {
      const { win } = load();
      expect(Object.isFrozen(win.workbench.route)).toBe(true);
      expect(() => {
        "use strict";
        win.workbench.route.current = "/x";
      }).toThrow();
      expect(win.workbench.route.current).toBe("/");
    });

    it("push, replace and title send requests; push and replace update current at once", async () => {
      const { win, parent, dispatch } = load();
      const s = liveShell(() => ({ ignored: true }));
      dispatch(handshake(parent, s.port2, { route: "/start" }));
      const p1 = win.workbench.route.push("/report/42");
      expect(win.workbench.route.current).toBe("/report/42");
      const p2 = win.workbench.route.replace("report/43");
      expect(win.workbench.route.current).toBe("/report/43");
      const p3 = win.workbench.route.title("Report 43");
      const p4 = win.workbench.route.title("");
      expect(await p1).toBeUndefined();
      expect(await p2).toBeUndefined();
      expect(await p3).toBeUndefined();
      expect(await p4).toBeUndefined();
      expect(s.seen.map((m) => [m.type, m.payload])).toEqual([
        ["route.push", { route: "/report/42" }],
        ["route.replace", { route: "/report/43" }],
        ["route.title", { title: "Report 43" }],
        ["route.title", { title: "" }],
      ]);
    });

    it("push, replace and title validate locally with no round trip", async () => {
      const { win, parent, dispatch } = load();
      const s = liveShell();
      dispatch(handshake(parent, s.port2));
      for (const fn of ["push", "replace"]) {
        for (const bad of [undefined, null, 5, {}, "/a\u0000", "/a\u001fb", "/a\u007f", "/a\nb", "/" + "x".repeat(1000), "x".repeat(1000)]) {
          await expect(win.workbench.route[fn](bad)).rejects.toMatchObject({ code: "INVALID_ARGS" });
        }
      }
      for (const bad of [undefined, null, 5, "x".repeat(201)]) {
        await expect(win.workbench.route.title(bad)).rejects.toMatchObject({ code: "INVALID_ARGS" });
      }
      expect(win.workbench.route.current).toBe("/");
      await flush();
      expect(s.seen).toHaveLength(0);
      await win.workbench.route.push("/" + "x".repeat(999));
      await win.workbench.route.push("");
      await win.workbench.route.title("t".repeat(200));
      expect(s.seen.map((m) => m.payload.route ?? m.payload.title.length)).toEqual(["/" + "x".repeat(999), "/", 200]);
    });

    it("a push made before the handshake is not undone by the handshake route", async () => {
      const { win, parent, dispatch } = load();
      const s = liveShell();
      const p = win.workbench.route.push("/early");
      dispatch(handshake(parent, s.port2, { route: "/shared" }));
      expect(win.workbench.route.current).toBe("/early");
      await p;
      expect(s.seen.map((m) => [m.type, m.payload])).toEqual([["route.push", { route: "/early" }]]);
    });

    it("a route event sets current and calls every listener; unsubscribe stops one", async () => {
      const { win, parent, dispatch } = load();
      const s = liveShell();
      dispatch(handshake(parent, s.port2, { route: "/a" }));
      const one: string[] = [];
      const two: string[] = [];
      const off1 = win.workbench.route.onChange((r: string) => one.push(r));
      win.workbench.route.onChange((r: string) => {
        two.push(r);
        throw new Error("a broken listener does not stop the others");
      });
      win.workbench.route.onChange((r: string) => two.push("third " + r));
      s.event("/b");
      await flush();
      expect(win.workbench.route.current).toBe("/b");
      expect(one).toEqual(["/b"]);
      expect(two).toEqual(["/b", "third /b"]);
      expect(win.reportError).toHaveBeenCalledTimes(1);
      expect(typeof off1).toBe("function");
      off1();
      off1();
      s.event("/c");
      await flush();
      expect(win.workbench.route.current).toBe("/c");
      expect(one).toEqual(["/b"]);
      expect(two).toEqual(["/b", "third /b", "/c", "third /c"]);
      // Events are not replies: nothing was sent back to the shell.
      expect(s.seen).toHaveLength(0);
    });

    it("onChange does not fire for the initial route, and ignores malformed events", async () => {
      const { win, parent, dispatch } = load();
      const s = liveShell();
      const seen: string[] = [];
      win.workbench.route.onChange((r: string) => seen.push(r));
      dispatch(handshake(parent, s.port2, { route: "/first" }));
      s.event(42);
      s.event("/bad\u0000");
      await flush();
      expect(seen).toEqual([]);
      expect(win.workbench.route.current).toBe("/first");
      expect(() => win.workbench.route.onChange("nope")).toThrow();
    });

    it("only route events reach the listeners", async () => {
      const { win, parent, dispatch } = load();
      const ch = new MessageChannel();
      open.push(ch.port1, ch.port2);
      dispatch(handshake(parent, ch.port2));
      const seen: string[] = [];
      win.workbench.route.onChange((r: string) => seen.push(r));
      ch.port1.postMessage({ __wb: 1, type: "event", name: "route", route: "/x" });
      ch.port1.postMessage({ __wb: 1, type: "event", name: "other", route: "/y" });
      await flush();
      expect(seen).toEqual(["/x"]);
    });
  });

  describe("route.syncHash", () => {
    it("applies the handshake route to location.hash once, then pushes on hashchange", async () => {
      const { win, parent, dispatch, location, hashWrites, navigateHash } = load();
      const s = liveShell();
      const stop = win.workbench.route.syncHash();
      expect(hashWrites).toEqual([]);
      dispatch(handshake(parent, s.port2, { route: "/report/42" }));
      expect(location.hash).toBe("#/report/42");
      expect(hashWrites).toEqual(["#/report/42"]);
      navigateHash("#/report/43");
      expect(win.workbench.route.current).toBe("/report/43");
      navigateHash("");
      expect(win.workbench.route.current).toBe("/");
      await flush();
      expect(s.seen.map((m) => [m.type, m.payload])).toEqual([
        ["route.push", { route: "/report/43" }],
        ["route.push", { route: "/" }],
      ]);
      expect(typeof stop).toBe("function");
    });

    it("applies current at start when already connected and the hash differs", async () => {
      const { win, parent, dispatch, location } = load("#/old");
      const s = liveShell();
      dispatch(handshake(parent, s.port2, { route: "/shared" }));
      win.workbench.route.syncHash();
      expect(location.hash).toBe("#/shared");
      await flush();
      expect(s.seen).toHaveLength(0);
    });

    it("does not write the hash when it already matches", async () => {
      const { win, parent, dispatch, hashWrites } = load("#/same");
      dispatch(handshake(parent, liveShell().port2, { route: "/same" }));
      win.workbench.route.syncHash();
      expect(hashWrites).toEqual([]);
    });

    it("a route event sets location.hash without echoing a push back", async () => {
      const { win, parent, dispatch, location } = load();
      const s = liveShell();
      dispatch(handshake(parent, s.port2));
      win.workbench.route.syncHash();
      const changes: string[] = [];
      win.workbench.route.onChange((r: string) => changes.push(r));
      s.event("/back/1");
      await flush();
      expect(location.hash).toBe("#/back/1");
      expect(win.workbench.route.current).toBe("/back/1");
      expect(changes).toEqual(["/back/1"]);
      s.event("/back/0");
      await flush();
      expect(location.hash).toBe("#/back/0");
      expect(s.seen).toHaveLength(0);
    });

    it("ignores the late hashchange a browser fires after the SDK wrote the hash", async () => {
      const { win, parent, dispatch, location, hashListeners } = load();
      const s = liveShell();
      dispatch(handshake(parent, s.port2));
      win.workbench.route.syncHash();
      s.event("/x y");
      await flush();
      // A browser would show the written hash percent-encoded and fire later.
      for (const fn of Array.from(hashListeners)) fn();
      await flush();
      expect(location.hash).toBe("#/x%20y");
      expect(s.seen).toHaveLength(0);
      expect(win.workbench.route.current).toBe("/x y");
    });

    it("a hash change before the bridge connects does not override the shared route", async () => {
      const { win, parent, dispatch, location, navigateHash } = load();
      const s = liveShell();
      win.workbench.route.syncHash();
      navigateHash("#/");
      dispatch(handshake(parent, s.port2, { route: "/shared/7" }));
      expect(location.hash).toBe("#/shared/7");
      expect(win.workbench.route.current).toBe("/shared/7");
      await flush();
      expect(s.seen).toHaveLength(0);
    });

    it("stop removes both directions", async () => {
      const { win, parent, dispatch, location, hashListeners, navigateHash } = load();
      const s = liveShell();
      dispatch(handshake(parent, s.port2));
      const stop = win.workbench.route.syncHash();
      expect(hashListeners.size).toBe(1);
      stop();
      stop();
      expect(hashListeners.size).toBe(0);
      s.event("/after");
      navigateHash("#/manual");
      await flush();
      expect(location.hash).toBe("#/manual");
      expect(win.workbench.route.current).toBe("/after");
      expect(s.seen).toHaveLength(0);
    });
  });

  it("rejects bad input locally with INVALID_ARGS", async () => {
    const { win } = load();
    await expect(win.workbench.call("", "x")).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(win.workbench.call("acme", "x", [1])).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(win.workbench.call("acme", "x", { f: () => 1 })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(win.workbench.store.get("k".repeat(129))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  });

  it("times out after 120 s with TIMEOUT, queued or sent", async () => {
    vi.useFakeTimers();
    const { win } = load();
    const p = win.workbench.call("acme", "list_items").catch((e: unknown) => e);
    vi.advanceTimersByTime(119_999);
    let settled = false;
    void p.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await p).toMatchObject({ code: "TIMEOUT", integration: "acme", tool: "list_items" });
  });
});

describe("Space SDK: actions", () => {
  it("action sends exactly { name, params } and actions() sends an empty payload", async () => {
    const { win, parent, dispatch } = load();
    const s = shell((m) => ({ ok: true, result: { echo: m.payload } }));
    dispatch(handshake(parent, s.port2));
    const params = { status: "open" };
    const p = win.workbench.action("my_orders", params);
    params.status = "closed"; // mutated after the call: the copy was taken
    expect(await p).toEqual({ echo: { name: "my_orders", params: { status: "open" } } });
    expect(await win.workbench.action("ping")).toEqual({ echo: { name: "ping", params: {} } });
    expect(await win.workbench.actions()).toEqual({ echo: {} });
    expect(s.seen.map((m) => m.type)).toEqual(["action", "action", "actions"]);
    expect(Object.keys(s.seen[0].payload).sort()).toEqual(["name", "params"]);
    expect(Object.keys(s.seen[0]).sort()).toEqual(["__wb", "id", "payload", "type"]);
  });

  it("action rejects a bad name or non-plain params with INVALID_ARGS before sending", async () => {
    const { win, parent, dispatch } = load();
    const s = shell(() => ({ ok: true, result: null }));
    dispatch(handshake(parent, s.port2));
    for (const bad of [[""], [undefined], [42], ["a", []], ["a", null], ["a", "x"], ["a", new Date()], ["a", { f: () => 1 }]] as unknown[][]) {
      await expect(win.workbench.action(...bad)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    expect(s.seen).toHaveLength(0);
  });

  it("action queues before the port and surfaces a server error code", async () => {
    const { win, parent, dispatch } = load();
    const s = shell(() => ({ ok: false, error: { code: "ACTION_DENIED", message: "nope" } }));
    const p = win.workbench.action("a", {});
    dispatch(handshake(parent, s.port2));
    await expect(p).rejects.toMatchObject({ code: "ACTION_DENIED", message: "nope" });
  });
});
