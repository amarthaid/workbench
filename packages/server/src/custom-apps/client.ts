import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { safeFetch } from "./ssrf";
import { withVia } from "./loop-guard";
import { readVersion } from "../version";
import { fingerprint } from "./headers";

export interface RemoteTool {
  name: string;
  description?: string;
  /** 2025-spec tool metadata — preserved so hints like readOnly/destructive survive. */
  title?: string;
  annotations?: unknown;
  /** JSON Schema from the remote server — passed through, never zod-ified. */
  inputSchema: unknown;
}

// Identifies workbench to the remote MCP server (logs / consent screens).
const CLIENT_INFO = { name: "workbench", version: readVersion() };

// Every request to a custom app names the workbench instances it has passed
// through, so a custom app that leads back here is refused. See loop-guard.ts.
const viaFetch = withVia(safeFetch);

// Tool calls can be long-running; without this the SDK's default ~60s timeout
// kills them. Progress resets the per-request timer, maxTotal is a hard ceiling.
const TOOL_TIMEOUT_MS = 120_000;
const TOOL_MAX_TOTAL_MS = 600_000;

// Session cache: stateful MCP servers keep state in a session (Mcp-Session-Id),
// so a fresh Client + initialize per call would lose it. Keyed by user:server;
// a header change (token refresh, edited key) closes the old session — its
// credentials are stale for the server anyway.
const sessions = new Map<string, { client: Client; fp: string }>();

async function getSession(userId: string, baseUrl: string, headers: Record<string, string>): Promise<Client> {
  const key = `${userId}::${baseUrl}`;
  const fp = fingerprint(headers);
  const existing = sessions.get(key);
  if (existing && existing.fp === fp) return existing.client;
  if (existing) await existing.client.close().catch(() => undefined);

  const client = new Client(CLIENT_INFO);
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(baseUrl), {
        requestInit: { headers },
        fetch: viaFetch,
      })
    );
  } catch (e) {
    await client.close().catch(() => undefined);
    // Legacy HTTP+SSE-only servers (2024-11-05 spec) reject the streamable
    // handshake with a 4xx — retry over SSE (SDK-recommended fallback).
    // Fall back to SSE only when the streamable handshake is genuinely
    // unsupported (404/405), not on 401/403 (an auth failure is a real error).
    if (e instanceof StreamableHTTPError && (e.code === 404 || e.code === 405)) {
      const sse = new Client(CLIENT_INFO);
      await sse.connect(
        new SSEClientTransport(new URL(baseUrl), {
          requestInit: { headers },
          fetch: viaFetch,
        })
      );
      sessions.set(key, { client: sse, fp });
      return sse;
    }
    throw e;
  }
  sessions.set(key, { client, fp });
  return client;
}

/** Drop a cached session (delete/disconnect, or server-side expiry). */
export function evictSession(userId: string, baseUrl: string): void {
  const key = `${userId}::${baseUrl}`;
  const s = sessions.get(key);
  if (s) {
    void s.client.close().catch(() => undefined);
    sessions.delete(key);
  }
}

// A 404/410 means the server killed the session — evict so the next call
// reconnects instead of reusing a dead client until the headers change.
async function withEviction<T>(userId: string, baseUrl: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StreamableHTTPError && (e.code === 404 || e.code === 410)) {
      evictSession(userId, baseUrl);
    }
    throw e;
  }
}

export async function discoverTools(userId: string, baseUrl: string, headers: Record<string, string>): Promise<RemoteTool[]> {
  const client = await getSession(userId, baseUrl, headers);
  return withEviction(userId, baseUrl, async () => {
    const { tools } = await client.listTools();
    return tools.map((t) => {
      const tool = t as { name: string; description?: string; title?: string; annotations?: unknown; inputSchema: unknown };
      return {
        name: tool.name,
        description: tool.description,
        title: tool.title,
        annotations: tool.annotations,
        inputSchema: tool.inputSchema,
      };
    });
  });
}

// Per-result bounds on images from a remote MCP server.
const MAX_IMAGES = 4;
const MAX_IMAGE_B64_CHARS = 8_000_000;

export async function callRemoteTool(
  userId: string,
  baseUrl: string,
  headers: Record<string, string>,
  remoteName: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const client = await getSession(userId, baseUrl, headers);
  return withEviction(userId, baseUrl, async () => {
    const result = (await client.callTool(
      { name: remoteName, arguments: args },
      undefined,
      { timeout: TOOL_TIMEOUT_MS, resetTimeoutOnProgress: true, maxTotalTimeout: TOOL_MAX_TOTAL_MS }
    )) as {
      content?: Array<Record<string, unknown>>;
      isError?: boolean;
    };
    // Image blocks stay out of `content` (base64 would bloat the model context
    // as text). They ride along as `_mcpImages`, which the /mcp renderer turns
    // into real image content blocks; `content` keeps a marker in their place.
    // The remote is untrusted: bound count, size and mime type.
    const images: { data: string; mimeType: string }[] = [];
    const content = (result.content ?? []).map((block) => {
      if (block.type !== "image") return block;
      const mime = typeof block.mimeType === "string" ? block.mimeType : "";
      const ok =
        typeof block.data === "string" &&
        /^image\/[a-z0-9.+-]{1,40}$/i.test(mime) &&
        block.data.length <= MAX_IMAGE_B64_CHARS &&
        images.length < MAX_IMAGES;
      if (ok) images.push({ data: block.data as string, mimeType: mime });
      return { type: "image", mimeType: mime || undefined, data: ok ? "<image omitted>" : "<image refused: invalid or too large>" };
    });
    return images.length
      ? { content, isError: result.isError, _mcpImages: images }
      : { content, isError: result.isError };
  });
}
