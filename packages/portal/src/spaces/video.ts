// Turns a link a Space hands over into a player URL, and decides whether the
// admin's allowlist covers it. Pure: no DOM, no network.

export interface EmbedTarget {
  url: string;
  provider: string;
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const YT_ID = /^[A-Za-z0-9_-]{6,20}$/;
const YT_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"]);

/** An https URL with no credentials and the default port, or null. */
function parseSafe(input: string): URL | null {
  if (typeof input !== "string" || CONTROL.test(input)) return null;
  const raw = input.trim();
  if (!/^https:\/\//i.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !u.hostname) return null;
  return u;
}

function youtube(id: string | undefined, u: URL): EmbedTarget | null {
  if (!id || !YT_ID.test(id)) return null;
  const t = u.searchParams.get("start") ?? u.searchParams.get("t");
  const start = t !== null && /^\d{1,6}$/.test(t) ? `?start=${Number(t)}` : "";
  return { url: `https://www.youtube-nocookie.com/embed/${id}${start}`, provider: "youtube" };
}

export function toEmbedUrl(input: string): EmbedTarget | null {
  const u = parseSafe(input);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);

  if (host === "youtu.be") return youtube(parts[0], u);
  if (YT_HOSTS.has(host)) {
    if (parts[0] === "watch") return youtube(u.searchParams.get("v") ?? undefined, u);
    if ((parts[0] === "embed" || parts[0] === "shorts") && parts.length === 2) return youtube(parts[1], u);
    return null;
  }

  if (host === "vimeo.com" || host === "www.vimeo.com") {
    if (!/^\d+$/.test(parts[0] ?? "") || parts.length > 2) return null;
    const hash = parts[1];
    if (hash !== undefined && !/^[A-Za-z0-9]+$/.test(hash)) return null;
    return { url: `https://player.vimeo.com/video/${parts[0]}${hash ? `?h=${hash}` : ""}`, provider: "vimeo" };
  }
  if (host === "player.vimeo.com") {
    if (parts[0] !== "video" || !/^\d+$/.test(parts[1] ?? "") || parts.length !== 2) return null;
    const h = u.searchParams.get("h");
    if (h !== null && !/^[A-Za-z0-9]+$/.test(h)) return null;
    return { url: `https://player.vimeo.com/video/${parts[1]}${h ? `?h=${h}` : ""}`, provider: "vimeo" };
  }

  if (host === "drive.google.com") {
    if (parts[0] !== "file" || parts[1] !== "d" || !/^[A-Za-z0-9_-]+$/.test(parts[2] ?? "")) return null;
    if (parts.length !== 4 || (parts[3] !== "view" && parts[3] !== "preview")) return null;
    return { url: `https://drive.google.com/file/d/${parts[2]}/preview`, provider: "drive" };
  }

  if (host === "loom.com" || host === "www.loom.com") {
    if ((parts[0] !== "share" && parts[0] !== "embed") || !/^[A-Za-z0-9]+$/.test(parts[1] ?? "") || parts.length !== 2) return null;
    return { url: `https://www.loom.com/embed/${parts[1]}`, provider: "loom" };
  }

  // Anything else is shown only if its origin is on the admin list.
  return { url: input.trim(), provider: host };
}

/** Exact host (no subdomains) and, when the entry has a path, a path prefix. */
export function isAllowedEmbed(url: string, origins: string[]): boolean {
  const target = parseSafe(url);
  if (!target) return false;
  for (const entry of origins) {
    const o = parseSafe(entry);
    if (!o || o.hostname.toLowerCase() !== target.hostname.toLowerCase()) continue;
    if (o.pathname === "/" || target.pathname.startsWith(o.pathname)) return true;
  }
  return false;
}
