#!/usr/bin/env npx tsx
/**
 * Discovery script: creates a test recovery step with HR-based end condition,
 * reads it back from Garmin, and prints what they stored.
 * Tries conditionTypeId candidates: 4, 5, 6 with "heart.rate" key.
 */
import "dotenv/config";
import GarminConnectModule from "@gooin/garmin-connect";
const GarminConnect = (GarminConnectModule as any).GarminConnect ?? GarminConnectModule;
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DI_TOKEN_BASE = path.join(os.homedir(), ".garminconnect");
const TEST_WORKOUT_NAME = "__HR_EndCondition_Discovery__";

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

// Build test workout with the given HR end condition on the recovery step
function buildTestWorkout(conditionTypeId: number, conditionTypeKey: string, compareOp: string, hrBpm: number) {
  return {
    workoutName: TEST_WORKOUT_NAME,
    description: `Discovery test: conditionTypeId=${conditionTypeId} key=${conditionTypeKey} compare=${compareOp} bpm=${hrBpm}`,
    sportType: { sportTypeId: 1, sportTypeKey: "running" },
    estimatedDurationInSecs: 300,
    workoutSegments: [{
      segmentOrder: 1,
      sportType: { sportTypeId: 1, sportTypeKey: "running" },
      workoutSteps: [
        {
          // 60s run interval (fixed time)
          type: "ExecutableStepDTO",
          stepId: null,
          stepOrder: 1,
          childStepId: null,
          stepType: { stepTypeId: 3, stepTypeKey: "interval" },
          endCondition: { conditionTypeId: 2, conditionTypeKey: "time" },
          endConditionValue: 60,
          endConditionCompare: null,
          targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
          targetValueOne: null,
          targetValueTwo: null,
        },
        {
          // Recovery step ending when HR drops below hrBpm
          type: "ExecutableStepDTO",
          stepId: null,
          stepOrder: 2,
          childStepId: null,
          stepType: { stepTypeId: 4, stepTypeKey: "recovery" },
          endCondition: { conditionTypeId: conditionTypeId, conditionTypeKey: conditionTypeKey },
          endConditionValue: hrBpm,
          endConditionCompare: compareOp,
          endConditionZone: null,
          targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
          targetValueOne: null,
          targetValueTwo: null,
        },
      ],
    }],
  };
}

async function main() {
  const gc = await getGarminClient();

  // Clean up any previous discovery workouts
  const existing = await gc.getWorkouts(0, 50);
  for (const w of existing) {
    if (w.workoutName === TEST_WORKOUT_NAME) {
      await gc.deleteWorkout({ workoutId: w.workoutId });
      console.log(`Deleted old test workout ${w.workoutId}`);
    }
  }

  // Try candidates in order of likelihood
  const candidates = [
    // HR value-based variants
    { conditionTypeId: 5, conditionTypeKey: "heart.rate", compare: null },
    { conditionTypeId: 5, conditionTypeKey: "heart.rate", compare: "LESS_THAN_OR_EQUAL" },
    { conditionTypeId: 5, conditionTypeKey: "heart.rate", compare: "less_than" },
    { conditionTypeId: 5, conditionTypeKey: "heart.rate.less.than", compare: null },
    // Zone-based variants (end when entering zone 2)
    { conditionTypeId: 6, conditionTypeKey: "heart.rate.zone", compare: null },
    { conditionTypeId: 6, conditionTypeKey: "heart.rate.zone", compare: "LESS_THAN" },
    // Other possible IDs
    { conditionTypeId: 7, conditionTypeKey: "heart.rate", compare: null },
    { conditionTypeId: 8, conditionTypeKey: "heart.rate", compare: null },
    { conditionTypeId: 9, conditionTypeKey: "heart.rate", compare: null },
  ];

  for (const cand of candidates) {
    console.log(`\nTrying conditionTypeId=${cand.conditionTypeId} key=${cand.conditionTypeKey} compare=${cand.compare}`);
    const json = buildTestWorkout(cand.conditionTypeId, cand.conditionTypeKey, cand.compare, 130);

    let created: any;
    try {
      created = await gc.addWorkout(json);
      console.log(`  Created workout ${created.workoutId}`);
    } catch (e: any) {
      console.log(`  CREATE FAILED: ${e.message}`);
      continue;
    }

    // Wait a moment then fetch back
    await new Promise(r => setTimeout(r, 1500));

    let fetched: any;
    try {
      // Fetch workout details
      const allWorkouts = await gc.getWorkouts(0, 5);
      fetched = allWorkouts.find((w: any) => w.workoutId === created.workoutId);
      if (!fetched) {
        // Try fetching directly
        const url = `https://connectapi.garmin.com/workout-service/workout/${created.workoutId}`;
        fetched = await (gc.client as any).get(url);
      }
    } catch (e: any) {
      console.log(`  FETCH FAILED: ${e.message}`);
    }

    if (fetched) {
      const recoveryStep = fetched.workoutSegments?.[0]?.workoutSteps?.[1];
      console.log(`  Recovery step endCondition: ${JSON.stringify(recoveryStep?.endCondition)}`);
      console.log(`  endConditionValue: ${recoveryStep?.endConditionValue}`);
      console.log(`  endConditionCompare: ${recoveryStep?.endConditionCompare}`);
      console.log(`  endConditionZone: ${recoveryStep?.endConditionZone}`);
    }

    // Delete this test
    await gc.deleteWorkout({ workoutId: created.workoutId });
    console.log(`  Deleted test workout ${created.workoutId}`);

    // If we got a non-null conditionTypeId back, we found the right format
    if (fetched?.workoutSegments?.[0]?.workoutSteps?.[1]?.endCondition?.conditionTypeId) {
      console.log(`\n✅ SUCCESS with conditionTypeId=${cand.conditionTypeId}`);
      break;
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
