// The Space SDK, served at /s/_sdk/workbench.js. Plain browser JavaScript with
// no dependencies, kept as a string so the server ships it without a build
// step. It defines window.workbench and speaks the wire protocol in
// docs/superpowers/specs/2026-11-07-spaces-design.md:
//
// - The shell posts { __wb: 1, type: "port", route } with a MessagePort exactly
//   once, to the frame's contentWindow. The SDK accepts that port only from
//   window.parent and only once; everything after travels over the port.
//   `route` is the route the Space was opened with (absent means "/").
// - Calls made before the port arrives are queued and flushed in order.
// - Requests are { __wb: 1, id, type, payload }; replies are
//   { __wb: 1, id, ok: true, result } or { __wb: 1, id, ok: false, error }.
// - Each request rejects with TIMEOUT after 120 s.
// - Space actions: workbench.action(name, params) sends type "action" with
//   payload { name, params }; workbench.actions() sends type "actions" with an
//   empty payload and resolves to [{ name, description, params, effect }].
//   Both are answered by the shell, never by the page. See
//   docs/internal/superpowers/specs/2026-12-05-space-actions-design.md.
// - The SDK never sends a `confirmed` field: confirmation is the shell's
//   decision alone.
// - The shell also sends events, which are not replies and carry no id:
//   { __wb: 1, type: "event", name: "route", route } when the viewer goes Back,
//   Forward or edits the address. See
//   docs/findings/2026-12-03-space-routing-and-links.md.

