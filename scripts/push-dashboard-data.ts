#!/usr/bin/env npx tsx
import "dotenv/config";
import GarminConnectModule from "@gooin/garmin-connect";
const GarminConnect = (GarminConnectModule as any).GarminConnect ?? GarminConnectModule;
import Anthropic from "@anthropic-ai/sdk";
import * as stravaClient from "../src/strava/client.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const WORKER_URL = "https://coach-hamm-training.kurt-hamms-account.workers.dev";
const PUSH_SECRET = process.env.COACH_PUSH_SECRET ?? "";
const DI_TOKEN_BASE = path.join(os.homedir(), ".garminconnect");
const STRAVA_RECORDS_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".strava-records.json");
const STRAVA_STREAMS_CACHE = path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".strava-streams-cache.json");

// m/s threshold separating run (~2.2+) from walk (~1.7) segments
const RUN_WALK_THRESHOLD_MS = 2.0; // ~13:20/mi
const MIN_INTERVAL_SECS = 10; // ignore micro-segments under 10s

// Progression ladder: [runSecs, walkSecs]. Each step requires 2 compliant workouts before advancing.
// Step 12 (600/0) represents the continuous-running threshold.
const PROGRESSION_LADDER: [number, number][] = [
  [60,  300], // Step  1: 1:00 run / 5:00 walk
  [75,  270], // Step  2: 1:15 run / 4:30 walk  ← default start
  [90,  270], // Step  3: 1:30 run / 4:30 walk
  [120, 240], // Step  4: 2:00 run / 4:00 walk
  [150, 210], // Step  5: 2:30 run / 3:30 walk
  [180, 180], // Step  6: 3:00 run / 3:00 walk
  [210, 150], // Step  7: 3:30 run / 2:30 walk
  [240, 120], // Step  8: 4:00 run / 2:00 walk
  [300,  90], // Step  9: 5:00 run / 1:30 walk
  [360,  60], // Step 10: 6:00 run / 1:00 walk
  [420,  30], // Step 11: 7:00 run / 0:30 walk
  [600,   0], // Step 12: 10:00 continuous — 5K race-ready threshold
];
const PROGRESSION_WORKOUTS_NEEDED = 2; // must complete this many compliant workouts before advancing

interface ProgressionState {
  step: number;          // 0-based index into PROGRESSION_LADDER
  runSecs: number;
  walkSecs: number;
  workoutsAtStep: number;
  lastReason: string;
}

const HR_DROP_TARGET = 15; // bpm drop during walk = the sole progression gate

function measureHRRecovery(
  recentStreams: RunStreamAnalysis[]
): { avgHRDrop: number | null; minHRDrop: number | null; dropCount: number } {
  const workouts = recentStreams.slice(-PROGRESSION_WORKOUTS_NEEDED);
  const hrDrops: number[] = [];

  for (const w of workouts) {
    for (let i = 0; i < w.intervals.length; i++) {
      const seg = w.intervals[i];
      if (seg.type === "walk" && seg.endHR !== null) {
        const prevRun = w.intervals.slice(0, i).reverse().find(s => s.type === "run");
        if (prevRun?.endHR) hrDrops.push(prevRun.endHR - seg.endHR);
      }
    }
  }

  if (hrDrops.length === 0) return { avgHRDrop: null, minHRDrop: null, dropCount: 0 };
  return {
    avgHRDrop: Math.round(hrDrops.reduce((a, b) => a + b, 0) / hrDrops.length),
    minHRDrop: Math.min(...hrDrops),
    dropCount: hrDrops.length,
  };
}

function determineNextStep(
  existing: any,
  recentStreams: RunStreamAnalysis[],
  _zone2High: number
): ProgressionState {
  const current: ProgressionState = existing.runWalkInterval ?? {
    step: 1, runSecs: 75, walkSecs: 270, workoutsAtStep: 0, lastReason: "Initial",
  };
  const stepIdx = Math.min(Math.max(current.step ?? 1, 0), PROGRESSION_LADDER.length - 1);
  const newWorkoutsAtStep = (current.workoutsAtStep ?? 0) + 1;
  const recovery = measureHRRecovery(recentStreams);

  // Gate: walk HR drops ≥15 bpm on average, across last 2 workouts
  const recoveryGoodEnough = recovery.avgHRDrop !== null && recovery.avgHRDrop >= HR_DROP_TARGET;
  const canAdvance =
    newWorkoutsAtStep >= PROGRESSION_WORKOUTS_NEEDED &&
    recoveryGoodEnough &&
    stepIdx < PROGRESSION_LADDER.length - 1;

  let nextStep = stepIdx;
  let reason: string;

  if (canAdvance) {
    nextStep = stepIdx + 1;
    const [nr, nw] = PROGRESSION_LADDER[nextStep];
    reason = `Advanced to step ${nextStep + 1} (${nr}s run / ${nw}s walk): avg walk recovery ${recovery.avgHRDrop} bpm ≥ ${HR_DROP_TARGET} bpm target across ${newWorkoutsAtStep} workouts`;
  } else {
    const dropStr = recovery.avgHRDrop !== null
      ? `avg walk recovery ${recovery.avgHRDrop}/${HR_DROP_TARGET} bpm (${recovery.dropCount} intervals measured)`
      : "no HR recovery data yet";
    const countStr = `${newWorkoutsAtStep}/${PROGRESSION_WORKOUTS_NEEDED} workouts at this step`;
    reason = `Holding step ${stepIdx + 1}: ${countStr}, ${dropStr}`;
  }

  const [runSecs, walkSecs] = PROGRESSION_LADDER[nextStep];
  return {
    step: nextStep,
    runSecs,
    walkSecs,
    workoutsAtStep: nextStep === stepIdx ? newWorkoutsAtStep : 1,
    lastReason: reason,
  };
}

