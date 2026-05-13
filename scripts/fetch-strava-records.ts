#!/usr/bin/env npx tsx
/**
 * Fetches all-time best efforts from Strava by paging through run history.
 * Saves progress to .strava-records-cache.json so it can resume if interrupted.
 * Rate-limited to stay under Strava's 100 req/15min limit.
 */
import * as client from "../src/strava/client.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.resolve(__dirname, "..", ".strava-records-cache.json");
const RECORDS_FILE = path.resolve(__dirname, "..", ".strava-records.json");

// Standard distances Strava tracks (in meters)
const BEST_EFFORT_DISTANCES: Record<string, number> = {
  "400m": 400,
  "1/2 mile": 805,
  "1K": 1000,
  "1 mile": 1609,
  "2 mile": 3219,
  "5K": 5000,
  "10K": 10000,
  "15K": 15000,
  "10 mile": 16093,
  "20K": 20000,
  "Half-Marathon": 21097,
  "Marathon": 42195,
};

function fmtTime(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function fmtPace(secs: number, distM: number): string {
  const secsPerMile = secs / (distM / 1609.34);
  const m = Math.floor(secsPerMile / 60);
  const s = Math.round(secsPerMile % 60);
  return `${m}:${String(s).padStart(2, "0")}/mi`;
}

interface CacheEntry {
  id: number;
  date: string;
  distMi: number;
  fetched: boolean;
}

interface BestEffort {
  time: number; // elapsed_time in seconds
  date: string;
  activityId: number;
  distMi: number; // total run distance
}

interface Cache {
  activities: CacheEntry[];
  bestEfforts: Record<string, BestEffort>;
  lastUpdated: string;
}

function writeRecordsFile(cache: Cache, partial: boolean) {
  const records: any[] = [];
  for (const [name, dist] of Object.entries(BEST_EFFORT_DISTANCES)) {
    const best = cache.bestEfforts[name];
    if (!best) continue;
    records.push({ name, distM: dist, time: best.time, timeStr: fmtTime(best.time), pace: fmtPace(best.time, dist), date: best.date });
  }
  const fetched = cache.activities.filter(a => a.fetched).length;
  fs.writeFileSync(RECORDS_FILE, JSON.stringify({
    records,
    lastUpdated: new Date().toISOString(),
    partial,
    fetchedRuns: fetched,
    totalRuns: cache.activities.length,
  }, null, 2));
}

async function main() {
  // Load or init cache
  let cache: Cache = { activities: [], bestEfforts: {}, lastUpdated: "" };
  if (fs.existsSync(CACHE_FILE)) {
    cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
    console.log(`Resuming from cache: ${cache.activities.filter(a => a.fetched).length}/${cache.activities.length} fetched`);
  }

  // Step 1: Page through all activities to build the list (fast, no detail fetch)
  if (cache.activities.length === 0) {
    console.log("Fetching activity list...");
    let page = 1;
    while (true) {
      const acts = await client.getActivities(page, 200);
      if (!acts.length) break;
      for (const a of acts) {
        if ((a.sport_type === "Run" || a.type === "Run") && a.distance >= 1609) {
          cache.activities.push({
            id: a.id,
            date: a.start_date_local.split("T")[0],
            distMi: parseFloat((a.distance * 0.000621371).toFixed(2)),
            fetched: false,
          });
        }
      }
      console.log(`  Page ${page}: ${acts.length} activities`);
      if (acts.length < 200) break;
      page++;
    }
    console.log(`Found ${cache.activities.length} qualifying runs\n`);
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  }

  // Step 2: Fetch details for unfetched activities (rate-limited)
  const unfetched = cache.activities.filter(a => !a.fetched);
  console.log(`Fetching details for ${unfetched.length} runs...`);

  let count = 0;
  for (const entry of unfetched) {
    try {
      const detail = await (client.getActivityDetails(entry.id) as any);
      for (const effort of detail.best_efforts ?? []) {
        const name = effort.name as string;
        if (!BEST_EFFORT_DISTANCES[name]) continue;
        const existing = cache.bestEfforts[name];
        if (!existing || effort.elapsed_time < existing.time) {
          cache.bestEfforts[name] = {
            time: effort.elapsed_time,
            date: entry.date,
            activityId: entry.id,
            distMi: entry.distMi,
          };
        }
      }
      entry.fetched = true;
      count++;

      // Save progress and write partial records file every 20 activities
      if (count % 20 === 0) {
        fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
        writeRecordsFile(cache, true);
        console.log(`  ${count}/${unfetched.length} done...`);
      }

      // Rate limiting: 1 req/10s = 90/15min, safely under Strava's 100/15min cap
      await new Promise(r => setTimeout(r, 10000));
    } catch (e: any) {
      if (e.message?.includes("429")) {
        console.log("Rate limited — waiting 60s...");
        await new Promise(r => setTimeout(r, 60000));
      } else {
        console.warn(`  Skipping ${entry.id}: ${e.message}`);
        entry.fetched = true; // mark done to avoid retrying broken activities
      }
    }
  }

  // Save final cache
  cache.lastUpdated = new Date().toISOString();
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));

  // Step 3: Print results
  console.log("\n=== ALL-TIME BEST EFFORTS ===");
  for (const [name, dist] of Object.entries(BEST_EFFORT_DISTANCES)) {
    const best = cache.bestEfforts[name];
    if (!best) continue;
    console.log(`${name.padEnd(15)} ${fmtTime(best.time).padEnd(10)} ${fmtPace(best.time, dist).padEnd(12)} on ${best.date}`);
  }

  // Step 4: Save final records file
  writeRecordsFile(cache, false);
  console.log(`\nRecords saved to ${RECORDS_FILE}`);
}

main().catch(e => { console.error(e); process.exit(1); });
