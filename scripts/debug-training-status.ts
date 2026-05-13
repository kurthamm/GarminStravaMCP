#!/usr/bin/env npx tsx
import "dotenv/config";
import GarminConnectModule from "@gooin/garmin-connect";
const GarminConnect = (GarminConnectModule as any).GarminConnect ?? GarminConnectModule;
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DI_TOKEN_BASE = path.join(os.homedir(), ".garminconnect");
function findDiTokenFile() {
  if (!fs.existsSync(DI_TOKEN_BASE)) return null;
  for (const entry of fs.readdirSync(DI_TOKEN_BASE)) {
    const p = path.join(DI_TOKEN_BASE, entry, "garmin_tokens.json");
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function main() {
  const tokenFile = findDiTokenFile()!;
  const tokens = JSON.parse(fs.readFileSync(tokenFile, "utf-8"));
  const gc = new GarminConnect({ username: "garmin", password: "di-auth" });
  const exp = Math.floor(Date.now() / 1000) + 3600;
  gc.client.oauth2Token = { access_token: tokens.di_token, expires_at: exp, token_type: "Bearer" };
  gc.client.oauth1Token = gc.client.oauth1Token ?? {};

  const ts = await gc.getTrainingStatus(new Date()).catch((e: any) => { console.error("Error:", e.message); return null; });
  console.log("Full training status response:");
  console.log(JSON.stringify(ts, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
