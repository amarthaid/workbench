import { describe, it, expect, beforeEach, vi } from "vitest";
import { db } from "../../src/db";
import { claimJob, listJobStatus, secondsSinceLastRun, startScheduler } from "../../src/scheduler/runner";

beforeEach(async () => {
  await db.run("DELETE FROM scheduler_jobs");
});

const backdate = (job: string, seconds: number) =>
  db.run("UPDATE scheduler_jobs SET last_started_at = last_started_at - ? WHERE job = ?", [seconds, job]);

describe("claimJob", () => {
  it("the first caller gets a job nobody has run, the next one does not", async () => {
    expect(await claimJob(db, "j", 60, "a")).toBe(true);
    expect(await claimJob(db, "j", 60, "b")).toBe(false);
  });

  it("is claimable again once an interval has passed, by the database clock", async () => {
    await claimJob(db, "j", 60, "a");
    await backdate("j", 59);
    expect(await claimJob(db, "j", 60, "b")).toBe(false);
    await backdate("j", 2);
    expect(await claimJob(db, "j", 60, "b")).toBe(true);
    const row = await db.get<{ owner: string }>("SELECT owner FROM scheduler_jobs WHERE job = ?", ["j"]);
    expect(row?.owner).toBe("b");
  });

  it("exactly one of many concurrent callers wins", async () => {
    const won = await Promise.all(Array.from({ length: 12 }, (_, i) => claimJob(db, "race", 60, `p${i}`)));
    expect(won.filter(Boolean)).toHaveLength(1);
    await backdate("race", 61);
    const again = await Promise.all(Array.from({ length: 12 }, (_, i) => claimJob(db, "race", 60, `p${i}`)));
    expect(again.filter(Boolean)).toHaveLength(1);
  });

  it("jobs do not block each other", async () => {
    expect(await claimJob(db, "one", 60, "a")).toBe(true);
    expect(await claimJob(db, "two", 60, "a")).toBe(true);
  });
});

describe("startScheduler", () => {
  it("runs each due job once and records the outcome", async () => {
    const ok = vi.fn(async () => undefined);
    const bad = vi.fn(async () => {
      throw new Error("disk on fire");
    });
    const onRun = vi.fn();
    const warn = vi.fn();
    const s = startScheduler({
      db,
      owner: "me",
      tickMs: 3_600_000,
      onRun,
      warn,
      jobs: [
        { name: "ok", intervalSeconds: 60, run: ok },
        { name: "bad", intervalSeconds: 60, run: bad },
      ],
    });
    await s.tick(); // joins the pass started at boot
    await s.tick(); // nothing due any more
    await s.stop();
    expect(ok).toHaveBeenCalledTimes(1);
    expect(bad).toHaveBeenCalledTimes(1);
    expect(onRun.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["ok", "ok"],
      ["bad", "failed"],
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("bad failed: disk on fire"));
    const status = await listJobStatus(db);
    expect(status.find((j) => j.job === "ok")).toMatchObject({ last_ok: true, last_error: null });
    expect(status.find((j) => j.job === "bad")).toMatchObject({ last_ok: false, last_error: "disk on fire" });
    expect(status.every((j) => j.last_finished_at !== null && j.last_duration_ms !== null)).toBe(true);
  });

  it("two schedulers on one database run a job once between them", async () => {
    const run = vi.fn(async () => undefined);
    const jobs = [{ name: "shared", intervalSeconds: 60, run }];
    const a = startScheduler({ db, owner: "a", tickMs: 3_600_000, jobs });
    const b = startScheduler({ db, owner: "b", tickMs: 3_600_000, jobs });
    await Promise.all([a.tick(), b.tick()]);
    await Promise.all([a.stop(), b.stop()]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a failing job does not stop the ones after it, and a later pass runs it again", async () => {
    let fail = true;
    const flaky = vi.fn(async () => {
      if (fail) throw new Error("no");
    });
    const after = vi.fn(async () => undefined);
    const s = startScheduler({
      db,
      owner: "me",
      tickMs: 3_600_000,
      warn: () => undefined,
      jobs: [
        { name: "flaky", intervalSeconds: 60, run: flaky },
        { name: "after", intervalSeconds: 60, run: after },
      ],
    });
    await s.tick();
    expect(after).toHaveBeenCalledTimes(1);
    fail = false;
    await backdate("flaky", 61);
    await s.tick();
    await s.stop();
    expect(flaky).toHaveBeenCalledTimes(2);
    expect((await listJobStatus(db)).find((j) => j.job === "flaky")?.last_ok).toBe(true);
  });

  it("stop waits for the job in flight and starts nothing after it", async () => {
    let release: () => void = () => undefined;
    const slow = vi.fn(() => new Promise<void>((r) => (release = r)));
    const next = vi.fn(async () => undefined);
    const s = startScheduler({
      db,
      owner: "me",
      tickMs: 3_600_000,
      jobs: [
        { name: "slow", intervalSeconds: 60, run: slow },
        { name: "next", intervalSeconds: 60, run: next },
      ],
    });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    let stopped = false;
    const stopping = s.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(next).not.toHaveBeenCalled();
  });
});

describe("secondsSinceLastRun", () => {
  it("is null before anything ran, then the age of the newest start", async () => {
    expect(await secondsSinceLastRun(db)).toBeNull();
    await claimJob(db, "old", 60, "a");
    await backdate("old", 900);
    expect(await secondsSinceLastRun(db)).toBeGreaterThanOrEqual(900);
    await claimJob(db, "new", 60, "a");
    expect(await secondsSinceLastRun(db)).toBeLessThan(5);
  });
});
