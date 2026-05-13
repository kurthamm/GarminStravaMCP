interface Env {
  KV: KVNamespace;
  ANTHROPIC_API_KEY: string;
  PUSH_SECRET: string;
}

interface RunWalkInterval {
  runMin: number;
  walkMin: number;
  since: string;
  history: { runMin: number; walkMin: number; date: string }[];
}

interface HealthRecord {
  value: number;
  date: string;
}

interface TrainingData {
  lastUpdated: string;
  weight: { date: string; value: number }[];
  bodyFat: { date: string; value: number }[];
  restingHR: { date: string; value: number }[];
  vo2max: { date: string; value: number }[];
  fitnessAge: number | null;
  trainingStatus: string;
  trainingLoad: number | null;
  activities: Activity[];
  weeklyReport: WeeklyReport | null;
  phase: number;
  phaseWeek: number;
  goalWeight: number;
  startWeight: number;
  startDate: string;
  runWalkInterval: RunWalkInterval | null;
  healthRecords?: {
    lowestRHR?: HealthRecord;
    bestVO2max?: HealthRecord;
    lowestBodyFat?: HealthRecord;
    lowestFitnessAge?: HealthRecord;
  };
}

interface Activity {
  date: string;
  type: string;
  name: string;
  duration: number;
  distance: number;
  avgHR: number;
  calories: number;
}

interface WeeklyReport {
  date: string;
  decision: string;
  summary: string;
  nextWeek: string;
}

