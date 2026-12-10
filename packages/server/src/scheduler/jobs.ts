// What the scheduler runs. Every job is an expiry sweep: readers already
// ignore expired rows (`expires_at > now` in each lookup), so these only keep
// tables and disks from growing, and running one late or twice is harmless.
import { config } from "../config";
import { db } from "../db";
import { reapExpired as reapPendingConnections } from "../auth/connections";
import path from "node:path";
import { workspaceRoot } from "../workspace/dir";
import { reapProfiles } from "../reap/profiles";
import { reapWorkspace } from "../reap/workspace";
import type { Job } from "./runner";

const nowSec = () => Math.floor(Date.now() / 1000);
// Same default as auth/profile-chromium.ts, which is not imported here: it
// pulls in Playwright, and a sweep needs a path.
const profilesDir = () => config.BROWSER_PROFILES_DIR || path.join(config.DATA_DIR, "browser-profiles");

export function buildJobs(): Job[] {
  const jobs: Job[] = [
    {
      // pending_auth is the one short-TTL handshake table: OAuth state, connect
      // links, jot and Space upload tokens, vault one-time links, presigned
      // workspace URLs, refresh locks. Connect links first: an overdue PENDING
      // link is marked EXPIRED so `wait_for_connection` can say so, and its
      // row carries a grace period in expires_at for exactly that.
      name: "pending-auth",
      intervalSeconds: 60,
      async run() {
        await reapPendingConnections();
        await db.run("DELETE FROM pending_auth WHERE expires_at < ?", [nowSec()]);
      },
    },
    {
      name: "oauth-auth-codes",
      intervalSeconds: 300,
      run: () => db.run("DELETE FROM oauth_auth_codes WHERE expires_at < ?", [nowSec()]),
    },
    {
      name: "oauth-refresh-tokens",
      intervalSeconds: 3600,
      run: () => db.run("DELETE FROM oauth_refresh_tokens WHERE expires_at < ?", [nowSec()]),
    },
  ];

  // Disk sweeps need the shared volumes mounted where this process runs, so
  // they are opt-in. The same sweeps stay available as `npm run reap`.
  if (config.SCHEDULER_DISK_SWEEPS) {
    jobs.push(
      {
        name: "workspace-files",
        intervalSeconds: 3600,
        run: () =>
          reapWorkspace({
            dir: workspaceRoot(),
            ttlHours: config.WORKSPACE_TTL_HOURS,
            maxBytesPerUser: config.WORKSPACE_MAX_BYTES_PER_USER,
            dryRun: false,
          }),
      },
      {
        name: "browser-profiles",
        intervalSeconds: 6 * 3600,
        run: () => reapProfiles({ baseDir: profilesDir(), ttlDays: config.BROWSER_PROFILE_TTL_DAYS, dryRun: false }),
      }
    );
  }
  return jobs;
}
