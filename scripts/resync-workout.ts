#!/usr/bin/env npx tsx
import "dotenv/config";
import GarminConnectModule from "@gooin/garmin-connect";
const GarminConnect = (GarminConnectModule as any).GarminConnect ?? GarminConnectModule;
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DI_TOKEN_BASE = path.join(os.homedir(), ".garminconnect");
const COACH_WORKOUT_NAME = "Coach Next Run";
const WORKER_URL = "https://coach-hamm-training.kurt-hamms-account.workers.dev";

// Must stay in sync with push-dashboard-data.ts PROGRESSION_LADDER
const PROGRESSION_LADDER: [number, number][] = [
  [60,  300], [75,  270], [90,  270], [120, 240],
  [150, 210], [180, 180], [210, 150], [240, 120],
  [300,  90], [360,  60], [420,  30], [600,   0],
];

function findDiTokenFile(): string | null {
  if (!fs.existsSync(DI_TOKEN_BASE)) return null;
  for (const entry of fs.readdirSync(DI_TOKEN_BASE)) {
    const p = path.join(DI_TOKEN_BASE, entry, "garmin_tokens.json");
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function getGarminClient() {
  const tokenFile = findDiTokenFile();
  if (!tokenFile) throw new Error("No DI token file found in ~/.garminconnect");
  const tokens = JSON.parse(fs.readFileSync(tokenFile, "utf-8"));
  const gc = new GarminConnect({ username: "garmin", password: "di-auth" });
  const exp = Math.floor(Date.now() / 1000) + 3600;
  gc.client.oauth2Token = { access_token: tokens.di_token, expires_at: exp, token_type: "Bearer" };
  gc.client.oauth1Token = gc.client.oauth1Token ?? {};
  return gc;
}

async function main() {
  const gc = await getGarminClient();

  // Fetch current KV state
  const kv = await fetch(`${WORKER_URL}/api/data`).then(r => r.json() as any);
  const wr = kv.weeklyReport;
  const nextDate = wr?.nextWorkoutDate;
  if (!nextDate) throw new Error("No nextWorkoutDate in KV — run push-dashboard-data first");

  // Read current progression step from KV
  const rwi = kv.runWalkInterval ?? { step: 1, runSecs: 75, walkSecs: 270 };
  const stepIdx = Math.min(Math.max(rwi.step ?? 1, 0), PROGRESSION_LADDER.length - 1);
  const [runSecs, walkSecs] = PROGRESSION_LADDER[stepIdx];
  console.log(`Using progression Step ${stepIdx + 1}/${PROGRESSION_LADDER.length}: ${runSecs}s run / ${walkSecs}s walk`);
  console.log(`Scheduling new workout for ${nextDate}`);

  // HR zones from KV
  const allRuns = (kv.activities ?? []).filter((a: any) => a.type?.includes("running") && a.distanceMi > 0.5 && a.date >= "2026-05-04");
  const observedMaxHR = Math.max(...allRuns.map((r: any) => r.maxHR ?? 0).filter((x: number) => x > 0), 175);
  const zone2Low = Math.round(observedMaxHR * 0.60);
  const runTriggerBpm = Math.round(observedMaxHR * 0.78);  // high zone 2 / zone 3 boundary
  const walkTriggerBpm = zone2Low;                          // 60% max = fully recovered

  const iterations = 10;
  const stepLabel = `Step ${stepIdx + 1}/${PROGRESSION_LADDER.length}`;

  // Delete existing Coach workouts
  const workouts = await gc.getWorkouts(0, 30);
  for (const w of workouts) {
    if (w.workoutName === COACH_WORKOUT_NAME) {
      await gc.deleteWorkout({ workoutId: w.workoutId });
      console.log(`Deleted workout ${w.workoutId} (${w.workoutName})`);
    }
  }

  const workoutJson: any = {
    workoutName: COACH_WORKOUT_NAME,
    description: `AI-coached HR-guided workout. ${stepLabel}. Run until HR > ${runTriggerBpm} bpm, walk until HR < ${walkTriggerBpm} bpm × ${iterations} reps. Scheduled ${nextDate}.`,
    sportType: { sportTypeId: 1, sportTypeKey: "running" },
    estimatedDurationInSecs: 0,
    estimatedDistanceInMeters: 0,
    workoutSegments: [{
      segmentOrder: 1,
      sportType: { sportTypeId: 1, sportTypeKey: "running" },
      workoutSteps: [
        {
          type: "RepeatGroupDTO",
          stepId: null,
          stepOrder: 1,
          stepType: { stepTypeId: 6, stepTypeKey: "repeat" },
          childStepId: 1,
          numberOfIterations: iterations,
          smartRepeat: false,
          endConditionValue: iterations,
          endCondition: { conditionTypeId: 7, conditionTypeKey: "iterations" },
          workoutSteps: [
            {
              // Run until HR rises above runTriggerBpm
              type: "ExecutableStepDTO",
              stepId: null,
              stepOrder: 2,
              childStepId: 1,
              stepType: { stepTypeId: 3, stepTypeKey: "interval" },
              endCondition: { conditionTypeId: 6, conditionTypeKey: "heart.rate" },
              endConditionValue: runTriggerBpm,
              endConditionCompare: "gt",
              endConditionZone: null,
              targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
              targetValueOne: null,
              targetValueTwo: null,
              targetValueUnit: null,
              zoneNumber: null,
            },
            {
              // Walk until HR drops below walkTriggerBpm
              type: "ExecutableStepDTO",
              stepId: null,
              stepOrder: 3,
              childStepId: 1,
              stepType: { stepTypeId: 4, stepTypeKey: "recovery" },
              endCondition: { conditionTypeId: 6, conditionTypeKey: "heart.rate" },
              endConditionValue: walkTriggerBpm,
              endConditionCompare: "lt",
              endConditionZone: null,
              targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
              targetValueOne: null,
              targetValueTwo: null,
              targetValueUnit: null,
              zoneNumber: null,
            },
          ],
        },
        {
          type: "ExecutableStepDTO",
          stepId: null,
          stepOrder: 4,
          childStepId: null,
          stepType: { stepTypeId: 2, stepTypeKey: "cooldown" },
          endCondition: { conditionTypeId: 1, conditionTypeKey: "lap.button" },
          endConditionValue: null,
          targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
          targetValueOne: null,
          targetValueTwo: null,
          zoneNumber: null,
        },
      ],
    }],
  };

  const created = await gc.addWorkout(workoutJson);
  console.log(`Created workout ${created.workoutId}`);

  const scheduleDate = new Date(nextDate + "T12:00:00");
  await gc.scheduleWorkout({ workoutId: created.workoutId }, scheduleDate);
  console.log(`Scheduled for ${nextDate}`);

  // Update KV with new workoutId
  const payload = { ...kv, coachWorkoutId: created.workoutId };
  const secret = process.env.COACH_PUSH_SECRET ?? "";
  const r = await fetch(`${WORKER_URL}/api/push`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Push-Secret": secret },
    body: JSON.stringify(payload),
  });
  console.log(`KV push: ${r.status} — new workoutId ${created.workoutId}`);
}

main().catch(e => { console.error(e); process.exit(1); });