function htmlDashboard(data: TrainingData, pushSecret: string = ""): string {
  const weights = data.weight ?? [];
  const bodyFats = data.bodyFat ?? [];
  const restingHRs = data.restingHR ?? [];
  const vo2maxes = data.vo2max ?? [];
  const activities = data.activities ?? [];

  const currentWeight = weights.length > 0 ? weights[weights.length - 1].value : null;
  const currentBF = bodyFats.length > 0 ? bodyFats[bodyFats.length - 1].value : null;
  const currentRHR = restingHRs.length > 0 ? restingHRs[restingHRs.length - 1].value : null;
  const currentVO2 = vo2maxes.length > 0 ? vo2maxes[vo2maxes.length - 1].value : null;

  const goalWeight = data.goalWeight ?? 192;
  const startDate = data.startDate ?? null;
  const programWeights = startDate ? weights.filter(w => w.date >= startDate) : weights;
  const startWeight = programWeights.length > 0 ? programWeights[0].value : (data.startWeight ?? 237);
  const totalToLose = startWeight - goalWeight;
  const lostSoFar = currentWeight ? startWeight - currentWeight : 0;
  const pctLost = totalToLose > 0 ? Math.min(100, (lostSoFar / totalToLose) * 100) : 0;

  const phaseNames = ["", "Zone 2 Base", "Zone 2 + Strides", "Zone 2 + Intervals"];
  const phaseDesc = [
    "",
    "30min easy runs, HR under 140",
    "30min runs + 4×20sec strides on 2 days",
    "30min runs + 3×0.6mi repeats one day/week",
  ];
  const phase = data.phase ?? 1;
  const phaseWeek = data.phaseWeek ?? 1;

  // Align weight and body fat to shared date axis so points plot correctly
  const allDates = [...new Set([...weights.map(w => w.date), ...bodyFats.map(b => b.date)])].sort();
  const bfByDate = new Map(bodyFats.map(b => [b.date, b.value]));
  const wByDate = new Map(weights.map(w => [w.date, w.value]));
  const weightLabels = JSON.stringify(allDates);
  const weightValues = JSON.stringify(allDates.map(d => wByDate.get(d) ?? null));
  const bfValues = JSON.stringify(allDates.map(d => bfByDate.get(d) ?? null));
  const rhrLabels = JSON.stringify(restingHRs.map((r) => r.date));
  const rhrValues = JSON.stringify(restingHRs.map((r) => r.value));
  const vo2Labels = JSON.stringify(vo2maxes.map((v) => v.date));
  const vo2Values = JSON.stringify(vo2maxes.map((v) => v.value));

  // Last run analysis
  const recentRuns = activities.filter((a: any) => a.type?.includes("running") && a.distanceMi > 0.5).slice(-10);
  const lastRun = recentRuns[recentRuns.length - 1] ?? null;
  const prevRun = recentRuns[recentRuns.length - 2] ?? null;

  // 5K focus — milestones based on all-time best tracked performance
  const fiveKMilestones = [
    { label: "Sub-50:00", secs: 50*60 },
    { label: "Sub-48:00", secs: 48*60 },
    { label: "Sub-45:00", secs: 45*60 },
    { label: "Sub-42:00", secs: 42*60 },
    { label: "Sub-40:00", secs: 40*60 },
    { label: "Sub-37:00", secs: 37*60 },
    { label: "Sub-35:00", secs: 35*60 },
    { label: "Sub-32:43", secs: 32*60+43 },
    { label: "Sub-30:00", secs: 30*60 },
    { label: "Sub-28:00", secs: 28*60 },
    { label: "Sub-26:00", secs: 26*60 },
  ];
  const allTimeBest5k = (data as any).stravaRecords?.records?.find((r: any) => r.name === "5K");
  function parseTimeStr(t: string): number | null {
    const m = t?.match(/^(\d+):(\d{2})$/);
    return m ? parseInt(m[1]) * 60 + parseInt(m[2]) : null;
  }

  // Estimate current 5K pace from recent workouts that cover >= 5K distance.
  // Uses total elapsed pace (run + walk) — this is the honest "how long would 5K take me today."
  const fiveKRuns = recentRuns.filter((r: any) => r.distanceMi >= 3.1 && r.duration > 0).slice(-3);
  const fiveKPaces = fiveKRuns.map((r: any) => r.duration / r.distanceMi);
  const avgPaceSecPerMi = fiveKPaces.length > 0 ? fiveKPaces.reduce((s: number, p: number) => s + p, 0) / fiveKPaces.length : null;
  const est5kSecs = avgPaceSecPerMi ? Math.round(avgPaceSecPerMi * 3.10686) : null;
  const est5kMin = est5kSecs ? Math.floor(est5kSecs / 60) : null;
  const est5kSecRem = est5kSecs ? est5kSecs % 60 : null;
  const est5kStr = est5kSecs ? `${est5kMin}:${String(est5kSecRem).padStart(2,"0")}` : null;

  const bestSecs = allTimeBest5k?.timeStr ? parseTimeStr(allTimeBest5k.timeStr) : null;
  // Milestones: passed if either all-time best or current workout pace achieves them
  const refSecs = est5kSecs ?? bestSecs;
  const passedMilestones = refSecs ? fiveKMilestones.filter(m => refSecs <= m.secs) : [];
  const nextMilestone = refSecs ? fiveKMilestones.find(m => refSecs > m.secs) : fiveKMilestones[0];
  const currentMilestone = passedMilestones[passedMilestones.length - 1] ?? null;

  function fiveKMilestoneHint(next: typeof fiveKMilestones[0] | undefined): string {
    if (!next) return "You've hit every milestone — time to set a new goal!";
    const t = next.secs;
    if (t >= 48*60) return "Keep your current walk/run intervals consistent — you're close.";
    if (t >= 45*60) return "Gradually increase your run segments — try 2 min run / 3 min walk.";
    if (t >= 42*60) return "Start running more than walking — try 3 min run / 2 min walk.";
    if (t >= 40*60) return "Work toward running 4 min / walking 1 min per interval.";
    if (t >= 37*60) return "Try running the last mile of each workout without walking.";
    if (t >= 35*60) return "Attempt a continuous 5K — you're ready to try it.";
    if (t >= 32*60+43) return "You're close to your all-time best — push the pace on your run segments.";
    return "Sub-30 territory — add one interval of faster running each week.";
  }

  const fiveKCard = `<div class="card analysis-card" style="border:1px solid var(--accent)">
    <h2 style="color:var(--accent)">5K Progress</h2>
    <div style="display:flex;gap:2rem;flex-wrap:wrap;align-items:flex-start;margin-bottom:1rem">
      ${est5kSecs ? `<div>
        <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.2rem">Current 5K pace</div>
        <div style="font-size:2.8rem;font-weight:800;line-height:1;color:var(--text)">${est5kStr}</div>
        <div style="font-size:0.72rem;color:var(--muted);margin-top:0.2rem">avg workout pace × 5K, last ${fiveKRuns.length} run${fiveKRuns.length !== 1 ? "s" : ""}</div>
      </div>` : ""}
      <div>
        <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.2rem">All-time best 5K</div>
        <div style="font-size:2.8rem;font-weight:800;line-height:1;color:var(--green)">${allTimeBest5k?.timeStr ?? "—"}</div>
        ${allTimeBest5k ? `<div style="font-size:0.72rem;color:var(--muted);margin-top:0.2rem">${allTimeBest5k.date}</div>` : `<div style="font-size:0.72rem;color:var(--muted);margin-top:0.2rem">from Strava records</div>`}
      </div>
      ${currentMilestone ? `<div>
        <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.2rem">Last milestone hit</div>
        <div style="font-size:1.4rem;font-weight:800;color:var(--green)">✓ ${currentMilestone.label}</div>
      </div>` : ""}
      ${nextMilestone ? `<div>
        <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.2rem">Next target</div>
        <div style="font-size:1.4rem;font-weight:800;color:var(--yellow)">${nextMilestone.label}</div>
        <div style="font-size:0.72rem;color:var(--muted);margin-top:0.2rem">${fiveKMilestoneHint(nextMilestone)}</div>
      </div>` : ""}
    </div>
    <div style="display:flex;gap:0.35rem;align-items:center;flex-wrap:wrap">
      ${fiveKMilestones.map(m => {
        const passed = refSecs ? refSecs <= m.secs : false;
        const isNext = m === nextMilestone;
        const bg = passed ? "var(--green)" : isNext ? "var(--accent)" : "var(--border)";
        const color = passed || isNext ? "#fff" : "var(--muted)";
        return `<div style="background:${bg};color:${color};border-radius:6px;padding:0.25em 0.5em;font-size:0.72rem;font-weight:${isNext ? "700" : "500"}">${m.label.replace("Sub-","")}</div>`;
      }).join("")}
    </div>
  </div>`;

  // Training progression panel
  const rwi = (data as any).runWalkInterval ?? { step: 1, runSecs: 75, walkSecs: 270, workoutsAtStep: 0 };
  const ladder: [number,number][] = (data as any).progressionLadder ?? [
    [60,300],[75,270],[90,270],[120,240],[150,210],[180,180],
    [210,150],[240,120],[300,90],[360,60],[420,30],[600,0],
  ];
  const totalSteps = ladder.length;
  const currentStepIdx = Math.min(Math.max(rwi.step ?? 1, 0), totalSteps - 1);
  const workoutsAtStep = rwi.workoutsAtStep ?? 0;
  const workoutsNeeded = 2;
  const pctProgress = Math.round(((currentStepIdx) / (totalSteps - 1)) * 100);

  function fmtSecs(s: number): string {
    return s >= 60 ? `${Math.floor(s/60)}:${String(s%60).padStart(2,"0")}` : `0:${String(s).padStart(2,"0")}`;
  }

  const [curRun, curWalk] = ladder[currentStepIdx];
  const ladderHtml = ladder.map(([r, w], i) => {
    const isDone = i < currentStepIdx;
    const isCur = i === currentStepIdx;
    const label = w === 0 ? `${fmtSecs(r)} continuous` : `${fmtSecs(r)}/${fmtSecs(w)}`;
    const bg = isDone ? "var(--green)" : isCur ? "var(--accent)" : "var(--border)";
    const col = (isDone || isCur) ? "#fff" : "var(--muted)";
    const fw = isCur ? "700" : "500";
    return `<div style="background:${bg};color:${col};border-radius:6px;padding:0.25em 0.5em;font-size:0.7rem;font-weight:${fw};white-space:nowrap">${label}</div>`;
  }).join("");

  const advanceStatus = currentStepIdx >= totalSteps - 1
    ? `<span style="color:var(--green);font-weight:700">Continuous running achieved!</span>`
    : workoutsAtStep >= workoutsNeeded
      ? `<span style="color:var(--yellow)">Zone 2 check pending — ready to advance if HR compliant</span>`
      : `<span style="color:var(--muted)">${workoutsAtStep}/${workoutsNeeded} workouts logged at this step (${workoutsNeeded - workoutsAtStep} more to unlock next step)</span>`;

  const progressionCard = `<div class="card analysis-card" style="border:1px solid var(--accent)">
    <h2 style="color:var(--accent)">Training Progression</h2>
    <div style="display:flex;gap:2rem;flex-wrap:wrap;align-items:flex-start;margin-bottom:1rem">
      <div>
        <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.2rem">Current step</div>
        <div style="font-size:2rem;font-weight:800;line-height:1;color:var(--text)">${fmtSecs(curRun)} run${curWalk > 0 ? ` / ${fmtSecs(curWalk)} walk` : " (continuous)"}</div>
        <div style="font-size:0.72rem;color:var(--muted);margin-top:0.2rem">Step ${currentStepIdx + 1} of ${totalSteps}</div>
      </div>
      <div>
        <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.2rem">Progress to 5K race-ready</div>
        <div style="background:var(--border);border-radius:4px;height:10px;width:180px;overflow:hidden;margin:4px 0">
          <div style="background:var(--accent);width:${pctProgress}%;height:100%;border-radius:4px"></div>
        </div>
        <div style="font-size:0.72rem;color:var(--muted)">${pctProgress}% of progression complete</div>
      </div>
      <div>
        <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.2rem">Advance when</div>
        <div style="font-size:0.82rem;color:var(--text);max-width:280px">HR drops ≥15 bpm during walk breaks, averaged across ${workoutsNeeded} workouts</div>
      </div>
    </div>
    <div style="font-size:0.78rem;margin-bottom:0.75rem">${advanceStatus}</div>
    ${rwi.lastReason ? `<div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.75rem">${rwi.lastReason}</div>` : ""}
    <div style="display:flex;gap:0.35rem;align-items:center;flex-wrap:wrap">${ladderHtml}</div>
  </div>`;

  function teLabel(te: number | null): string {
    if (te === null) return "—";
    if (te >= 5.0) return `<span style="color:var(--red)">${te.toFixed(1)} Overreaching</span>`;
    if (te >= 4.0) return `<span style="color:var(--yellow)">${te.toFixed(1)} Highly Improving</span>`;
    if (te >= 3.0) return `<span style="color:var(--green)">${te.toFixed(1)} Improving</span>`;
    if (te >= 2.0) return `<span style="color:var(--muted)">${te.toFixed(1)} Maintaining</span>`;
    return `<span style="color:var(--muted)">${te.toFixed(1)} Minor</span>`;
  }

  function splitRow(split: any): string {
    if (!split) return "";
    const hrColor = split.avgHR <= 135 ? "var(--green)" : split.avgHR <= 145 ? "var(--yellow)" : "var(--red)";
    return `<tr>
      <td>${split.type === "INTERVAL_ACTIVE" ? "Run" : "Walk"}</td>
      <td>${split.distMi} mi</td>
      <td>${split.pace ?? "—"}/mi</td>
      <td style="color:${hrColor};font-weight:600">${split.avgHR ?? "—"} / ${split.maxHR ?? "—"}</td>
      <td>${split.cadence ?? "—"} spm</td>
      <td>${split.strideLengthIn ?? "—"} in</td>
      <td>+${split.elevFt} ft</td>
      <td>${split.calories ?? "—"}</td>
    </tr>`;
  }

  function recoveryInsight(run: any): string {
    const active = run?.splits?.find((s: any) => s.type === "INTERVAL_ACTIVE");
    const recovery = run?.splits?.find((s: any) => ["INTERVAL_REST","INTERVAL_RECOVERY","INTERVAL_COOLDOWN"].includes(s.type));
    if (!active || !recovery) return "";
    const gap = recovery.avgHR - active.avgHR;
    if (gap >= 5) return `<div style="background:rgba(239,68,68,0.12);color:var(--red);border-radius:8px;padding:0.5rem 0.75rem;font-size:0.82rem;margin-top:0.5rem">⚠️ Walk HR (${recovery.avgHR}) barely dropped from run HR (${active.avgHR}) — you're not recovering between intervals. Consider longer walk breaks or slower run pace.</div>`;
    if (gap >= 0) return `<div style="background:rgba(245,158,11,0.12);color:var(--yellow);border-radius:8px;padding:0.5rem 0.75rem;font-size:0.82rem;margin-top:0.5rem">Walk HR (${recovery.avgHR}) close to run HR (${active.avgHR}) — partial recovery only.</div>`;
    return `<div style="background:rgba(16,185,129,0.12);color:var(--green);border-radius:8px;padding:0.5rem 0.75rem;font-size:0.82rem;margin-top:0.5rem">Good recovery — walk HR (${recovery.avgHR}) dropped ${Math.abs(gap)} bpm below run HR (${active.avgHR}).</div>`;
  }

  const lastRunCard = lastRun ? `<div class="card analysis-card">
    <h2>Last Run — ${lastRun.date}</h2>
    <div style="display:flex;gap:1.5rem;flex-wrap:wrap;margin-bottom:0.75rem">
      <div><div style="font-size:1.4rem;font-weight:800">${lastRun.distanceMi} mi</div><div class="metric-label">Distance</div></div>
      <div><div style="font-size:1.4rem;font-weight:800">${Math.round(lastRun.duration/60)} min</div><div class="metric-label">Duration</div></div>
      <div><div style="font-size:1.4rem;font-weight:800">${lastRun.avgHR} / ${lastRun.maxHR}</div><div class="metric-label">Avg / Max HR</div></div>
      <div><div style="font-size:1.4rem;font-weight:800">${lastRun.elevationGainFt} ft</div><div class="metric-label">Elevation</div></div>
      <div><div style="font-size:1.4rem;font-weight:800">${lastRun.calories} kcal</div><div class="metric-label">Calories</div></div>
    </div>
    <div style="margin-bottom:0.25rem">
      <span>Heart &amp; Lung Effort: ${teLabel(lastRun.trainingEffect)}</span>
      &nbsp;·&nbsp;
      <span>Muscle Effort: ${teLabel(lastRun.anaerobicTE)}</span>
    </div>
    <div style="font-size:0.75rem;color:var(--muted);margin-bottom:0.5rem">Effort scored 1–5: 1=too easy · 2=light · 3–4=building fitness ✓ · 5=overdoing it</div>
    ${lastRun.splits?.length ? `<table style="margin-top:0.5rem">
      <thead><tr><th>Segment</th><th>Dist</th><th>Pace</th><th>Avg/Max HR</th><th>Steps/min</th><th>Step Length</th><th>Climb</th><th>Cal</th></tr></thead>
      <tbody>${lastRun.splits.map(splitRow).join("")}</tbody>
    </table>` : ""}
    ${recoveryInsight(lastRun)}
  </div>` : "";

  const runTrendRows = recentRuns.slice(-6).reverse().map((r: any) => {
    const active = r.splits?.find((s: any) => s.type === "INTERVAL_ACTIVE");
    const recovery = r.splits?.find((s: any) => ["INTERVAL_REST","INTERVAL_RECOVERY","INTERVAL_COOLDOWN"].includes(s.type));
    const gap = (active && recovery) ? recovery.avgHR - active.avgHR : null;
    const gapColor = gap === null ? "var(--muted)" : gap >= 5 ? "var(--red)" : gap >= 0 ? "var(--yellow)" : "var(--green)";
    const te = r.trainingEffect;
    const teColor = te === null ? "var(--muted)" : te >= 5 ? "var(--red)" : te >= 3 ? "var(--green)" : "var(--muted)";
    return `<tr>
      <td>${r.date}</td>
      <td>${r.distanceMi} mi</td>
      <td>${active?.pace ?? "—"}/mi</td>
      <td>${active?.avgHR ?? r.avgHR}</td>
      <td>${recovery?.avgHR ?? "—"}</td>
      <td style="color:${gapColor};font-weight:600">${gap !== null ? (gap > 0 ? "+" : "") + gap : "—"}</td>
      <td style="color:${teColor};font-weight:600">${te?.toFixed(1) ?? "—"}</td>
    </tr>`;
  }).join("");

  const runTrendCard = recentRuns.length > 1 ? `<div class="card analysis-card">
    <h2>Run Trends</h2>
    <table>
      <thead><tr><th>Date</th><th>Dist</th><th>Run Pace</th><th>Run HR</th><th>Walk HR</th><th>Walk Recovery</th><th>Cardio Score</th></tr></thead>
      <tbody>${runTrendRows}</tbody>
    </table>
    <div class="stat-sub" style="margin-top:0.5rem">
      <strong>Walk Recovery</strong> = how much your heart rate dropped during walk breaks. Negative number = heart rate came down (good). Positive = heart rate stayed up (need more rest or slower running pace).<br>
      <strong>Cardio Score</strong> = how hard your heart and lungs worked (1–5). Around 3–4 is the sweet spot for building fitness.
    </div>
  </div>` : "";

  // Health personal bests card
  const hr = data.healthRecords ?? {};
  function peakRow(label: string, record: HealthRecord | undefined, current: number | null, unit: string, lowerIsBetter: boolean): string {
    if (!record) return "";
    const pct = current && record.value ? lowerIsBetter
      ? Math.min(100, Math.round((record.value / current) * 100))
      : Math.min(100, Math.round((current / record.value) * 100))
      : null;
    const isAtPeak = current !== null && (lowerIsBetter ? current <= record.value : current >= record.value);
    const barColor = isAtPeak ? "var(--green)" : pct && pct >= 90 ? "var(--yellow)" : "var(--accent)";
    return `<div style="margin-bottom:0.75rem">
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:0.2rem">
        <span style="font-size:0.8rem;color:var(--muted)">${label}</span>
        <span style="font-size:0.72rem;color:var(--muted)">${record.date.slice(0,7)}</span>
      </div>
      <div style="display:flex;align-items:baseline;gap:0.5rem">
        <span style="font-size:1.4rem;font-weight:800;color:var(--accent)">${record.value}${unit}</span>
        ${current !== null ? `<span style="font-size:0.8rem;color:var(--muted)">now: <strong style="color:var(--text)">${current}${unit}</strong></span>` : ""}
        ${isAtPeak ? `<span style="font-size:0.75rem;color:var(--green);font-weight:600">✓ at peak</span>` : pct !== null ? `<span style="font-size:0.75rem;color:var(--muted)">${pct}% of peak</span>` : ""}
      </div>
      ${pct !== null ? `<div style="background:var(--border);border-radius:999px;height:4px;margin-top:0.3rem"><div style="width:${pct}%;height:100%;background:${barColor};border-radius:999px"></div></div>` : ""}
    </div>`;
  }
  const healthRecordsCard = (hr.lowestRHR || hr.bestVO2max || hr.lowestBodyFat || hr.lowestFitnessAge) ? `<div class="card">
    <h2>Your Peak Health</h2>
    <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.75rem">All-time personal bests — how close are you to your peak?</div>
    ${peakRow("Lowest resting heart rate", hr.lowestRHR, currentRHR, " bpm", true)}
    ${peakRow("Best aerobic fitness (VO₂max)", hr.bestVO2max, currentVO2 ? Math.round(currentVO2) : null, "", false)}
    ${peakRow("Lowest body fat", hr.lowestBodyFat, currentBF ? parseFloat(currentBF.toFixed(1)) : null, "%", true)}
  </div>` : "";

  // Strava all-time records card
  const stravaRecords = (data as any).stravaRecords;
  const recordsCard = stravaRecords?.records?.length ? (() => {
    const shortOrder = ["400m","1/2 mile","1K","1 mile","2 mile","5K"];
    const longOrder  = ["10K","15K","10 mile","20K","Half-Marathon","Marathon"];
    const makeCol = (names: string[]) => names
      .map((name: string) => stravaRecords.records.find((r: any) => r.name === name))
      .filter(Boolean)
      .map((r: any) => `<tr>
        <td style="font-weight:600;white-space:nowrap">${r.name}</td>
        <td style="font-weight:800;color:var(--accent)">${r.timeStr}</td>
        <td style="color:var(--muted);font-size:0.78rem">${r.pace}</td>
        <td style="color:var(--muted);font-size:0.72rem">${r.date}</td>
      </tr>`).join("");
    const progressNote = stravaRecords.partial
      ? `<div style="font-size:0.72rem;color:var(--yellow);margin-bottom:0.5rem">⏳ Still scanning — ${stravaRecords.fetchedRuns} of ${stravaRecords.totalRuns} runs checked</div>`
      : `<div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.5rem">All ${stravaRecords.totalRuns ?? ""} runs scanned</div>`;
    return `<div class="card" style="grid-column:span 2">
      <h2>All-Time Personal Records <span style="font-size:0.7rem;font-weight:400;color:var(--muted);text-transform:none;letter-spacing:0">via Strava</span></h2>
      ${progressNote}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:1rem">
        <table><thead><tr><th>Short</th><th>Time</th><th>Pace</th><th>Date</th></tr></thead><tbody>${makeCol(shortOrder)}</tbody></table>
        <table><thead><tr><th>Long</th><th>Time</th><th>Pace</th><th>Date</th></tr></thead><tbody>${makeCol(longOrder)}</tbody></table>
      </div>
    </div>`;
  })() : "";

  const reportRunDate = (data.weeklyReport as any)?.lastRunDate ?? data.weeklyReport?.date ?? "";
  const lastPushed = (data as any).lastPushed ?? "";
  const weeklyCard = data.weeklyReport
    ? `<div class="card weekly">
        <h2>Run Coaching <span class="badge">based on ${reportRunDate}</span>${lastPushed ? ` <span class="badge" style="background:#444">refreshed ${lastPushed}</span>` : ""}</h2>
        <div class="decision ${data.weeklyReport.decision.toLowerCase()}">${data.weeklyReport.decision}</div>
        <p class="summary">${data.weeklyReport.summary}</p>
        ${(data.weeklyReport as any).recoveryDays ? `<div style="display:inline-block;margin-bottom:0.6rem;padding:0.3em 0.8em;border-radius:8px;font-size:0.82rem;font-weight:600;background:rgba(245,158,11,0.12);color:var(--yellow)">Rest ${(data.weeklyReport as any).recoveryDays} day${(data.weeklyReport as any).recoveryDays > 1 ? "s" : ""} → next run ${(data.weeklyReport as any).nextWorkoutDate ?? ""}</div>` : ""}
        <p class="next"><strong>Next run:</strong> ${((data.weeklyReport as any).nextRun ?? (data.weeklyReport as any).nextWeek ?? "").replace(/^next run:?\s*/i, "")}</p>
      </div>`
    : "";

  const programStart = data.startDate ?? "2026-05-04";

  const paceMiStr = (a: Activity) => {
    const mi = a.distance * 0.000621371;
    if (mi < 0.1) return "—";
    const minMi = (a.duration / 60) / mi;
    return `${Math.floor(minMi)}:${String(Math.round((minMi % 1) * 60)).padStart(2, "0")}`;
  };


  const lastUpdated = data.lastUpdated
    ? new Date(data.lastUpdated).toLocaleString("en-US", { timeZone: "America/New_York" })
    : "Never";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kurt's Training Dashboard</title>
