import type { CookieConfig, ReconnectStep } from "./types";

export const CRED_REF_RE = /\{\{cred:([a-z0-9_]+)\}\}/g;
export const RECONNECT_MAX_TIMEOUT_MS = 120_000;

export function credentialRefs(value: string): string[] {
  return [...value.matchAll(CRED_REF_RE)].map((m) => m[1]);
}

function hostnameOf(url: string, targetDomain: string): string | null {
  try { return new URL(url, "https://" + targetDomain.replace(/^\./, "")).hostname.toLowerCase(); } catch { return null; }
}

function hostAllowed(host: string, allowed: string[]): boolean {
  return allowed.some((d) => host === d || host.endsWith("." + d));
}

/** Every string-valued field of a step except fill.value. */
function nonFillStrings(step: ReconnectStep): string[] {
  return Object.entries(step)
    .filter(([k, v]) => typeof v === "string" && !("fill" in step && k === "value"))
    .map(([, v]) => v as string);
}

/**
 * Structural checks the type system cannot express. Returned messages are for
 * plugin authors (logged at load), so they name the step index.
 */
export function validateCookieRecipe(auth: CookieConfig): string[] {
  const errs: string[] = [];
  const r = auth.reconnect;
  if (!r) return errs;
  if (!auth.session?.dead) errs.push("reconnect requires session.dead");
  const steps: unknown[] = Array.isArray(r.steps) ? r.steps : [];
  if (steps.length === 0) errs.push("reconnect.steps must be a non-empty array");
  if (r.timeoutMs !== undefined) {
    if (typeof r.timeoutMs !== "number" || !(r.timeoutMs > 0 && r.timeoutMs <= RECONNECT_MAX_TIMEOUT_MS)) {
      errs.push(`reconnect.timeoutMs must be a number in (0, ${RECONNECT_MAX_TIMEOUT_MS}]`);
    }
  }

  const stringList = (v: unknown, name: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
      errs.push(`${name} must be an array of strings`);
      return [];
    }
    return v as string[];
  };
  const hasTarget = typeof auth.targetDomain === "string" && auth.targetDomain !== "";
  if (!hasTarget) errs.push("targetDomain must be a non-empty string");

  const declared = new Set<string>();
  if (r.credentials !== undefined) {
    if (!Array.isArray(r.credentials)) {
      errs.push("reconnect.credentials must be an array");
    } else {
      r.credentials.forEach((c, i) => {
        if (typeof c !== "object" || c === null || typeof (c as { key?: unknown }).key !== "string") {
          errs.push(`credentials[${i}]: must be an object with a string key`);
        } else {
          declared.add((c as { key: string }).key);
        }
      });
    }
  }
  const allowed = [
    ...(hasTarget ? [auth.targetDomain] : []),
    ...stringList(auth.cookieDomains, "cookieDomains"),
    ...stringList(r.allowHosts, "reconnect.allowHosts"),
  ].map((d) => d.replace(/^\./, "").toLowerCase());

  steps.forEach((raw, i) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errs.push(`step ${i}: must be an object`);
      return;
    }
    const step = raw as ReconnectStep;
    for (const s of nonFillStrings(step)) {
      if (credentialRefs(s).length) errs.push(`step ${i}: {{cred:…}} is only allowed in fill.value`);
    }
    if ("fill" in step) {
      if (typeof step.value !== "string") {
        errs.push(`step ${i}: fill.value must be a string`);
      } else {
        for (const key of credentialRefs(step.value)) {
          if (!declared.has(key)) errs.push(`step ${i}: undeclared credential "${key}"`);
        }
      }
    }
    const isGoto = "goto" in step;
    const url = isGoto ? step.goto : "waitUrl" in step ? step.waitUrl : undefined;
    if (isGoto || "waitUrl" in step) {
      const kind = isGoto ? "goto" : "waitUrl";
      if (typeof url !== "string") {
        errs.push(`step ${i}: ${kind} must be a string`);
      } else if (isGoto && url === "loginUrl") {
        // allowed literal
      } else if (/[\u0000-\u0020\u007f]/.test(url)) {
        errs.push(`step ${i}: ${kind} must not contain whitespace or control characters`);
      } else if (url.startsWith("/") || /^https?:\/\//i.test(url)) {
        // Resolve instead of pattern-matching: the URL parser is what the
        // browser will agree with, and relative paths resolve against targetDomain.
        const host = hostnameOf(url, hasTarget ? auth.targetDomain : "invalid.invalid");
        if (!host || !hostAllowed(host, allowed)) {
          errs.push(`step ${i}: host ${host ?? url} not in targetDomain/cookieDomains/allowHosts`);
        }
      } else {
        errs.push(`step ${i}: ${kind} must be ${isGoto ? '"loginUrl", ' : ""}a /path, or an absolute http(s) URL on an allowed host`);
      }
    }
  });
  return errs;
}

