// src/main.js
// Pro-Bending Manager — UI orchestrator: match state, rounds, announcer, graph, team picker.

import { simulateRound, recoverBetweenRounds } from "./sim.js";
import { buildAnnouncer } from "./announcer.js";
import { mulberry32 } from "./util.js";
import { loadRosters } from "./data.js";
import { applyRoundVariance } from "./variance.js";
import { summarizeRound } from "./summary.js";
import { firstMoverDecision } from "./start_order.js";
import { setupTeamModal } from "./team_modal.js";

/* ---------------- DOM wires ---------------- */
const $ = (id) => document.getElementById(id);
const els = {
  run:      $("runBtn"),
  next:     $("nextBtn"),
  reset:    $("resetBtn"),
  roundNo:  $("roundNo"),
  seed:     $("seed"),
  dt:       $("dt"),
  ticks:    $("ticksAuto"),
  variance: $("variance"),
  slow:     $("slow"),
  cadence:  $("cadence"),
  result:   $("result"),
  blueBox:  $("blueRoster"),
  redBox:   $("redRoster"),
  log:      $("log"),
  summary:  $("summary"),
  graph:    $("graph"),
  boot:     $("boot"),
};

const ROUNDS_TO_WIN = 2; // best of 3

const setText   = (el, s) => { if (el) el.textContent = s; };
const appendTxt = (el, s) => { if (el) el.textContent = (el.textContent ? el.textContent + "\n" : "") + s; };
const f1        = (x) => Number.isFinite(x) ? x.toFixed(1) : "0.0";
const sleep     = (ms) => new Promise(r => setTimeout(r, ms));

/* ---------------- Roster loading ---------------- */
async function loadRoster() {
  // 1) Inline <script id="roster-json"> support
  const tag = document.getElementById("roster-json");
  if (tag?.textContent?.trim()) {
    try {
      const j = JSON.parse(tag.textContent);
      setText(els.boot, "Rosters loaded (inline).");
      return j;
    } catch (e) { console.warn("[roster] inline parse failed", e); }
  }

  // 2) Bundled src/rosters.json via data.js (works in dev and on GitHub Pages)
  try {
    const j = await loadRosters();
    if (j?.players && j?.teams) return j;
  } catch (e) {
    console.warn("[roster] data.js loader failed", e);
  }

  // 3) Global injected
  if (globalThis.ROSTER && typeof globalThis.ROSTER === "object") return globalThis.ROSTER;

  setText(els.boot, "Failed to load rosters.");
  throw new Error("Roster load failed");
}

/* ---------------- Team helpers ---------------- */
const buildTeam = (roster, ids) => (ids || []).map(id => ({ id, ...(roster.players[id] ?? {}) }));

// Meter/state fields the sim keeps on each player; these carry between rounds.
const isMeterKey = (k) => k.startsWith("_") || ["HP", "HPmax", "FTG", "POI", "SPI"].includes(k);

function fmtPlayer(p){
  const n = (x)=> Number.isFinite(x) ? x : 0;
  const el = (p.el?.[0]?.toUpperCase?.() ?? "?") + (p.el?.slice?.(1) ?? "");
  const g  = (p.gender || "?").toUpperCase();
  const ovr = Math.round((n(p.STR)+n(p.PRC)+n(p.INI)+n(p.RHY)+n(p.GST)+n(p.AWR)+n(p.CMP)+n(p.POS))/8);
  const keys = ["INI","STR","PRC","GST","AWR","RHY","CMP","POS","STM","END"];
  const core = keys.map(k => `${k}:${String(Math.round(n(p[k]))).padStart(3," ")}`).join(" ");
  return `${(p.name||"?").padEnd(10)} | ${el}/${g} | OVR ~ ${String(ovr).padStart(2," ")} | ${core}`;
}
function renderTeam(el, team){
  if (el) el.textContent = team.map(fmtPlayer).join("\n");
}