interface StreamInterval {
  type: "run" | "walk";
  durationSec: number;
  avgPaceMmi: string; // min:sec/mi
  avgHR: number | null;
  peakHR: number | null;
  endHR: number | null; // last HR value — used to measure recovery
}

interface RunStreamAnalysis {
  stravaId: number;
  date: string;
  intervals: StreamInterval[];
}

function mpsToMinMi(mps: number): string {
  if (mps <= 0) return "??:??";
  const secsPerMile = 1609.34 / mps;
  return `${Math.floor(secsPerMile / 60)}:${String(Math.round(secsPerMile % 60)).padStart(2, "0")}`;
}

function analyzeStreams(
  timeData: number[],
  hrData: number[] | null,
  velData: number[]
): StreamInterval[] {
  const intervals: StreamInterval[] = [];
  let segStart = 0;
  let segType: "run" | "walk" = velData[0] >= RUN_WALK_THRESHOLD_MS ? "run" : "walk";

  const flush = (end: number) => {
    const dur = timeData[end] - timeData[segStart];
    if (dur < MIN_INTERVAL_SECS) return;
    const vSlice = velData.slice(segStart, end + 1);
    const hrSlice = hrData ? hrData.slice(segStart, end + 1).filter(h => h > 0) : [];
    const avgVel = vSlice.reduce((a, b) => a + b, 0) / vSlice.length;
    intervals.push({
      type: segType,
      durationSec: dur,
      avgPaceMmi: mpsToMinMi(avgVel),
      avgHR: hrSlice.length > 0 ? Math.round(hrSlice.reduce((a, b) => a + b, 0) / hrSlice.length) : null,
      peakHR: hrSlice.length > 0 ? Math.max(...hrSlice) : null,
      endHR: hrSlice.length > 0 ? hrSlice[hrSlice.length - 1] : null,
    });
  };

  for (let i = 1; i < timeData.length; i++) {
    const curType: "run" | "walk" = velData[i] >= RUN_WALK_THRESHOLD_MS ? "run" : "walk";
    if (curType !== segType) {
      flush(i - 1);
      segStart = i;
      segType = curType;
    }
  }
  flush(timeData.length - 1);
  return intervals;
}

async function fetchStreamAnalysisForDate(date: string): Promise<RunStreamAnalysis | null> {
  // Find Strava activity matching this date
  const after = Math.floor(new Date(date + "T00:00:00").getTime() / 1000);
  const before = Math.floor(new Date(date + "T23:59:59").getTime() / 1000);
  let acts: stravaClient.StravaActivity[];
  try {
    acts = await stravaClient.getActivities(1, 10, after, before);
  } catch (e: any) {
    console.warn(`  Strava activity list failed for ${date}: ${e.message}`);
    return null;
  }
  const run = acts.find(a => a.sport_type === "Run" || a.type === "Run");
  if (!run) return null;

  let streams: stravaClient.StravaStream[];
  try {
    streams = await stravaClient.getActivityStreams(run.id, ["time", "heartrate", "velocity_smooth"]);
  } catch (e: any) {
    console.warn(`  Strava streams failed for activity ${run.id}: ${e.message}`);
    return null;
  }

  const timeStream = streams.find(s => s.type === "time");
  const hrStream = streams.find(s => s.type === "heartrate");
  const velStream = streams.find(s => s.type === "velocity_smooth");
  if (!timeStream || !velStream) return null;

  const intervals = analyzeStreams(timeStream.data, hrStream?.data ?? null, velStream.data);
  return { stravaId: run.id, date, intervals };
}

