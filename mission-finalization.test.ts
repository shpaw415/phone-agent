import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

test("settles outbound missions immediately and recovers matching historical calls", () => {
  const home = mkdtempSync(join("/tmp", "phone-agent-test-"));
  try {
    const result = Bun.spawnSync([process.execPath, "-e", `
      import assert from "node:assert/strict";
      import { DATA_DIR, finalizeFromStatus, loadCalls, loadDetail, loadMissions, reconcileMissions, saveDetail, upsertSummary, writeJsonFile } from "./server/core.ts";
      assert.equal(DATA_DIR, process.env.HOME + "/.open-bot/pages-data/phone-agent-test");
      const startedAt = "2026-01-01T00:00:00Z";
      const mission = (id, callSid) => ({ id, callSid, status: "ringing", createdAt: startedAt, to: "+15550100100", mission: "test" });
      writeJsonFile("missions.json", [mission("m1", "CA1"), mission("m2"), mission("m3", "CA3"), mission("m4", "CA4"), mission("m5", "CA5")]);
      const call = { callSid: "CA1", direction: "out", startedAt, status: "in-progress", transcript: [] };
      saveDetail(call);
      upsertSummary(call);
      assert.match(finalizeFromStatus("CA1", "completed", 20), /Delivery unknown.*No call transcript/);
      const first = loadMissions()[0];
      assert.equal(first.status, "done");
      assert.equal(first.endedAt, loadDetail("CA1").endedAt);
      assert.equal(finalizeFromStatus("CA1", "completed", 20), undefined);
      finalizeFromStatus("CA1", "ringing", NaN);
      assert.equal(loadDetail("CA1").status, "completed");
      assert.deepEqual(loadMissions()[0], first);
      finalizeFromStatus("CA2", "no-answer", 0, "m2");
      assert.equal(loadMissions()[1].status, "no_answer");
      assert.equal(loadMissions()[1].callSid, "CA2");
      finalizeFromStatus("CA-other", "completed", 20, "m4");
      const historical = { ...call, callSid: "CA3", missionId: "m3", status: "completed", endedAt: startedAt, transcript: [{ role: "agent", text: "Hello", ts: startedAt }] };
      saveDetail(historical);
      upsertSummary(historical);
      upsertSummary({ ...historical, callSid: "CA5", missionId: "different-mission" });
      // Marketplace c3198113: the bridge close marks an outbound call "completed"
      // without endedAt when the provider status callback is lost; the orphaned
      // mission must still settle with a delivery-unknown report and the call
      // record must gain an end time so it appears in the history list.
      const missions6 = loadMissions();
      missions6.push({ id: "m6", callSid: "CA6", status: "ringing", createdAt: startedAt, to: "+15550100100", mission: "test" });
      writeJsonFile("missions.json", missions6);
      const orphan = { callSid: "CA6", direction: "out", missionId: "m6", startedAt, status: "completed", answered: true, transcript: [] };
      saveDetail(orphan);
      upsertSummary(orphan);
      const recovered = reconcileMissions();
      assert.equal(recovered[2].status, "done");
      assert.match(recovered[2].report, /See the call transcript/);
      assert.equal(recovered[3].status, "ringing");
      assert.equal(recovered[4].status, "ringing");
      assert.equal(recovered[5].status, "done");
      assert.match(recovered[5].report, /Delivery unknown.*No call transcript/);
      assert.equal(loadDetail("CA6").endedAt, recovered[5].endedAt);
      assert.equal(loadCalls().find((c) => c.callSid === "CA6").endedAt, recovered[5].endedAt);
      assert.deepEqual(loadMissions(), recovered);
    `], { cwd: import.meta.dir, env: { HOME: home, OPEN_BOT_PLUGIN_ID: "phone-agent-test" }, stderr: "pipe" });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