/**
 * Checks for session.refresh. Messages are for plugin authors (logged at
 * load); a refresh block with any error is dropped, the rest of the manifest
 * (including a valid reconnect recipe) stays.
 */
export function validateCookieRefresh(auth: CookieConfig): string[] {
  const errs: string[] = [];
  const r = auth.session?.refresh as unknown;
  if (r === undefined) return errs;
  if (typeof r !== "object" || r === null || Array.isArray(r)) return ["session.refresh must be an object"];
  const { method, path, when } = r as { method?: unknown; path?: unknown; when?: unknown };
  if (method !== undefined && method !== "GET" && method !== "POST") {
    errs.push('session.refresh.method must be "GET" or "POST"');
  }
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    errs.push('session.refresh.path must be a string starting with "/"');
  } else if (/[\u0000-\u0020\u007f\\]/.test(path)) {
    errs.push("session.refresh.path must not contain whitespace, control characters or backslashes");
  }
  if (when !== undefined) {
    if (typeof when !== "object" || when === null || Array.isArray(when)) {
      errs.push("session.refresh.when must be an object");
    } else {
      const { status, bodyIncludes } = when as { status?: unknown; bodyIncludes?: unknown };
      if (
        status !== undefined &&
        (!Array.isArray(status) || status.length === 0 || status.some((x) => !Number.isInteger(x) || x < 100 || x > 599))
      ) {
        errs.push("session.refresh.when.status must be a non-empty array of HTTP status codes");
      }
      if (bodyIncludes !== undefined && (typeof bodyIncludes !== "string" || bodyIncludes === "")) {
        errs.push("session.refresh.when.bodyIncludes must be a non-empty string");
      }
    }
  }
  return errs;
}

/** Lowercase, no leading dot (cookie-domain form) and no single trailing dot (FQDN form). */
function bareHost(host: string): string {
  return host.toLowerCase().replace(/^\./, "").replace(/\.$/, "");
}

/**
 * Checks for a cookie manifest's `instance` block. The server swaps the
 * default host for the chosen one by comparing against `instance.default`, so
 * the default must be on `targetDomain` (compared by host, case-insensitive,
 * trailing dot ignored; a port is allowed) and an absolute `loginUrl` must be
 * on that host too. Otherwise a connection on the default would send cookies
 * to one host and log in on another. A block with any error is dropped (the
 * plugin keeps working pinned to the manifest host).
 */
export function validateCookieInstanceBlock(auth: CookieConfig): string[] {
  const inst = auth.instance as unknown;
  if (inst === undefined) return [];
  if (typeof inst !== "object" || inst === null || Array.isArray(inst)) return ["instance must be an object"];
  const def = (inst as { default?: unknown }).default;
  if (typeof def !== "string") return ["instance.default must be a string"];
  const target = typeof auth.targetDomain === "string" ? bareHost(auth.targetDomain) : "";
  if (!target) return ["instance needs a targetDomain"];
  const errs: string[] = [];
  let defHost: string | null = null;
  try {
    defHost = bareHost(new URL(def).hostname);
  } catch {
    errs.push("instance.default must be an absolute URL");
  }
  if (defHost !== null && defHost !== target) {
    errs.push(`instance.default host ${defHost} must equal targetDomain ${target}`);
  }
  if (typeof auth.loginUrl === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(auth.loginUrl)) {
    let loginHost: string | null = null;
    try {
      loginHost = bareHost(new URL(auth.loginUrl).hostname);
    } catch {
      errs.push("loginUrl must be a valid URL");
    }
    if (loginHost !== null && loginHost !== target) {
      errs.push(`loginUrl host ${loginHost} must equal targetDomain ${target} when instance is set`);
    }
  }
  return errs;
}