function findDiTokenFile(): string | null {
  if (!fs.existsSync(DI_TOKEN_BASE)) return null;
  for (const entry of fs.readdirSync(DI_TOKEN_BASE)) {
    const p = path.join(DI_TOKEN_BASE, entry, "garmin_tokens.json");
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function refreshDiToken(tokens: any): Promise<any> {
  const basicAuth = Buffer.from(`${tokens.di_client_id}:`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: tokens.di_client_id,
    refresh_token: tokens.di_refresh_token,
  });
  const resp = await fetch("https://diauth.garmin.com/di-oauth2-service/oauth/token", {
    method: "POST",
    headers: { Authorization: `Basic ${basicAuth}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
  });
  if (!resp.ok) throw new Error(`DI token refresh failed: ${resp.status}`);
  const data = await resp.json() as any;
  return { ...tokens, di_token: data.access_token, di_refresh_token: data.refresh_token ?? tokens.di_refresh_token };
}

async function getGarminClient() {
  const tokenFile = findDiTokenFile();
  if (!tokenFile) throw new Error("No DI token file found in ~/.garminconnect");
  let tokens = JSON.parse(fs.readFileSync(tokenFile, "utf-8"));

  // Check if token is expired and refresh if needed
  const parts = tokens.di_token.split(".");
  let expiresAt = 0;
  try {
    const p = JSON.parse(Buffer.from(parts[1], "base64").toString());
    if (p.exp) expiresAt = p.exp;
  } catch { /* no exp claim */ }

  if (expiresAt > 0 && expiresAt < Math.floor(Date.now() / 1000) + 60) {
    console.log("DI token expired — refreshing...");
    tokens = await refreshDiToken(tokens);
    fs.writeFileSync(tokenFile, JSON.stringify(tokens, null, 2));
    console.log("Token refreshed and saved.");
  }

  const gc = new GarminConnect({ username: "garmin", password: "di-auth" });
  const exp = Math.floor(Date.now() / 1000) + 3600;
  gc.client.oauth2Token = { access_token: tokens.di_token, expires_at: exp, token_type: "Bearer" };
  gc.client.oauth1Token = gc.client.oauth1Token ?? {};
  return gc;
}

function daysAgo(n: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

function toDateStr(d: Date): string {
  return d.toISOString().split("T")[0];
}

async function fetchWeightHistory(gc: any) {
  const weights: { date: string; value: number }[] = [];
  const bodyFats: { date: string; value: number }[] = [];
  // Fetch daily weight for each of last 90 days
  for (let i = 90; i >= 0; i--) {
    const d = daysAgo(i);
    try {
      const data = await gc.getDailyWeightData(d).catch(() => null);
      if (!data) continue;
      // Handle dateWeightList (Index scale entries)
      const list: any[] = data.dateWeightList ?? [];
      for (const e of list) {
        if (!e.calendarDate) continue;
        if (e.weight != null) {
          const lbs = (e.weight / 1000) * 2.20462;
          weights.push({ date: e.calendarDate, value: parseFloat(lbs.toFixed(1)) });
        }
        if (e.bodyFat != null) {
          bodyFats.push({ date: e.calendarDate, value: parseFloat(e.bodyFat.toFixed(1)) });
        }
      }
      // Fallback: totalAverage
      if (list.length === 0 && data.totalAverage?.weight) {
        const lbs = (data.totalAverage.weight / 1000) * 2.20462;
        weights.push({ date: toDateStr(d), value: parseFloat(lbs.toFixed(1)) });
        if (data.totalAverage.bodyFat != null) {
          bodyFats.push({ date: toDateStr(d), value: parseFloat(data.totalAverage.bodyFat.toFixed(1)) });
        }
      }
    } catch { /* skip days with no data */ }
  }
  // Deduplicate by date, keep last entry
  const dedup = (arr: { date: string; value: number }[]) => {
    const m = new Map<string, number>();
    for (const e of arr) m.set(e.date, e.value);
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([date, value]) => ({ date, value }));
  };
  return { weights: dedup(weights), bodyFats: dedup(bodyFats) };
}


async function fetchUserStats(gc: any) {
  const restingHRHistory: { date: string; value: number }[] = [];
  const vo2maxHistory: { date: string; value: number }[] = [];
  let fitnessAge: number | null = null;
  let trainingStatus = "Building Baseline";
  let trainingLoad: number | null = null;

  // Resting HR — fetch weekly samples over last 60 days
  for (let i = 60; i >= 0; i -= 3) {
    const d = daysAgo(i);
    try {
      const hr = await gc.getHeartRate(d).catch(() => null);
      // Filter out sensor artifacts — below 45 bpm is not physiologically plausible for a non-elite athlete
      if (hr?.restingHeartRate && hr.restingHeartRate >= 45) {
        restingHRHistory.push({ date: toDateStr(d), value: hr.restingHeartRate });
      }
    } catch { /* skip */ }
  }

  // Training status — latestTrainingStatusData is keyed by device ID
  try {
    const ts = await gc.getTrainingStatus(new Date()).catch(() => null);
    const deviceEntries = ts?.latestTrainingStatusData ? Object.values(ts.latestTrainingStatusData) : [];
    const latest = deviceEntries[0] as any;
    if (latest) {
      // fitnessTrend matches what Garmin Connect app displays as "Training Status"
      const fitnessTrendMap: Record<number, string> = {
        1: "Declining", 2: "Maintaining", 3: "Productive", 4: "Peaking",
        5: "Recovery", 6: "Overreaching", 7: "Unproductive",
      };
      if (latest.fitnessTrend != null) trainingStatus = fitnessTrendMap[latest.fitnessTrend] ?? "Building Baseline";
      else if (latest.trainingStatus != null) trainingStatus = fitnessTrendMap[latest.trainingStatus] ?? "Building Baseline";
      if (latest.weeklyTrainingLoad != null) trainingLoad = latest.weeklyTrainingLoad;
    }
  } catch (e) {
    console.warn("Training status error:", e);
  }

  // Personal info for VO2max only.
  try {
    const info = await gc.getPersonalInfo().catch(() => null);
    const vo2 = info?.biometricProfile?.vo2Max ?? null;
    if (vo2) vo2maxHistory.push({ date: toDateStr(new Date()), value: vo2 });
  } catch (e) {
    console.warn("Personal info error:", e);
  }

  // Deduplicate RHR by date
  const rhrMap = new Map<string, number>();
  for (const e of restingHRHistory) rhrMap.set(e.date, e.value);
  const rhrDedup = Array.from(rhrMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, value]) => ({ date, value }));

  return { restingHRHistory: rhrDedup, vo2maxHistory, fitnessAge, trainingStatus, trainingLoad };
}

async function fetchActivities(gc: GarminConnect) {
  const activities: any[] = [];
  try {
    const raw = await gc.getActivities(0, 20);
    for (const a of raw) {
      const base: any = {
        activityId: a.activityId,
        workoutId: a.workoutId ?? null,
        date: a.startTimeLocal?.split(" ")[0] ?? toDateStr(new Date()),
        type: a.activityType?.typeKey ?? "unknown",
        name: a.activityName ?? "Activity",
        duration: Math.round(a.duration ?? 0),
        distanceMi: parseFloat(((a.distance ?? 0) * 0.000621371).toFixed(2)),
        avgHR: a.averageHR ?? 0,
        maxHR: a.maxHR ?? 0,
        calories: a.calories ?? 0,
        cadence: a.averageRunningCadenceInStepsPerMinute ?? null,
        trainingEffect: null,
        anaerobicTE: null,
        aerobicMessage: null,
        anaerobicMessage: null,
        elevationGainFt: a.elevationGain ? Math.round(a.elevationGain * 3.28084) : 0,
        steps: null,
        splits: [],
      };

      // Fetch details for runs to get splits + training effect
      if (base.type.includes("running") && base.distanceMi > 0.5) {
        try {
          const detail = await gc.getActivity({ activityId: a.activityId }).catch(() => null) as any;
          if (detail?.summaryDTO) {
            const s = detail.summaryDTO;
            base.trainingEffect = s.trainingEffect ?? null;
            base.anaerobicTE = s.anaerobicTrainingEffect ?? null;
            base.aerobicMessage = s.aerobicTrainingEffectMessage ?? null;
            base.anaerobicMessage = s.anaerobicTrainingEffectMessage ?? null;
            base.steps = s.steps ?? null;
            base.strideLengthIn = s.strideLength ? parseFloat((s.strideLength / 2.54).toFixed(1)) : null;
          }
          for (const split of detail?.splitSummaries ?? []) {
            const paceMin = split.averageSpeed > 0 ? (1 / split.averageSpeed) * 1609.34 / 60 : 0;
            base.splits.push({
              type: split.splitType,
              distMi: parseFloat((split.distance * 0.000621371).toFixed(2)),
              pace: paceMin > 0 ? `${Math.floor(paceMin)}:${String(Math.round((paceMin % 1) * 60)).padStart(2, "0")}` : null,
              avgHR: split.averageHR ?? null,
              maxHR: split.maxHR ?? null,
              cadence: split.averageRunCadence ? Math.round(split.averageRunCadence) : null,
              strideLengthIn: split.strideLength ? parseFloat((split.strideLength / 2.54).toFixed(1)) : null,
              elevFt: split.elevationGain ? Math.round(split.elevationGain * 3.28084) : 0,
              calories: split.calories ?? null,
            });
          }
        } catch { /* skip detail, keep base */ }
      }
      activities.push(base);
    }
  } catch (e) {
    console.warn("Activities error:", e);
  }
  return activities.reverse();
}

async function generateWeeklyReport(payload: any, existing: any): Promise<any> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return existing.weeklyReport ?? null;

  const programStart = "2026-05-04";
  const allRuns = (payload.activities ?? []).filter((a: any) =>
    a.type?.includes("running") && a.distanceMi > 0.5 && a.date >= programStart
  );
  const latestRunDate = allRuns.length > 0 ? allRuns[allRuns.length - 1].date : null;
  const lastAnalyzedRunDate = existing.weeklyReport?.lastRunDate ?? "2000-01-01";
  const coachWorkoutId = existing.coachWorkoutId ?? null;

  // Primary: check if a new activity has the coach workout ID attached
  // Fallback: any new run since last analysis date
  // Also re-analyze if the scheduled next workout date is today or in the past (stale plan)
  const completedCoachRun = coachWorkoutId
    ? allRuns.find((a: any) => a.workoutId === coachWorkoutId && a.date > lastAnalyzedRunDate)
    : null;
  const todayStr = new Date().toISOString().split("T")[0];
  const existingRecovery = existing.weeklyReport?.recoveryDays ?? 1;
  const planLastRun = existing.weeklyReport?.lastRunDate;
  const planNextRun = existing.weeklyReport?.nextWorkoutDate;
  const planGapDays = (planLastRun && planNextRun)
    ? (new Date(planNextRun).getTime() - new Date(planLastRun).getTime()) / 86400000
    : 999;
  // Stale if the scheduled date is past, OR the gap is shorter than required rest + 1 run day
  const planIsStale = !!(planNextRun && (planNextRun <= todayStr || planGapDays < existingRecovery + 1));
  const hasNewRun = completedCoachRun || planIsStale || (latestRunDate && latestRunDate > lastAnalyzedRunDate);

  if (!hasNewRun) {
    console.log("No new coached run detected — skipping analysis");
    return existing.weeklyReport ?? null;
  }

  const trigger = completedCoachRun
    ? `Coach workout ${coachWorkoutId} completed on ${completedCoachRun.date}`
    : `New run on ${latestRunDate}`;
  console.log(`${trigger} — regenerating analysis...`);
  const client = new Anthropic({ apiKey });

  const thisWeekRuns = allRuns.slice(-7);
  const last7Runs = thisWeekRuns;

  function parsePaceSecs(pace: string | null): number | null {
    if (!pace) return null;
    const m = pace.match(/^(\d+):(\d+)/);
    return m ? parseInt(m[1]) * 60 + parseInt(m[2]) : null;
  }

  function walkSplits(r: any) {
    return (r.splits ?? []).filter((s: any) =>
      s.type === "INTERVAL_REST" || s.type === "INTERVAL_RECOVERY" || s.type === "INTERVAL_COOLDOWN"
    );
  }
  function runSplits(r: any) {
    return (r.splits ?? []).filter((s: any) => s.type === "INTERVAL_ACTIVE");
  }

  const streamsMap: Record<string, RunStreamAnalysis> = payload.stravaStreams ?? {};

  const total = last7Runs.length;
  const runSummary = last7Runs.map((r: any, idx: number) => {
    const label = idx === total - 1 ? "Most recent workout" : idx === 0 ? `Workout 1 (oldest)` : `Workout ${idx + 1}`;
    const stream = streamsMap[r.date];

    if (stream && stream.intervals.length > 0) {
      const runIntervals = stream.intervals.filter(i => i.type === "run");
      const walkIntervals = stream.intervals.filter(i => i.type === "walk");

      const intervalDetail = stream.intervals.map((seg, segIdx) => {
        const durMin = Math.floor(seg.durationSec / 60);
        const durSec = seg.durationSec % 60;
        const durStr = durMin > 0 ? `${durMin}m${durSec}s` : `${durSec}s`;
        if (seg.type === "run") {
          return `    RUN ${durStr} | avg HR ${seg.avgHR ?? "?"} peak ${seg.peakHR ?? "?"}`;
        } else {
          const prevRun = stream.intervals.slice(0, segIdx).reverse().find(i => i.type === "run");
          const hrDrop = prevRun?.endHR && seg.endHR ? prevRun.endHR - seg.endHR : null;
          return `    WALK ${durStr} | avg HR ${seg.avgHR ?? "?"} end HR ${seg.endHR ?? "?"} (${hrDrop !== null ? `recovered ${hrDrop} bpm` : "recovery unknown"})`;
        }
      }).join("\n");

      const totalRunSec = runIntervals.reduce((s, i) => s + i.durationSec, 0);
      const totalWalkSec = walkIntervals.reduce((s, i) => s + i.durationSec, 0);
      const avgRunHR = runIntervals.length > 0
        ? Math.round(runIntervals.map(i => i.avgHR ?? 0).reduce((a, b) => a + b, 0) / runIntervals.length) : null;
      const avgRunIntSec = runIntervals.length > 0 ? Math.round(totalRunSec / runIntervals.length) : 0;
      const avgWalkIntSec = walkIntervals.length > 0 ? Math.round(totalWalkSec / walkIntervals.length) : 0;
      return `- ${label}: ${r.distanceMi}mi | ${runIntervals.length} run intervals avg ${avgRunIntSec}s / ${walkIntervals.length} walk intervals avg ${avgWalkIntSec}s | avg run HR ${avgRunHR ?? "?"} | effort ${r.trainingEffect?.toFixed(1) ?? "n/a"}/5 [SOURCE: Strava streams]\n${intervalDetail}`;
    }

    // Fallback: Garmin aggregate splits
    const active = runSplits(r);
    const recovery = walkSplits(r);
    const runHR = active.length > 0
      ? Math.round(active.reduce((s: number, x: any) => s + (x.avgHR ?? 0), 0) / active.length) : r.avgHR;
    const walkHR = recovery.length > 0
      ? Math.round(recovery.reduce((s: number, x: any) => s + (x.avgHR ?? 0), 0) / recovery.length) : null;
    const hrDrop = (runHR && walkHR) ? runHR - walkHR : null;
    return `- ${label}: ${r.distanceMi}mi | avg run HR ${runHR} | walk avg HR ${walkHR ?? "n/a"} | HR drop during walk: ${hrDrop !== null ? hrDrop + " bpm" : "unknown"} | effort ${r.trainingEffect?.toFixed(1) ?? "n/a"}/5 [SOURCE: Garmin aggregates only]`;
  }).join("\n");

  const currentWeight = payload.weight?.slice(-1)[0]?.value ?? null;
  const startWeight = payload.startWeight ?? 237;
  const goalWeight = payload.goalWeight ?? 192;

  const cleanRHR = (payload.restingHR ?? []).filter((r: any) => r.value >= 45);

  // Derive Zone 2 HR ceiling and target pace from observed max HR
  const observedMaxHR = Math.max(...last7Runs.map((r: any) => r.maxHR ?? 0).filter((x: number) => x > 0));
  const maxHR = observedMaxHR > 150 ? observedMaxHR : 175; // fallback if no data
  const zone2Low = Math.round(maxHR * 0.60);
  const zone2High = Math.round(maxHR * 0.70);
  const runTriggerBpm = Math.round(maxHR * 0.78);
  const walkTriggerBpm = zone2Low;

  // Estimate Zone 2 pace: prefer stream intervals, fall back to Garmin splits
  const zone2PaceData = last7Runs.flatMap((r: any) => {
    const stream = streamsMap[r.date];
    if (stream) {
      return stream.intervals
        .filter(i => i.type === "run" && i.avgHR !== null)
        .map(i => ({ date: r.date, runHR: i.avgHR!, runPace: i.avgPaceMmi }));
    }
    const active = runSplits(r);
    const runHR = active.length > 0 ? Math.round(active.reduce((s: number, x: any) => s + (x.avgHR ?? 0), 0) / active.length) : null;
    const runPace = active[0]?.pace ?? null;
    return runHR && runPace ? [{ date: r.date, runHR, runPace }] : [];
  });

  const rhrTrend = cleanRHR.slice(-5).map((r: any) => `${r.date}: ${r.value}`).join(", ") || "no data";

  // Current progression state for the coaching prompt
  const currentRWI = existing.runWalkInterval ?? { step: 1, runSecs: 75, walkSecs: 270, workoutsAtStep: 0 };
  const curRunSecs = currentRWI.runSecs ?? 75;
  const curWalkSecs = currentRWI.walkSecs ?? 270;
  const curStepNum = (currentRWI.step ?? 1) + 1;
  const curStepTotal = PROGRESSION_LADDER.length;
  const fmtStep = (s: number) => s >= 60 ? `${Math.floor(s/60)}m${s%60 > 0 ? s%60+"s" : ""}` : `${s}s`;

  const prompt = `You are an evidence-based running coach analyzing Kurt's training. Kurt just restarted running after a long break. Goal: build to a continuous 5K using HR-guided run/walk intervals.

HOW THE WORKOUT WORKS:
Kurt's Garmin watch automatically manages the intervals based on heart rate. Run until HR rises above ${runTriggerBpm} bpm, then walk until HR drops below ${walkTriggerBpm} bpm, repeat 10 times. No manual watching required — the watch beeps the transitions.

THE ONLY PROGRESS METRIC:
As fitness improves, run intervals get longer (takes longer to hit ${runTriggerBpm}) and walk intervals get shorter (recovers faster to ${walkTriggerBpm}). Track average run interval duration and average walk interval duration across workouts. That trend IS the fitness progress.

COACHING PHILOSOPHY — FOLLOW THIS EXACTLY:
- DO NOT tell Kurt to slow down, adjust pace, or run at a lower HR. Pace is irrelevant — the watch controls effort via HR.
- DO NOT mention HR zones, Zone 2, or give HR targets. The thresholds are already baked into the watch workout.
- NEVER use any date, day name, or calendar reference. The run data uses labels like "Workout 1", "Workout 4", "Most recent workout" — use those labels only.
- DO NOT mention rest days or scheduling — the system handles that.
- Fitness progress = longer run intervals + shorter walk intervals. Report those numbers.

RUN DATA (most recent first):
${runSummary}

Write a plain-English coaching update in 3 paragraphs:
1. Last workout: what were the actual run interval durations and walk interval durations? How does that compare to previous workouts — are run intervals getting longer, walk intervals shorter?
2. Trend across all recent workouts: is the data showing improvement? Be specific with the numbers.
3. One sentence for the next run — motivational, data-grounded, no instructions needed since the watch handles everything.

Under 200 words for the paragraphs. No bullet points. No markdown. Plain text only.`;

  const msg = await client.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 450,
    messages: [{ role: "user", content: prompt }],
  });

  const text = (msg.content[0] as any).text as string;

  const recoveryDays = 1; // always 1 rest day for HR-triggered walk/run workouts

  const clean = text
    .replace(/\*\*[^*]+\*\*\n?/g, "")
    .replace(/\*([^*]+)\*/g, "$1")
    .trim();
  const paragraphs = clean.split(/\n\n+/).map(p => p.trim()).filter(p => p.length > 20);

  // Compute next workout date: last run date + rest days + 1 = next run day
  // e.g. ran May 13, 1 rest day (May 14) → next run May 15 = 13 + 1 + 1
  const nextWorkoutDate = new Date(latestRunDate + "T12:00:00");
  nextWorkoutDate.setDate(nextWorkoutDate.getDate() + recoveryDays + 1);

  return {
    date: new Date().toISOString().split("T")[0],
    lastRunDate: latestRunDate,
    decision: "Progress",
    summary: paragraphs.slice(0, 2).join(" "),
    nextRun: paragraphs[2] ?? paragraphs[1] ?? "",
    recoveryDays,
    nextWorkoutDate: toDateStr(nextWorkoutDate),
  };
}

const COACH_WORKOUT_NAME = "Coach Next Run";

function buildWorkoutJson(params: {
  runTriggerBpm: number;
  walkTriggerBpm: number;
  iterations: number;
  description: string;
}): any {
  const { runTriggerBpm, walkTriggerBpm, iterations, description } = params;

  return {
    workoutName: COACH_WORKOUT_NAME,
    description,
    sportType: { sportTypeId: 1, sportTypeKey: "running" },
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
        // Cooldown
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
    estimatedDurationInSecs: 0,
    estimatedDistanceInMeters: 0,
  };
}

async function syncCoachWorkout(gc: any, params: {
  runTriggerBpm: number;
  walkTriggerBpm: number;
  iterations: number;
  description: string;
  scheduleDate: Date;
}): Promise<number | null> {
  // Delete any existing Coach workout
  try {
    const existing = await gc.getWorkouts(0, 20);
    for (const w of existing) {
      if (w.workoutName === COACH_WORKOUT_NAME) {
        await gc.deleteWorkout({ workoutId: w.workoutId });
        console.log(`  Deleted old workout: ${w.workoutId}`);
      }
    }
  } catch (e: any) {
    console.warn("  Could not clean old workouts:", e.message);
  }

  // Create new workout and schedule on the AI-recommended date
  const workoutJson = buildWorkoutJson(params);
  try {
    const created = await gc.addWorkout(workoutJson);
    const dateStr = toDateStr(params.scheduleDate);
    await gc.scheduleWorkout({ workoutId: created.workoutId }, params.scheduleDate);
    console.log(`  Created workout ${created.workoutId} — scheduled for ${dateStr}`);
    return created.workoutId;
  } catch (e: any) {
    console.warn("  Workout creation failed:", e.message);
    return null;
  }
}

async function main() {
  // Load existing KV data first — cheap check before hitting Garmin APIs
  let existing: any = {};
  try {
    const r = await fetch(`${WORKER_URL}/api/data`);
    if (r.ok) existing = await r.json();
  } catch (e) {
    console.warn("Could not fetch existing data:", e);
  }

  const lastUpdated = existing.lastUpdated ? new Date(existing.lastUpdated).getTime() : 0;
  const refreshRequested = existing.refreshRequested ? new Date(existing.refreshRequested).getTime() : 0;
  const minutesSinceUpdate = (Date.now() - lastUpdated) / 60000;
  const refreshPending = refreshRequested > lastUpdated;

  if (!refreshPending && minutesSinceUpdate < 25) {
    console.log(`Skipping — last update was ${minutesSinceUpdate.toFixed(1)} min ago and no refresh requested`);
    return;
  }

  if (refreshPending) {
    console.log("Refresh requested via dashboard button — running full sync…");
  } else {
    console.log(`${minutesSinceUpdate.toFixed(1)} min since last update — running scheduled sync…`);
  }

  const gc = await getGarminClient();

  const [{ weights, bodyFats }, userStats, activities] = await Promise.all([
    fetchWeightHistory(gc),
    fetchUserStats(gc),
    fetchActivities(gc),
  ]);

  // Update health records (all-time personal bests)
  const prevHR = existing.healthRecords ?? {};
  const today = toDateStr(new Date());

  function bestRecord(prev: any, current: number | null, date: string, lowerIsBetter: boolean) {
    if (current === null) return prev ?? null;
    if (!prev) return { value: current, date };
    const isBetter = lowerIsBetter ? current < prev.value : current > prev.value;
    return isBetter ? { value: current, date } : prev;
  }

  const currentRHR = userStats.restingHRHistory.length > 0
    ? userStats.restingHRHistory[userStats.restingHRHistory.length - 1].value : null;
  const currentVO2 = userStats.vo2maxHistory.length > 0
    ? userStats.vo2maxHistory[userStats.vo2maxHistory.length - 1].value : null;
  const currentBF = bodyFats.length > 0 ? bodyFats[bodyFats.length - 1].value : null;

  const healthRecords = {
    lowestRHR: bestRecord(prevHR.lowestRHR, currentRHR, today, true),
    bestVO2max: bestRecord(prevHR.bestVO2max, currentVO2 ? Math.round(currentVO2) : null, today, false),
    lowestBodyFat: bestRecord(prevHR.lowestBodyFat, currentBF ? parseFloat(currentBF.toFixed(1)) : null, today, true),
  };

  // Load Strava records if available
  let stravaRecords: any = existing.stravaRecords ?? null;
  try {
    if (fs.existsSync(STRAVA_RECORDS_FILE)) {
      stravaRecords = JSON.parse(fs.readFileSync(STRAVA_RECORDS_FILE, "utf-8"));
    }
  } catch { /* keep existing */ }

  // Fetch Strava streams for recent runs (cached by date)
  const programStart = "2026-05-04";
  const recentRunDates = activities
    .filter(a => a.type?.includes("running") && a.distanceMi > 0.5 && a.date >= programStart)
    .map(a => a.date)
    .filter((d, i, arr) => arr.indexOf(d) === i); // unique dates

  let streamsCache: Record<string, RunStreamAnalysis | null> = {};
  try {
    if (fs.existsSync(STRAVA_STREAMS_CACHE)) {
      streamsCache = JSON.parse(fs.readFileSync(STRAVA_STREAMS_CACHE, "utf-8"));
    }
  } catch { /* start fresh */ }

  let streamsCacheUpdated = false;
  for (const date of recentRunDates) {
    if (date in streamsCache) continue; // already have it (null = tried and failed)
    console.log(`  Fetching Strava streams for ${date}…`);
    streamsCache[date] = await fetchStreamAnalysisForDate(date);
    streamsCacheUpdated = true;
    await new Promise(r => setTimeout(r, 500)); // brief pause between requests
  }
  if (streamsCacheUpdated) {
    fs.writeFileSync(STRAVA_STREAMS_CACHE, JSON.stringify(streamsCache, null, 2));
  }

  const stravaStreams: Record<string, RunStreamAnalysis> = Object.fromEntries(
    Object.entries(streamsCache).filter(([, v]) => v !== null) as [string, RunStreamAnalysis][]
  );

  // Force report regeneration when refresh was explicitly requested
  if (refreshPending && existing.weeklyReport) {
    existing.weeklyReport.lastRunDate = null;
    console.log("Refresh requested — forcing coaching report regeneration");
  }

  // Generate coaching report — returns null if no new run
  const weeklyReport = await generateWeeklyReport(
    { activities, stravaStreams, weight: weights, restingHR: userStats.restingHRHistory, vo2max: userStats.vo2maxHistory, trainingStatus: userStats.trainingStatus, startWeight: 237, goalWeight: 192 },
    existing
  );

  // If a new run was detected OR the scheduled date changed, sync the coached workout to Garmin
  const reportIsNew = weeklyReport && (
    weeklyReport.lastRunDate !== existing.weeklyReport?.lastRunDate ||
    weeklyReport.nextWorkoutDate !== existing.weeklyReport?.nextWorkoutDate
  );
  let newWorkoutId: number | null = existing.coachWorkoutId ?? null;

  let progressionState: ProgressionState | null = null;

  if (reportIsNew) {
    console.log("New coaching report — syncing workout to Garmin Connect…");
    const allRuns = activities.filter((a: any) => a.type?.includes("running") && a.distanceMi > 0.5 && a.date >= "2026-05-04");
    const peakHR = Math.max(...allRuns.map((r: any) => r.maxHR ?? 0).filter((x: number) => x > 0), 175);
    const zone2High = Math.round(peakHR * 0.70);
    const runTriggerBpm = Math.round(peakHR * 0.78);
    const walkTriggerBpm = Math.round(peakHR * 0.60);

    const recentStreamsList = Object.entries(stravaStreams)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, v]) => v);

    progressionState = determineNextStep(existing, recentStreamsList, zone2High);
    console.log(`  Progression: ${progressionState.lastReason}`);

    const iterations = 10;

    const scheduleDate = new Date(weeklyReport.nextWorkoutDate + "T12:00:00");
    const recoveryDays = weeklyReport.recoveryDays ?? 1;
    const description = `AI-coached HR-guided workout. Run until HR > ${runTriggerBpm} bpm, walk until HR < ${walkTriggerBpm} bpm × ${iterations} reps. Rest ${recoveryDays}d → ${weeklyReport.nextWorkoutDate}.`;

    newWorkoutId = await syncCoachWorkout(gc, { runTriggerBpm, walkTriggerBpm, iterations, description, scheduleDate });
  }

  const payload = {
    lastUpdated: new Date().toISOString(),
    weight: weights,
    bodyFat: bodyFats,
    restingHR: userStats.restingHRHistory,
    vo2max: userStats.vo2maxHistory,
    trainingStatus: userStats.trainingStatus,
    trainingLoad: userStats.trainingLoad,
    activities,
    stravaStreams,
    healthRecords,
    stravaRecords,
    weeklyReport,
    runWalkInterval: progressionState ?? existing.runWalkInterval ?? { step: 1, runSecs: 75, walkSecs: 270, workoutsAtStep: 0, lastReason: "Initial" },
    progressionLadder: PROGRESSION_LADDER,
    goalWeight: 192,
    startWeight: 237,
    startDate: "2026-05-04",
    lastPushed: new Date().toISOString().split("T")[0],
    refreshRequested: null,
    _anthropicKey: existing._anthropicKey ?? "",
    coachWorkoutId: (reportIsNew && newWorkoutId) ? newWorkoutId : (existing.coachWorkoutId ?? null),
  };

  console.log(`Pushing: ${weights.length} weight entries, ${activities.length} activities`);

  const resp = await fetch(`${WORKER_URL}/api/data`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${PUSH_SECRET}` },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    console.error("Push failed:", resp.status, await resp.text());
    process.exit(1);
  }
  console.log("Dashboard updated:", WORKER_URL);
}

main().catch((e) => { console.error(e); process.exit(1); });