/* ---------------- Timeline graph ---------------- */
function drawTimeline(timeline = []) {
  const c = els.graph;
  if (!c || !c.getContext) return;
  const ctx = c.getContext("2d");
  const W = c.width  || 900;
  const H = c.height || 220;

  ctx.clearRect(0,0,W,H);
  ctx.fillStyle = "#fafafa"; ctx.fillRect(0,0,W,H);
  ctx.strokeStyle = "#bbb"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0,H/2); ctx.lineTo(W,H/2); ctx.stroke();

  ctx.fillStyle = "#2b6cb0"; ctx.font = "12px system-ui, sans-serif";
  ctx.fillText("Blue +3", 6, 14);
  ctx.fillStyle = "#c53030";
  ctx.fillText("Red −3", 6, H - 6);

  if (!Array.isArray(timeline) || timeline.length < 2) return;

  const xAt = (i) => (i/(timeline.length-1)) * W;
  const yAt = (z) => H/2 - ((Number.isFinite(z) ? z : 0)/3) * (H/2 - 8); // zone ∈ [-3,+3]

  ctx.lineWidth = 2.5;
  for (let i=1;i<timeline.length;i++){
    const a = timeline[i-1], b = timeline[i];
    ctx.strokeStyle = (a + b) / 2 >= 0 ? "#2b6cb0" : "#c53030";
    ctx.beginPath(); ctx.moveTo(xAt(i-1), yAt(a)); ctx.lineTo(xAt(i), yAt(b)); ctx.stroke();
  }
}

/* ---------------- Match state ---------------- */
let roster = null;
let match = null;
let playToken = 0; // cancels an in-progress slow announcer when the user acts again

const seedOf    = () => (els.seed?.value?.trim() || "stormfront42");
const dtOf      = () => Math.min(10, Math.max(1, parseInt(els.dt?.value || "5", 10) || 5));
const varPctOf  = () => Math.min(100, Math.max(0, Number(els.variance?.value ?? 30)));
const cadenceOf = () => Math.min(2000, Math.max(50, parseInt(els.cadence?.value || "280", 10) || 280));

function updateTicks(){ setText(els.ticks, String(Math.max(1, Math.floor(180 / dtOf())))); }

function defaultTeamIds(){
  const names = Object.keys(roster.teams || {});
  return { blueIds: roster.teams[names[0]] || [], redIds: roster.teams[names[1] || names[0]] || [] };
}

function newMatch(ids = match ? { blueIds: match.blueIds, redIds: match.redIds } : defaultTeamIds()){
  playToken++;
  match = {
    ...ids,
    blue: buildTeam(roster, ids.blueIds),
    red:  buildTeam(roster, ids.redIds),
    round: 1,
    bw: 0, rw: 0,
    roundPlayed: false,
    over: false,
  };
  renderTeam(els.blueBox, match.blue);
  renderTeam(els.redBox,  match.red);
  setText(els.result, "—");
  setText(els.summary, "—");
  setText(els.log, "—");
  drawTimeline([]);
  updateButtons();
}

function updateButtons(){
  setText(els.roundNo, String(match.round));
  if (els.run)   els.run.disabled   = match.roundPlayed || match.over;
  if (els.next)  els.next.disabled  = !match.roundPlayed || match.over;
  if (els.reset) els.reset.disabled = false;
}

/** Apply per-round mood/element/style variance, scaled by the slider (30 = as designed, 0 = off). */
function variedTeam(team, rng){
  const k = varPctOf() / 30;
  if (k === 0) return { team: team.map(p => ({ ...p })), notes: [] };
  const { team: buffed, notes } = applyRoundVariance(team, rng);
  const KEYS = ["INI","STR","PRC","GST","AWR","RHY","CMP","POS","STM","END"];
  const out = buffed.map((q, i) => {
    const p = team[i];
    for (const key of KEYS) {
      if (Number.isFinite(p[key]) && Number.isFinite(q[key])) {
        q[key] = Math.min(150, Math.max(1, p[key] + (q[key] - p[key]) * k));
      }
    }
    return q;
  });
  return { team: out, notes };
}