export const SDK_SOURCE = String.raw`/* workbench Space SDK. See /docs: guides/spaces. */
(function () {
  "use strict";
  if (typeof window === "undefined" || window.workbench) return;

  var TIMEOUT_MS = 120000;

  class WorkbenchError extends Error {
    constructor(code, message, integration, tool, extra) {
      super(message || code);
      this.name = "WorkbenchError";
      this.code = code;
      this.integration = integration;
      this.tool = tool;
      // INVALID_PARAMS names the parameter at fault; action errors name the action.
      if (extra && typeof extra.param === "string") this.param = extra.param;
      if (extra && typeof extra.action === "string") this.action = extra.action;
    }
  }

  var port = null;
  var connectWatchers = [];
  var queue = [];
  var pending = new Map();
  var nextId = 1;

  function settle(msg) {
    if (!msg || msg.__wb !== 1 || typeof msg.id !== "number") return;
    var entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok === true) {
      entry.resolve(msg.result);
      return;
    }
    var e = msg.error && typeof msg.error === "object" ? msg.error : {};
    entry.reject(
      new WorkbenchError(
        typeof e.code === "string" ? e.code : "UPSTREAM_ERROR",
        typeof e.message === "string" ? e.message : "",
        typeof e.integration === "string" ? e.integration : entry.integration,
        typeof e.tool === "string" ? e.tool : entry.tool,
        e
      )
    );
  }

  function send(msg) {
    try {
      port.postMessage(msg);
    } catch (err) {
      var entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.reject(new WorkbenchError("INVALID_ARGS", "Arguments could not be sent: " + (err && err.message), entry.integration, entry.tool));
    }
  }

  function onPortMessage(ev) {
    var msg = ev.data;
    if (msg && msg.__wb === 1 && msg.type === "event") {
      if (msg.name === "route") routeEvent(msg.route);
      return;
    }
    settle(msg);
  }

  function onWindowMessage(event) {
    if (port) return;
    // The handshake comes from the shell, which is our parent. Anything else
    // (the Space itself, another frame, a top-level page) is ignored.
    if (window.parent === window || event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || msg.__wb !== 1 || msg.type !== "port") return;
    var p = event.ports && event.ports[0];
    if (!p) return;
    port = p;
    window.removeEventListener("message", onWindowMessage);
    // The initial route is known before any reply can arrive, so a page sees
    // the right route.current as soon as its first request resolves. A push or
    // replace made before this point wins: it is queued behind it.
    if (!routeSetLocally) currentRoute = normaliseRoute(msg.route) || "/";
    port.onmessage = onPortMessage;
    if (typeof port.start === "function") port.start();
    var queued = queue;
    queue = [];
    for (var i = 0; i < queued.length; i++) {
      if (pending.has(queued[i].id)) send(queued[i]);
    }
    var watchers = connectWatchers;
    connectWatchers = [];
    for (var j = 0; j < watchers.length; j++) watchers[j]();
  }
  window.addEventListener("message", onWindowMessage);

  function request(type, payload, integration, tool) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      var msg = { __wb: 1, id: id, type: type, payload: payload };
      var timer = setTimeout(function () {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new WorkbenchError("TIMEOUT", "No answer from workbench within 120 s", integration, tool));
      }, TIMEOUT_MS);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer, integration: integration, tool: tool });
      if (port) send(msg);
      else queue.push(msg);
    });
  }

  function invalid(message, integration, tool) {
    return Promise.reject(new WorkbenchError("INVALID_ARGS", message, integration, tool));
  }

  function snapshot(value) {
    // Copy now, so a caller mutating its object after call() changes nothing,
    // and an uncloneable value fails here rather than at the port.
    return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  }

  function call(integration, tool, args) {
    if (typeof integration !== "string" || integration === "") return invalid("integration must be a non-empty string", integration, tool);
    if (typeof tool !== "string" || tool === "") return invalid("tool must be a non-empty string", integration, tool);
    if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
      return invalid("args must be an object", integration, tool);
    }
    var copy;
    try {
      copy = args === undefined ? {} : snapshot(args);
    } catch (err) {
      return invalid("args could not be copied: " + (err && err.message), integration, tool);
    }
    // Exactly these three fields: never a confirmed flag.
    return request("call", { integration: integration, tool: tool, args: copy }, integration, tool);
  }

  // A named server-side action. The page sets only the declared params; the
  // server decides every other argument. Exactly { name, params }: never a
  // confirmed flag or an account.
  function action(name, params) {
    if (typeof name !== "string" || name === "") return invalid("name must be a non-empty string", undefined, name);
    var isPlain =
      params !== null && typeof params === "object" && !Array.isArray(params) &&
      (Object.getPrototypeOf(params) === Object.prototype || Object.getPrototypeOf(params) === null);
    if (params !== undefined && !isPlain) return invalid("params must be a plain object", undefined, name);
    var copy;
    try {
      copy = params === undefined ? {} : snapshot(params);
    } catch (err) {
      return invalid("params could not be copied: " + (err && err.message), undefined, name);
    }
    return request("action", { name: name, params: copy }, undefined, name);
  }

  function key(k) {
    return typeof k === "string" && k.length >= 1 && k.length <= 128;
  }

  var store = Object.freeze({
    get: function (k) {
      if (!key(k)) return invalid("key must be 1 to 128 characters");
      return request("kv.get", { key: k });
    },
    set: function (k, value) {
      if (!key(k)) return invalid("key must be 1 to 128 characters");
      var copy;
      try {
        copy = snapshot(value);
      } catch (err) {
        return invalid("value could not be copied: " + (err && err.message));
      }
      return request("kv.set", { key: k, value: copy }).then(function () { return undefined; });
    },
    delete: function (k) {
      if (!key(k)) return invalid("key must be 1 to 128 characters");
      return request("kv.delete", { key: k }).then(function () { return undefined; });
    },
    keys: function () {
      return request("kv.keys", {});
    },
  });

  var video = Object.freeze({
    // Asks the portal to play a video over the Space. Resolves { opened: true }
    // once the viewer has the player open; the portal checks the host.
    open: function (url) {
      if (typeof url !== "string" || url.length < 1 || url.length > 2048 || url.indexOf("https://") !== 0) {
        return invalid("url must be an https:// URL of at most 2048 characters");
      }
      return request("video.open", { url: url });
    },
  });

  // A route is the Space's own screen address, kept after "#" in the portal
  // address. Text only: never parsed or interpreted by the portal. At most
  // 1000 characters after a leading "/" is added, no control characters.
  var MAX_ROUTE = 1000;
  var MAX_TITLE = 200;
  var CONTROL = /[\u0000-\u001f\u007f]/;
  var currentRoute = "/";
  var routeSetLocally = false;
  var routeListeners = [];

  function normaliseRoute(r) {
    if (typeof r !== "string" || CONTROL.test(r)) return null;
    var out = r.charAt(0) === "/" ? r : "/" + r;
    return out.length > MAX_ROUTE ? null : out;
  }

  function routeEvent(r) {
    var next = normaliseRoute(r);
    if (next === null) return;
    currentRoute = next;
    var list = routeListeners.slice();
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](next);
      } catch (err) {
        // A broken listener must not stop the others; report it like an
        // uncaught error without throwing out of the port handler.
        if (typeof window.reportError === "function") window.reportError(err);
        else if (typeof console !== "undefined") console.error(err);
      }
    }
  }

  function navigate(type, r) {
    var next = normaliseRoute(r);
    if (next === null) return invalid("route must be text of at most " + MAX_ROUTE + " characters with no control characters");
    currentRoute = next;
    if (!port) routeSetLocally = true;
    return request(type, { route: next }).then(function () { return undefined; });
  }

  function onRouteChange(cb) {
    if (typeof cb !== "function") throw new WorkbenchError("INVALID_ARGS", "onChange needs a function");
    var entry = function (r) { cb(r); };
    routeListeners.push(entry);
    return function () {
      var i = routeListeners.indexOf(entry);
      if (i !== -1) routeListeners.splice(i, 1);
    };
  }

  // Mirror the Space's own location.hash with the route, both ways, so a hash
  // router needs no other code. Writing the hash fires hashchange (later, in a
  // browser), and the browser may store it percent-encoded, so the hash the
  // SDK wrote last is remembered and that one change is not pushed back.
  function syncHash() {
    var loc = window.location;
    var stopped = false;
    var writing = false;
    var written = null;

    function hashRoute() {
      var h = loc.hash || "";
      if (h.charAt(0) === "#") h = h.slice(1);
      return h === "" ? "/" : normaliseRoute(h);
    }
    function apply(r) {
      if (stopped || hashRoute() === r) return;
      writing = true;
      try {
        loc.hash = r;
      } finally {
        writing = false;
      }
      written = loc.hash;
    }
    function onHashChange() {
      if (stopped || writing) return;
      var h = loc.hash;
      if (written !== null && h === written) {
        written = null;
        return;
      }
      written = null;
      // Before the bridge connects the shared route is not known yet; it is
      // applied on connect and must not be overwritten by a router's start.
      if (!port) return;
      var r = hashRoute();
      if (r === null || r === currentRoute) return;
      navigate("route.push", r).catch(function () {});
    }

    window.addEventListener("hashchange", onHashChange);
    var off = onRouteChange(apply);
    if (port) apply(currentRoute);
    else connectWatchers.push(function () { apply(currentRoute); });
    return function stop() {
      if (stopped) return;
      stopped = true;
      off();
      window.removeEventListener("hashchange", onHashChange);
    };
  }

  var route = Object.freeze({
    // The route the Space was opened with, then the latest one pushed,
    // replaced or reported by the portal. Set once the bridge connects; "/"
    // until then. onChange does not fire for this initial route.
    get current() { return currentRoute; },
    push: function (r) { return navigate("route.push", r); },
    replace: function (r) { return navigate("route.replace", r); },
    title: function (text) {
      if (typeof text !== "string" || text.length > MAX_TITLE) return invalid("title must be text of at most " + MAX_TITLE + " characters");
      return request("route.title", { title: text }).then(function () { return undefined; });
    },
    onChange: onRouteChange,
    syncHash: syncHash,
  });

  // Asks the portal to open a link. A workbench path ("/s/other#/x") or an
  // https:// URL; the portal checks outside hosts against the Links list.
  // Call it from a click handler: without a recent click the portal shows an
  // Open link button. Resolves { opened: true }, or { opened: false } when the
  // viewer cancels that button.
  function openLink(url, options) {
    if (
      typeof url !== "string" || url.length < 1 || url.length > 2048 || CONTROL.test(url) ||
      !((url.charAt(0) === "/" && url.charAt(1) !== "/" && url.charAt(1) !== "\\") || url.indexOf("https://") === 0)
    ) {
      return invalid("url must be a workbench path starting with / or an https:// URL, of at most 2048 characters");
    }
    if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
      return invalid("options must be an object");
    }
    var newTab = options ? options.newTab : undefined;
    if (newTab !== undefined && typeof newTab !== "boolean") return invalid("options.newTab must be a boolean");
    return request("link.open", { url: url, newTab: newTab === true });
  }

  var workbench = Object.freeze({
    call: call,
    action: action,
    actions: function () { return request("actions", {}); },
    me: function () { return request("me", {}); },
    store: store,
    video: video,
    route: route,
    openLink: openLink,
    WorkbenchError: WorkbenchError,
  });

  Object.defineProperty(window, "workbench", { value: workbench, writable: false, configurable: false, enumerable: true });
  Object.defineProperty(window, "WorkbenchError", { value: WorkbenchError, writable: false, configurable: false, enumerable: false });
})();
`;