<style>
  :root {
    --bg: #0f1117;
    --card: #1a1d2e;
    --border: #2a2d3e;
    --text: #e2e8f0;
    --muted: #718096;
    --accent: #6366f1;
    --green: #10b981;
    --red: #ef4444;
    --yellow: #f59e0b;
    --blue: #3b82f6;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, sans-serif; }
  header { padding: 1.5rem 2rem; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; }
  header h1 { font-size: 1.4rem; font-weight: 700; }
  header h1 span { color: var(--accent); }
  .updated { font-size: 0.75rem; color: var(--muted); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 1rem; padding: 1.5rem 2rem; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 1.25rem; }
  .card h2 { font-size: 0.85rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 0.75rem; }
  .stat { font-size: 2.5rem; font-weight: 800; line-height: 1; }
  .stat-sub { font-size: 0.8rem; color: var(--muted); margin-top: 0.25rem; }
  .stat-green { color: var(--green); }
  .stat-red { color: var(--red); }
  .stat-blue { color: var(--blue); }
  .stat-yellow { color: var(--yellow); }
  .progress-bar { background: var(--border); border-radius: 999px; height: 10px; margin-top: 0.75rem; overflow: hidden; }
  .progress-fill { height: 100%; background: linear-gradient(90deg, var(--accent), var(--green)); border-radius: 999px; transition: width 0.5s; }
  .progress-label { display: flex; justify-content: space-between; font-size: 0.75rem; color: var(--muted); margin-top: 0.4rem; }
  .phase-block { margin-top: 0.5rem; }
  .phase-steps { display: flex; gap: 0.5rem; margin-top: 0.75rem; }
  .phase-step { flex: 1; text-align: center; }
  .phase-dot { width: 32px; height: 32px; border-radius: 50%; margin: 0 auto 0.25rem; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 0.85rem; }
  .phase-dot.done { background: var(--green); color: #fff; }
  .phase-dot.active { background: var(--accent); color: #fff; box-shadow: 0 0 0 3px rgba(99,102,241,0.3); }
  .phase-dot.future { background: var(--border); color: var(--muted); }
  .phase-label { font-size: 0.65rem; color: var(--muted); }
  .phase-desc { font-size: 0.8rem; color: var(--text); margin-top: 0.75rem; padding: 0.6rem 0.75rem; background: rgba(99,102,241,0.1); border-radius: 8px; border-left: 3px solid var(--accent); }
  canvas { width: 100% !important; }
  .chart-card { grid-column: span 2; }
  @media (max-width: 700px) { .chart-card { grid-column: span 1; } }
  .badge { background: var(--accent); color: #fff; font-size: 0.7rem; padding: 0.2em 0.6em; border-radius: 999px; font-weight: 600; margin-left: 0.5rem; }
  .weekly { grid-column: 1 / -1; }
  .weekly h2 { font-size: 1rem; font-weight: 700; color: var(--text); text-transform: none; letter-spacing: 0; }
  .decision { display: inline-block; font-size: 1.1rem; font-weight: 800; padding: 0.3em 0.8em; border-radius: 8px; margin-bottom: 0.75rem; }
  .decision.progress { background: rgba(16,185,129,0.15); color: var(--green); }
  .decision.maintain { background: rgba(99,102,241,0.15); color: var(--accent); }
  .decision.back { background: rgba(239,68,68,0.15); color: var(--red); }
  .summary { color: var(--muted); margin-bottom: 0.5rem; line-height: 1.6; }
  .next { line-height: 1.6; }
  table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
  th { text-align: left; color: var(--muted); font-weight: 600; padding: 0.4rem 0.5rem; border-bottom: 1px solid var(--border); }
  td { padding: 0.5rem 0.5rem; border-bottom: 1px solid rgba(42,45,62,0.5); }
  tr:last-child td { border-bottom: none; }
  .table-card { grid-column: 1 / -1; }
  .analysis-card { grid-column: 1 / -1; }
  .ts-badge { display: inline-block; padding: 0.3em 0.8em; border-radius: 8px; font-size: 0.8rem; font-weight: 600; }
  .ts-productive { background: rgba(16,185,129,0.15); color: var(--green); }
  .ts-maintaining { background: rgba(99,102,241,0.15); color: var(--accent); }
  .ts-recovery { background: rgba(245,158,11,0.15); color: var(--yellow); }
  .ts-unproductive { background: rgba(239,68,68,0.15); color: var(--red); }
  .ts-unknown { background: var(--border); color: var(--muted); }
  .ts-overreaching { background: rgba(239,68,68,0.15); color: var(--red); }
  .metrics-row { display: flex; gap: 1.5rem; flex-wrap: wrap; margin-top: 0.25rem; }
  .metric { flex: 1; min-width: 80px; }
  .metric-val { font-size: 1.6rem; font-weight: 800; }
  .metric-label { font-size: 0.7rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
  .chat-messages { min-height: 120px; max-height: 380px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.6rem; margin-bottom: 0.75rem; padding: 0.25rem 0; }
  .chat-msg { max-width: 80%; padding: 0.6rem 0.9rem; border-radius: 12px; font-size: 0.88rem; line-height: 1.55; white-space: pre-wrap; }
  .chat-user { align-self: flex-end; background: var(--accent); color: #fff; border-bottom-right-radius: 3px; }
  .chat-coach { align-self: flex-start; background: var(--border); color: var(--text); border-bottom-left-radius: 3px; }
  .chat-thinking { color: var(--muted); font-style: italic; }
  .chat-input-row { display: flex; gap: 0.5rem; }
  .chat-input { flex: 1; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; color: var(--text); padding: 0.6rem 0.9rem; font-size: 0.9rem; outline: none; }
  .chat-input:focus { border-color: var(--accent); }
  .chat-send { background: var(--accent); color: #fff; border: none; border-radius: 8px; padding: 0.6rem 1.2rem; font-size: 0.9rem; font-weight: 600; cursor: pointer; white-space: nowrap; }
  .chat-send:disabled { opacity: 0.5; cursor: default; }
</style>
</head>
<body>
<header>
  <h1>Kurt's <span>Training Dashboard</span></h1>
  <div style="display:flex;align-items:center;gap:1rem">
    <span class="updated">Updated: ${lastUpdated}</span>
    <button id="refreshBtn" onclick="triggerRefresh()" style="background:var(--accent);color:#fff;border:none;border-radius:8px;padding:0.35em 1em;font-size:0.82rem;font-weight:600;cursor:pointer">↻ Refresh Data</button>
  </div>
</header>

<div class="grid">

  ${weeklyCard}
  ${progressionCard}
  ${fiveKCard}

  <!-- Weight Progress -->
  <div class="card">
    <h2>Weight Loss Progress</h2>
    <div class="stat ${lostSoFar > 0 ? "stat-green" : ""}">${currentWeight ? currentWeight.toFixed(1) : "—"} <span style="font-size:1rem;font-weight:400;color:var(--muted)">lbs</span></div>
    <div class="stat-sub">Goal: ${goalWeight} lbs · ${lostSoFar > 0 ? lostSoFar.toFixed(1) + " lbs lost" : "0 lbs lost"}</div>
    <div class="progress-bar"><div class="progress-fill" style="width:${pctLost.toFixed(1)}%"></div></div>
    <div class="progress-label"><span>${startWeight} lbs</span><span>${pctLost.toFixed(0)}% there</span><span>${goalWeight} lbs</span></div>
  </div>

  <!-- Key Metrics -->
  <div class="card">
    <h2>Key Metrics</h2>
    <div class="metrics-row">
      <div class="metric">
        <div class="metric-val ${currentBF ? "" : "stat-muted"}">${currentBF ? currentBF.toFixed(1) + "%" : "—"}</div>
        <div class="metric-label">Body Fat</div>
        <div style="font-size:0.7rem;color:var(--muted);margin-top:0.2rem">% of weight that is fat</div>
      </div>
      <div class="metric">
        <div class="metric-val stat-red">${currentRHR ?? "—"}</div>
        <div class="metric-label">Resting Heart Rate</div>
        <div style="font-size:0.7rem;color:var(--muted);margin-top:0.2rem">beats/min at rest — lower = fitter</div>
      </div>
      <div class="metric">
        <div class="metric-val stat-blue">${currentVO2 ? currentVO2.toFixed(0) : "—"}</div>
        <div class="metric-label">VO₂max</div>
        <div style="font-size:0.7rem;color:var(--muted);margin-top:0.2rem">aerobic fitness score — higher = better</div>
      </div>
    </div>
  </div>

  <!-- Training Status -->
  <div class="card">
    <h2>Training Status</h2>
    <div style="margin-bottom:0.35rem">
      <span class="ts-badge ts-${(data.trainingStatus ?? "unknown").toLowerCase().replace(/\s+/g, "")}">${data.trainingStatus ?? "Building baseline…"}</span>
    </div>
    <div style="font-size:0.72rem;color:var(--muted);margin-bottom:0.5rem">Productive = your training is paying off · Maintaining = holding fitness · Recovery = body needs rest · Overreaching = too much too fast</div>
    ${data.trainingLoad
      ? `<div class="stat-sub">Weekly training load: <strong>${data.trainingLoad}</strong></div><div style="font-size:0.72rem;color:var(--muted);margin-top:0.2rem">A number Garmin uses to track how much stress your body is absorbing from workouts — goes up as you do more, should gradually climb over weeks</div>`
      : '<div class="stat-sub" style="color:var(--muted)">Training load populates after ~2 weeks of recorded workouts</div>'}
  </div>



  ${healthRecordsCard}
  ${recordsCard}
  ${lastRunCard}
  ${runTrendCard}

  <!-- Coach Chat -->
  <div class="card chat-card" style="grid-column:1/-1">
    <h2 style="font-size:1rem;font-weight:700;color:var(--text);text-transform:none;letter-spacing:0;margin-bottom:1rem">Ask Your Coach</h2>
    <div id="chatMessages" class="chat-messages"></div>
    <div class="chat-input-row">
      <input id="chatInput" class="chat-input" type="text" placeholder="Ask anything about your training…" autocomplete="off" />
      <button id="chatSend" class="chat-send">Send</button>
    </div>
  </div>

</div>

<script>
async function triggerRefresh() {
  const btn = document.getElementById('refreshBtn');
  btn.textContent = '↻ Requesting…';
  btn.disabled = true;
  try {
    const secret = '${pushSecret}';
    const resp = await fetch('/api/refresh', { method: 'POST', headers: { Authorization: 'Bearer ' + secret } });
    if (resp.ok) {
      btn.textContent = '✓ Queued — reloading in 35s';
      setTimeout(() => location.reload(), 35000);
    } else {
      btn.textContent = '✗ Failed';
      btn.disabled = false;
    }
  } catch(e) {
    btn.textContent = '✗ Error';
    btn.disabled = false;
  }
}

// Chat
const chatMessages = document.getElementById('chatMessages');
const chatInput = document.getElementById('chatInput');
const chatSend = document.getElementById('chatSend');
const chatHistory = [];

function appendMessage(role, text) {
  const div = document.createElement('div');
  div.className = 'chat-msg chat-' + role;
  div.textContent = text;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return div;
}

async function sendChat() {
  const msg = chatInput.value.trim();
  if (!msg) return;
  chatInput.value = '';
  chatSend.disabled = true;
  appendMessage('user', msg);
  const thinking = appendMessage('coach', '…');
  thinking.classList.add('chat-thinking');
  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: msg, history: chatHistory })
    });
    const data = await resp.json();
    const reply = data.reply ?? data.error ?? 'No response';
    thinking.classList.remove('chat-thinking');
    thinking.textContent = reply;
    chatHistory.push({ role: 'user', content: msg });
    chatHistory.push({ role: 'assistant', content: reply });
  } catch(e) {
    thinking.remove();
    appendMessage('coach', 'Error reaching coach. Try again.');
  }
  chatSend.disabled = false;
  chatInput.focus();
}

chatSend.addEventListener('click', sendChat);
chatInput.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
</script>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/chat" && request.method === "POST") {
      const { message, history } = await request.json() as any;
      const raw = await env.KV.get("training-data");
      const data: any = raw ? JSON.parse(raw) : {};
      const apiKey: string = (data._anthropicKey ?? env.ANTHROPIC_API_KEY ?? "");
      if (!apiKey) return new Response(JSON.stringify({ error: "Coach unavailable" }), { headers: { "Content-Type": "application/json" } });

      // Build a compact context summary from training data
      const recentRuns = (data.activities ?? [])
        .filter((a: any) => a.type?.includes("running") && a.distanceMi > 0.5 && a.date >= (data.startDate ?? "2026-05-04"))
        .slice(-10)
        .map((r: any) => {
          const active = (r.splits ?? []).filter((s: any) => s.type === "INTERVAL_ACTIVE");
          const walk = (r.splits ?? []).filter((s: any) => ["INTERVAL_REST","INTERVAL_RECOVERY","INTERVAL_COOLDOWN"].includes(s.type));
          const runHR = active.length > 0 ? Math.round(active.reduce((s: number, x: any) => s + (x.avgHR ?? 0), 0) / active.length) : r.avgHR;
          const walkHR = walk.length > 0 ? Math.round(walk.reduce((s: number, x: any) => s + (x.avgHR ?? 0), 0) / walk.length) : null;
          const runPace = active[0]?.pace ?? null;
          const walkPace = walk[0]?.pace ?? null;
          return `${r.date}: ${r.distanceMi}mi | run ${runPace ?? "??"}/mi HR ${runHR} | walk ${walkPace ?? "??"}/mi HR ${walkHR ?? "??"} | maxHR ${r.maxHR} | effort ${r.trainingEffect?.toFixed(1) ?? "??"}/5`;
        }).join("\n");

      const observedMaxHR = Math.max(...(data.activities ?? []).map((a: any) => a.maxHR ?? 0).filter((x: number) => x > 0), 0);
      const maxHR = observedMaxHR > 150 ? observedMaxHR : 175;
      const currentWeight = (data.weight ?? []).slice(-1)[0]?.value ?? null;
      const currentRHR = (data.restingHR ?? []).filter((r: any) => r.value >= 45).slice(-1)[0]?.value ?? null;
      const currentVO2 = (data.vo2max ?? []).slice(-1)[0]?.value ?? null;
      const report = data.weeklyReport;

      const systemPrompt = `You are an evidence-based running coach for Kurt. You have full access to his training data. Be direct, specific, and use the actual numbers. No fluff.

KURT'S PROFILE:
- Goal: improve 5K time using run/walk intervals
- Program start: ${data.startDate ?? "2026-05-04"}
- Current weight: ${currentWeight ? currentWeight + " lbs" : "unknown"} (goal: ${data.goalWeight ?? 192} lbs)
- Resting HR: ${currentRHR ?? "unknown"} bpm
- VO2max: ${currentVO2 ?? "unknown"}
- Observed max HR: ${maxHR} bpm → Zone 2 = ${Math.round(maxHR * 0.60)}–${Math.round(maxHR * 0.70)} bpm

RECENT RUNS (since program start):
${recentRuns || "No runs yet"}

LAST COACHING REPORT (${report?.date ?? "none"}):
${report ? `${report.summary} ${(report as any).nextRun ?? ""}` : "No report yet"}

Answer Kurt's question using the actual data above. If he asks about pace, use the real pace numbers. If he asks about HR, use the real HR numbers. Keep answers concise and actionable.`;

      const messages: any[] = [
        ...(history ?? []).slice(-8),
        { role: "user", content: message }
      ];

      const resp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 400,
          system: systemPrompt,
          messages,
        }),
      });

      const result = await resp.json() as any;
      const reply = result.content?.[0]?.text ?? "No response";
      return new Response(JSON.stringify({ reply }), { headers: { "Content-Type": "application/json" } });
    }

    if (url.pathname === "/api/refresh" && request.method === "POST") {
      const auth = request.headers.get("Authorization");
      if (auth !== `Bearer ${(env as any).PUSH_SECRET}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const raw = await env.KV.get("training-data");
      const kv = raw ? JSON.parse(raw) : {};
      kv.refreshRequested = new Date().toISOString();
      await env.KV.put("training-data", JSON.stringify(kv));
      return new Response("OK");
    }

    if (url.pathname === "/api/data") {
      if (request.method === "PUT") {
        const auth = request.headers.get("Authorization");
        if (auth !== `Bearer ${(env as any).PUSH_SECRET}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        const body = await request.json();
        await env.KV.put("training-data", JSON.stringify(body));
        return new Response("OK");
      }

      const raw = await env.KV.get("training-data");
      if (!raw) return new Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
      const { _anthropicKey: _omit, ...safeData } = JSON.parse(raw);
      return new Response(JSON.stringify(safeData), { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" } });
    }

    const raw = await env.KV.get("training-data");
    const data: TrainingData = raw ? JSON.parse(raw) : {
      lastUpdated: null,
      weight: [],
      bodyFat: [],
      restingHR: [],
      vo2max: [],
      fitnessAge: null,
      trainingStatus: null,
      trainingLoad: null,
      activities: [],
      weeklyReport: null,
      phase: 1,
      phaseWeek: 1,
      goalWeight: 192,
      startWeight: 237,
      startDate: "2026-05-04",
    };

    return new Response(htmlDashboard(data, (env as any).PUSH_SECRET ?? ""), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
    });
  },
};