async function playCommentary(lines, token){
  if (!els.log) return;
  if (!els.slow?.checked){
    els.log.textContent = lines.join("\n");
    return;
  }
  els.log.textContent = "";
  for (const line of lines){
    if (token !== playToken) return;
    appendTxt(els.log, line);
    await sleep(cadenceOf());
  }
}

async function runRound(){
  if (!match || match.roundPlayed || match.over) return;
  const token = ++playToken;
  const r    = match.round;
  const seed = `${seedOf()}:R${r}`;
  const dt   = dtOf();

  // Variance on per-round copies; meters are copied back to the persistent players afterwards.
  const vrng = mulberry32(`${seed}:variance`);
  const vb = variedTeam(match.blue, vrng);
  const vr = variedTeam(match.red,  vrng);

  const { first } = firstMoverDecision(vb.team, vr.team, mulberry32(`${seed}:first`));
  const result = simulateRound({ seed, dt, blue: vb.team, red: vr.team, firstMover: first });

  [[match.blue, vb.team], [match.red, vr.team]].forEach(([base, played]) => {
    played.forEach((q, i) => {
      for (const k of Object.keys(q)) if (isMeterKey(k)) base[i][k] = q[k];
    });
  });
  match.lastEndFactors = result.endFactors;

  if (result.winner === "Blue") match.bw++;
  else if (result.winner === "Red") match.rw++;
  match.roundPlayed = true;
  if (match.bw >= ROUNDS_TO_WIN || match.rw >= ROUNDS_TO_WIN) match.over = true;
  updateButtons();

  drawTimeline(result.timeline);

  const zone = Number.isFinite(result.zone) ? (result.zone >= 0 ? `+${f1(result.zone)}` : f1(result.zone)) : "0.0";
  const score = `Match: Blue ${match.bw} — Red ${match.rw}`;
  const matchLine = match.over ? `\n🏆 ${match.bw > match.rw ? "Blue" : "Red"} wins the match!` : "";
  setText(els.result, `Round ${r} Winner: ${result.winner}\nFinal zone: ${zone}\nFirst mover: ${first}\n${score}${matchLine}`);

  const summary = [summarizeRound(result, vb.team, vr.team)];
  const notes = [...vb.notes.map(n => `Blue · ${n}`), ...vr.notes.map(n => `Red · ${n}`)];
  if (notes.length) summary.push("", "Round form (variance):", ...notes);
  setText(els.summary, summary.join("\n"));

  const lines = buildAnnouncer(result.events, dt, result.timeline, mulberry32(`${seed}:announcer`));
  lines.push("", `— End of Round ${r}: ${result.winner} — ${score}`);
  if (matchLine) lines.push(matchLine.trim());
  await playCommentary(lines, token);
}

function nextRound(){
  if (!match || !match.roundPlayed || match.over) return;
  playToken++;
  recoverBetweenRounds(match.blue, match.red, match.lastEndFactors);
  renderTeam(els.blueBox, match.blue);
  renderTeam(els.redBox,  match.red);
  match.round++;
  match.roundPlayed = false;
  setText(els.log, `Round ${match.round} — ready. Between-round recovery applied.`);
  updateButtons();
}

/* ---------------- Bootstrap ---------------- */
(async function init(){
  setText(els.boot, "Loading rosters…");
  try {
    roster = await loadRoster();
  } catch (e) {
    console.error("Roster load error:", e);
    setText(els.log, "❌ Could not load rosters. Check the console for details.");
    return;
  }

  updateTicks();
  els.dt?.addEventListener("input", updateTicks);

  newMatch(defaultTeamIds());

  if (els.run)   els.run.onclick   = runRound;
  if (els.next)  els.next.onclick  = nextRound;
  if (els.reset) els.reset.onclick = () => newMatch();

  setupTeamModal(
    roster,
    () => ({ blueIds: match.blueIds, redIds: match.redIds }),
    ({ blueIds, redIds }) => newMatch({ blueIds, redIds })
  );

  setText(els.boot, "Rosters loaded.");
})();
