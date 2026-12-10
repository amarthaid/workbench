import path from "node:path";
import { config } from "../config";

// Where Space files live on disk. Mirrors jots/dir.ts: under DATA_DIR
// unless SPACES_DIR overrides it. Resolved (absolute) so the serve
// traversal guard can compare prefixes reliably.
export function spacesRoot(): string {
  const base = config.SPACES_DIR || path.join(config.DATA_DIR, "spaces");
  return path.resolve(base);
}
