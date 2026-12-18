import { metaTools, metaToolSchemas } from "./meta-tools";
import { renderResultText } from "./result-overflow";

// Result size cap and overflow-to-URL live in ./result-overflow.
export { MAX_RESULT_CHARS } from "./result-overflow";

export async function handleMcpRequest(body: Record<string, unknown>, userId: string): Promise<Record<string, unknown> | null> {
  const { method, params, id } = body;

  // MCP lifecycle: initialize handshake.
  if (method === "initialize") {
    const requested = (params as { protocolVersion?: string } | undefined)?.protocolVersion;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: requested ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "a-workbench", version: "0.1.0" },
      },
    };
  }

  // Client confirms it's done initializing — no response required.
  if (method === "notifications/initialized" || method === "initialized") {
    return null;
  }

  // Optional capability methods: respond with empty lists so clients don't
  // treat them as protocol violations.
  if (method === "resources/list") {
    return { jsonrpc: "2.0", id, result: { resources: [] } };
  }
  if (method === "prompts/list") {
    return { jsonrpc: "2.0", id, result: { prompts: [] } };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: metaTools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: metaToolSchemas[t.name] ?? { type: "object", properties: {} },
        })),
      },
    };
  }

  if (method === "tools/call") {
    const toolParams = params as { name: string; arguments: Record<string, unknown> };
    const tool = metaTools.find((t) => t.name === toolParams.name);
    if (!tool) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Tool not found: ${toolParams.name}` },
      };
    }

    const parsed = tool.inputSchema.safeParse(toolParams.arguments);
    if (!parsed.success) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Invalid arguments: ${parsed.error.message}` },
      };
    }

    const result = await tool.handler({ userId }, parsed.data as any);

    // A plugin handler may return an image sentinel; surface it as a real MCP
    // image content block instead of JSON text. The renderer stays agnostic of
    // which meta-tool produced the result: it just looks for `_mcpImage`
    // wherever it can sit — on the value itself, under a `{ result }` wrapper,
    // or inside an `execute_tools` `{ results: [{ result }] }` batch (which may
    // carry several screenshots). Any sentinels found become image blocks;
    // otherwise the whole result is text-wrapped.
    type Img = { data: string; mimeType: string };
    const isImg = (v: unknown): v is Img =>
      !!v && typeof v === "object" &&
      typeof (v as Img).data === "string" && typeof (v as Img).mimeType === "string";
    const MAX_DEPTH = 8;
    // Walks the value (any nesting, so `return` projections and batches work too).
    const collectImages = (node: unknown, depth = 0): Img[] => {
      if (!node || typeof node !== "object" || depth > MAX_DEPTH) return [];
      if (Array.isArray(node)) return node.flatMap((n) => collectImages(n, depth + 1));
      const rec = node as Record<string, unknown>;
      const own: Img[] = [];
      if (isImg(rec._mcpImage)) own.push(rec._mcpImage);
      if (Array.isArray(rec._mcpImages)) own.push(...rec._mcpImages.filter(isImg));
      for (const [k, v] of Object.entries(rec)) {
        if (k === "_mcpImage" || k === "_mcpImages") continue;
        own.push(...collectImages(v, depth + 1));
      }
      return own;
    };
    // The same value without image payloads, so any text/errors beside an image
    // still reach the caller. Parts that held only images prune away.
    const stripImages = (node: unknown, depth = 0): unknown => {
      if (!node || typeof node !== "object" || depth > MAX_DEPTH) return node;
      if (Array.isArray(node)) {
        const out = node
          .filter((n) => !(n && typeof n === "object" && (n as { data?: unknown }).data === "<image omitted>"))
          .map((n) => stripImages(n, depth + 1))
          .filter((n) => n !== undefined);
        return out.length === 0 && node.length > 0 ? undefined : out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === "_mcpImage" || k === "_mcpImages" || v === undefined) continue;
        const sv = stripImages(v, depth + 1);
        if (sv !== undefined) out[k] = sv;
      }
      return Object.keys(out).length === 0 && Object.keys(node as object).length > 0 ? undefined : out;
    };
    const images = collectImages(result);
    let content: Array<Record<string, unknown>>;
    if (images.length) {
      content = images.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType }));
      const rest = stripImages(result);
      if (rest !== undefined) content.push({ type: "text", text: await renderResultText(userId, rest) });
    } else {
      content = [{ type: "text", text: await renderResultText(userId, result) }];
    }

    return {
      jsonrpc: "2.0",
      id,
      result: { content },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
