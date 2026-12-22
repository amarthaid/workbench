// Tell every open room stream of a Space, on every process, to recheck its
// access now: after a redeploy, an update, a share change or a delete. Kept in
// its own module so callers (the spaces plugin, the portal API) do not pull in
// the hub's state. Best effort: the periodic recheck covers a lost kick.
import { config } from "../../config";
import { kickSpace } from "./hub";

export function kickRoom(spaceName: string): void {
  if (!config.ROOMS_ENABLED) return;
  try {
    kickSpace(spaceName);
  } catch (e) {
    console.error(`[rooms] kick failed: space=${spaceName}: ` + (e instanceof Error ? e.message : String(e)));
  }
}
