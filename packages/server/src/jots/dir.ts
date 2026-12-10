import path from "node:path";
import { config } from "../config";

// Where jots live on disk. Mirrors the browser-profiles default: under
// DATA_DIR unless JOTS_DIR overrides it. Resolved (absolute) so the serve
// traversal guard can compare prefixes reliably.
export function jotsRoot(): string {
  const base = config.JOTS_DIR || path.join(config.DATA_DIR, "jots");
  return path.resolve(base);
}
