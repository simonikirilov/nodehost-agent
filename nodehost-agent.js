#!/usr/bin/env node
/**
 * NodeHost Agent v2.6
 * ───────────────────
 * One job: connect this machine to NodeHost.
 *
 * What it does:
 *   1. Detects the GPU, VRAM, RAM, CPU, OS automatically
 *   2. Checks if the machine qualifies (NVIDIA, 10GB+ VRAM)
 *   3. If it qualifies: registers the node to the user's account
 *   4. If it doesn't: tells the user EXACTLY what's missing
 *   5. Sends a heartbeat every 20s (5s in combat mode)
 *   5b. Checks for remote commands every 5s (fast command channel)
 *   6. Protects the hardware (auto-pause if too hot)
 *
 * Run:  node nodehost-agent.js YOUR_USER_KEY
 *   or: NODEHOST_KEY=YOUR_USER_KEY node nodehost-agent.js
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { execSync } = require('child_process');

// ── CONFIG ──────────────────────────────────────────────
const API_URL = process.env.NODEHOST_API || 'https://nodehost-backend-production.up.railway.app';
const USER_KEY = process.argv[2] || process.env.NODEHOST_KEY || null;
const INTERVAL = 20 * 1000;       // calm heartbeat — near-live monitoring
const COMBAT_INTERVAL = 5 * 1000; // combat mode: hot or paused → 4x faster
const COMMAND_POLL_INTERVAL = 5 * 1000; // fast command channel: near-instant remote control
const COMBAT_TEMP = 78;           // enter combat mode at this temperature

// Minimum requirements
const MIN_VRAM_GB = 10;
const REQUIRED_VENDOR = 'NVIDIA';

// ── THERMAL GUARDIAN ─────────────────────────────────────
// Philosophy: machines that run cool live long. We protect the
// host's hardware even if it costs a few % of earnings.
//   <=75°C  green zone  — full speed
//    80°C+  sustained (60s) -> step power limit DOWN until cool
//   <=70°C  sustained (5min) -> step power back UP toward default
//    88°C   emergency — pause + minimum power (should never happen)
const GUARD_START  = parseInt(process.env.NH_GUARD_START)  || 80;
const GUARD_CLEAR  = parseInt(process.env.NH_GUARD_CLEAR)  || 70;
const TEMP_PAUSE   = parseInt(process.env.NH_TEMP_PAUSE)   || 88;
const TEMP_RESUME  = parseInt(process.env.NH_TEMP_RESUME)  || 74;
const MIN_FRAC     = 0.55;  // throttle floor: never below 55% speed

const CONFIG_DIR = path.join(os.homedir(), '.nodehost');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

let state = { node_id: null, paused: false, lastTemp: 0,
  mode: 'pause-only', frac: 1, plDefault: null, plCurrent: null, clockMax: null,
  hotStreak: 0, coolStreak: 0, manualHold: false };

// ── PRETTY LOGGING ──────────────────────────────────────
const c = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m',
  blue: '\x1b[34m', cyan: '\x1b[36m'
};
function log(msg) { console.log(msg); }
function ok(msg) { console.log(`${c.green}✓${c.reset} ${msg}`); }
function err(msg) { console.log(`${c.red}✗${c.reset} ${msg}`); }
function info(msg) { console.log(`${c.cyan}•${c.reset} ${msg}`); }
function banner() {
  console.log('');
  console.log(`${c.bold}${c.blue}  NodeHost Agent${c.reset} ${c.dim}v2.6${c.reset}`);
  console.log(`${c.dim}  ─────────────────────────${c.reset}`);
  console.log('');
}

// ── CONFIG PERSISTENCE ──────────────────────────────────
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch { return null; }
}
function saveConfig(cfg) {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  } catch (e) { err('Could not save config: ' + e.message); }
}

// ── HARDWARE DETECTION ──────────────────────────────────
function detectGPU() {
  // Try nvidia-smi first (the only GPUs that qualify)
  try {
    const raw = execSync(
      'nvidia-smi --query-gpu=name,memory.total,temperature.gpu,utilization.gpu --format=csv,noheader,nounits',
      { encoding: 'utf8', timeout: 8000 }
    ).trim();
    const lines = raw.split('\n').filter(Boolean);
    const gpus = lines.map(line => {
      const [name, memMB, temp, util] = line.split(',').map(s => s.trim());
      return {
        vendor: 'NVIDIA',
        model: name,
        vram_gb: Math.round(parseInt(memMB) / 1024),
        temp: parseInt(temp) || 0,
        util: parseInt(util) || 0
      };
    });
    return { found: true, vendor: 'NVIDIA', gpus };
  } catch (e) {
    // nvidia-smi not found → either no NVIDIA GPU, or driver missing
  }

  // Detect non-NVIDIA GPUs so we can give a helpful message
  let detected = 'Unknown';
  try {
    if (process.platform === 'win32') {
      const out = execSync('wmic path win32_VideoController get name', { encoding: 'utf8' });
      detected = out.split('\n').slice(1).map(s => s.trim()).filter(Boolean).join(', ');
    } else if (process.platform === 'darwin') {
      const out = execSync('system_profiler SPDisplaysDataType | grep Chipset', { encoding: 'utf8' });
      detected = out.replace(/Chipset Model:/g, '').trim();
    } else {
      const out = execSync('lspci | grep -i vga', { encoding: 'utf8' });
      detected = out.trim();
    }
  } catch { /* ignore */ }

  return { found: false, vendor: 'non-NVIDIA', detected };
}

function detectSystem() {
  const totalRamGB = Math.round(os.totalmem() / (1024 ** 3));
  const cpus = os.cpus();
  return {
    os: `${os.type()} ${os.release()}`,
    platform: process.platform,
    cpu_model: cpus[0] ? cpus[0].model.trim() : 'Unknown',
    cpu_cores: cpus.length,
    ram_gb: totalRamGB,
    hostname: os.hostname()
  };
}

// ── ELIGIBILITY CHECK ───────────────────────────────────
// Returns { eligible: bool, reasons: [..] }  — the "what's missing" logic
function checkEligibility(gpu, sys) {
  const reasons = [];

  if (!gpu.found) {
    if (gpu.detected && gpu.detected !== 'Unknown') {
      reasons.push(`Your GPU (${gpu.detected}) is not NVIDIA. NodeHost requires an NVIDIA RTX GPU with CUDA.`);
    } else {
      reasons.push('No NVIDIA GPU detected. NodeHost requires an NVIDIA RTX 3080 or newer. (If you have one, install the latest NVIDIA drivers so "nvidia-smi" works.)');
    }
    return { eligible: false, reasons };
  }

  // Has NVIDIA — check the best GPU's VRAM
  const bestVram = Math.max(...gpu.gpus.map(g => g.vram_gb));
  if (bestVram < MIN_VRAM_GB) {
    reasons.push(`Your GPU has ${bestVram}GB VRAM. NodeHost needs at least ${MIN_VRAM_GB}GB to receive AI jobs. (An RTX 3080 or newer qualifies.)`);
  }

  if (sys.ram_gb < 8) {
    reasons.push(`Your system has ${sys.ram_gb}GB RAM. At least 8GB is recommended.`);
  }

  return { eligible: reasons.length === 0, reasons };
}

// ── HTTP HELPER ─────────────────────────────────────────
function apiPost(endpoint, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const url = new URL(API_URL + endpoint);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 15000
    }, res => {
      let chunks = '';
      res.on('data', d => chunks += d);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(chunks || '{}') }); }
        catch { resolve({ status: res.statusCode, body: {} }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
    req.write(data);
    req.end();
  });
}

function apiGet(endpoint) {
  return new Promise((resolve, reject) => {
    const url = new URL(API_URL + endpoint);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      timeout: 10000
    }, res => {
      let chunks = '';
      res.on('data', d => chunks += d);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(chunks || '{}') }); }
        catch { resolve({ status: res.statusCode, body: {} }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
    req.end();
  });
}

// ── COMMAND DEDUP (v2.6) ────────────────────────────────
// Commands can now arrive via two channels (heartbeat + fast poll).
// Never execute the same command twice.
const seenCommands = new Set();
async function runCommand(cmd) {
  if (!cmd || !cmd.id || seenCommands.has(cmd.id)) return;
  seenCommands.add(cmd.id);
  if (seenCommands.size > 200) seenCommands.delete(seenCommands.values().next().value);
  await execCommand(cmd);
}

// ── REGISTRATION ────────────────────────────────────────
async function registerNode(gpu, sys) {
  const best = gpu.gpus.reduce((a, b) => a.vram_gb >= b.vram_gb ? a : b);
  const payload = {
    host_id: USER_KEY,
    name: sys.hostname || 'My Machine',
    gpu_model: best.model,
    gpu_vram_gb: best.vram_gb,
    gpu_count: gpu.gpus.length,
    ram_gb: sys.ram_gb,
    cpu_cores: sys.cpu_cores,
    os: sys.os,
    agent_version: '2.6'
  };
  const res = await apiPost('/nodes', payload);
  if (res.status === 200 && res.body.node) {
    return res.body.node;
  }
  throw new Error(res.body.error || `Registration failed (status ${res.status})`);
}

// ── THROTTLE CONTROL (v2.5: power limit OR clock cap) ───
// Desktops usually allow power limits. Laptops usually lock them
// but allow clock caps — same cooling effect, honest fallback chain:
//   1. power limit (nvidia-smi -pl)      — preferred
//   2. clock cap  (nvidia-smi -lgc/-rgc) — laptop-compatible
//   3. pause-only                        — last resort
function smiTry(cmd) {
  for (const full of [cmd, 'sudo -n ' + cmd]) {
    try { execSync(full, { encoding: 'utf8', timeout: 10000, stdio: 'pipe' }); return true; }
    catch { /* next */ }
  }
  return false;
}
function smiQuery(fields) {
  try {
    return execSync(`nvidia-smi --query-gpu=${fields} --format=csv,noheader,nounits`,
      { encoding: 'utf8', timeout: 8000 }).trim().split('\n')[0].split(',').map(s => s.trim());
  } catch { return null; }
}

function initThrottleControl() {
  // Power envelope (default may be readable even when current is N/A)
  const p = smiQuery('power.default_limit,power.limit');
  if (p) {
    const def = parseFloat(p[0]);
    if (!isNaN(def)) state.plDefault = Math.round(def);
    const cur = parseFloat(p[1]);
    state.plCurrent = !isNaN(cur) ? Math.round(cur) : state.plDefault;
  }
  // Max graphics clock (for clock-cap mode)
  const cl = smiQuery('clocks.max.graphics');
  if (cl) { const m = parseInt(cl[0]); if (!isNaN(m)) state.clockMax = m; }

  // Probe 1: power limit
  if (state.plDefault && smiTry(`nvidia-smi -pl ${state.plDefault}`)) {
    state.mode = 'power';
    info(`Thermal Guardian armed — POWER mode (${state.plDefault}W default, floor ${Math.round(state.plDefault * MIN_FRAC)}W)`);
    return;
  }
  // Probe 2: clock cap (lock to max = no-op, then release)
  if (state.clockMax && smiTry(`nvidia-smi -lgc 210,${state.clockMax}`)) {
    smiTry('nvidia-smi -rgc');
    state.mode = 'clock';
    info(`Thermal Guardian armed — CLOCK mode (max ${state.clockMax}MHz, floor ${Math.round(state.clockMax * MIN_FRAC)}MHz)`);
    return;
  }
  state.mode = 'pause-only';
  info(`${c.yellow}Power AND clock control locked by firmware — Guardian is pause-only on this machine.${c.reset}`);
}

// frac: 1.0 = full speed … MIN_FRAC = floor. Returns honest detail string or null.
function applyThrottle(frac) {
  frac = Math.max(MIN_FRAC, Math.min(1, frac));
  if (state.mode === 'power') {
    const w = Math.round(state.plDefault * frac);
    if (smiTry(`nvidia-smi -pl ${w}`)) { state.frac = frac; state.plCurrent = w; return `power limit ${w}W (${Math.round(frac*100)}%)`; }
    return null;
  }
  if (state.mode === 'clock') {
    if (frac >= 0.999) { if (smiTry('nvidia-smi -rgc')) { state.frac = 1; return 'clocks unlocked (full speed)'; } return null; }
    const mhz = Math.round(state.clockMax * frac);
    if (smiTry(`nvidia-smi -lgc 210,${mhz}`)) { state.frac = frac; return `clock cap ${mhz}MHz (${Math.round(frac*100)}%)`; }
    return null;
  }
  return null;
}

function reportEvent(event, data) {
  return apiPost('/agent/event', { node_id: state.node_id, event, data }).catch(() => {});
}

// Whitelisted remote commands — nothing else ever executes.
async function execCommand(cmd) {
  let ok = false, detail = '';
  try {
    switch (cmd.command) {
      case 'power_limit': {
        const w = parseInt(cmd.params?.watts);
        if (!w) { detail = 'missing watts'; break; }
        if (state.mode === 'pause-only') { detail = 'this machine locks both power and clocks — use pause instead'; break; }
        const frac = state.plDefault ? w / state.plDefault : 0.8;
        const r = applyThrottle(frac);
        ok = !!r;
        detail = ok ? `throttled via ${r}` : 'throttle command failed';
        if (ok) state.manualHold = true;
        break;
      }
      case 'restore_power': {
        const r = applyThrottle(1);
        ok = !!r; detail = ok ? `restored: ${r}` : 'restore failed';
        if (ok) { state.manualHold = false; state.hotStreak = 0; state.coolStreak = 0; }
        break;
      }
      case 'pause': {
        state.paused = true; ok = true; detail = 'paused by admin';
        applyThrottle(MIN_FRAC);
        break;
      }
      case 'resume': {
        state.paused = false; ok = true; detail = 'resumed by admin';
        if (!state.manualHold) applyThrottle(1);
        break;
      }
      case 'deploy_workload': {
        // Container image whitelist — the agent refuses anything else,
        // no matter what the server says. Grows only with security review.
        const IMAGES = ['ollama/ollama'];
        const img  = cmd.params?.image;
        const name = String(cmd.params?.name||'').replace(/[^a-zA-Z0-9_.-]/g,'');
        const port = parseInt(cmd.params?.port) || 11434;
        if (!IMAGES.includes(img)) { detail = `image not in agent whitelist (${IMAGES.join(',')})`; break; }
        if (!name) { detail = 'missing container name'; break; }
        smiTry(`docker rm -f ${name}`); // clean slate if leftover exists
        try {
          execSync(`docker run -d --gpus all --restart unless-stopped -p ${port}:11434 --name ${name} ${img}`,
            { encoding: 'utf8', timeout: 60000, stdio: 'pipe' });
          ok = true;
          detail = `container ${name} deployed (${img}, host port ${port})`;
        } catch (e) {
          const msg = (e.stderr || e.message || '').toString().replace(/\s+/g,' ').slice(0, 160);
          detail = `docker run failed: ${msg}`;
        }
        break;
      }
      case 'stop_workload': {
        const name = String(cmd.params?.name||'').replace(/[^a-zA-Z0-9_.-]/g,'');
        if (!name) { detail = 'missing container name'; break; }
        ok = smiTry(`docker rm -f ${name}`);
        detail = ok ? `container ${name} stopped & removed` : 'container not found (already gone?)';
        break;
      }
      default: detail = 'unknown command (not in whitelist)';
    }
  } catch (e) { detail = e.message; }
  info(`${c.cyan}Remote command:${c.reset} ${cmd.command} → ${ok ? 'done' : 'FAILED'} (${detail})`);
  await apiPost('/agent/command_result', {
    command_id: cmd.id, node_id: state.node_id, ok, detail
  }).catch(() => {});
}

// ── THERMAL GUARDIAN (runs every heartbeat) ─────────────
async function thermalGuardian(temp) {
  // Emergency pause — last line of defense (works in every mode)
  if (temp >= TEMP_PAUSE && !state.paused) {
    state.paused = true;
    applyThrottle(MIN_FRAC);
    info(`${c.red}EMERGENCY ${temp}°C — pausing + minimum speed${c.reset}`);
    await reportEvent('thermal_pause', { temp, mode: state.mode });
    return;
  }
  if (state.paused && temp <= TEMP_RESUME) {
    state.paused = false;
    if (!state.manualHold) applyThrottle(1);
    info(`${c.green}Cooled to ${temp}°C — resuming${c.reset}`);
    await reportEvent('thermal_resume', { temp, mode: state.mode });
  }

  if (state.mode === 'pause-only') return;

  state.hotStreak  = temp >= GUARD_START ? state.hotStreak + 1 : 0;
  state.coolStreak = temp <= GUARD_CLEAR ? state.coolStreak + 1 : 0;

  // Hot 2 beats → step DOWN 13%; very hot (84°+) → double step immediately
  const step = temp >= 84 ? 0.26 : 0.13;
  const needStreak = temp >= 84 ? 1 : 2;
  if (state.hotStreak >= needStreak && state.frac > MIN_FRAC + 0.01) {
    const r = applyThrottle(state.frac - step);
    if (r) {
      state.hotStreak = 0;
      info(`${c.yellow}Guardian: ${temp}°C sustained — ${r}${c.reset}`);
      await reportEvent('thermal_throttle', { temp, detail: r, mode: state.mode });
    }
  }

  // Cool for 5min (15 beats) → step back UP (unless admin holds)
  if (!state.manualHold && state.coolStreak >= 15 && state.frac < 0.99) {
    const r = applyThrottle(state.frac + 0.13);
    if (r) {
      state.coolStreak = 0;
      info(`${c.green}Guardian: cool ${temp}°C — ${r}${c.reset}`);
      await reportEvent('thermal_restore', { temp, detail: r, mode: state.mode });
    }
  }
}

// ── HEARTBEAT ───────────────────────────────────────────
async function heartbeat() {
  const gpu = detectGPU();
  if (!gpu.found) return;
  const best = gpu.gpus.reduce((a, b) => a.temp >= b.temp ? a : b);
  const temp = best.temp;
  state.lastTemp = temp;

  await thermalGuardian(temp);
  const status = state.paused ? 'paused' : 'active';

  const res = await apiPost('/heartbeat', {
    node_id: state.node_id,
    gpu_util: best.util,
    gpu_temp: temp,
    status,
    agent_ver: '2.6',
    thermal_state: { mode: state.mode, frac: state.frac, pl_default: state.plDefault, manual_hold: state.manualHold }
  }).catch(e => { err('Heartbeat failed: ' + e.message); return null; });

  // A command may ride back on the heartbeat
  if (res && res.body && res.body.command) await runCommand(res.body.command);

  const dot = status === 'active' ? c.green + '●' : c.yellow + '●';
  const plTxt = state.mode !== 'pause-only' ? ` ${c.dim}│${c.reset} ${Math.round(state.frac*100)}%${state.mode==='clock'?'clk':'pwr'}` : '';
  process.stdout.write(`\r${dot}${c.reset} ${status.toUpperCase().padEnd(7)} ${c.dim}│${c.reset} GPU ${best.util}% ${c.dim}│${c.reset} ${temp}°C${plTxt} ${c.dim}│ ${new Date().toLocaleTimeString()}${c.reset}   `);
}

// ── MAIN ────────────────────────────────────────────────
async function main() {
  banner();

  // 1. Need a user key
  if (!USER_KEY) {
    err('No account key provided.');
    log('');
    log(`  Usage: ${c.cyan}node nodehost-agent.js YOUR_KEY${c.reset}`);
    log(`  Get your key from your NodeHost dashboard → Connect a Machine.`);
    log('');
    process.exit(1);
  }

  // 2. Detect hardware
  info('Scanning your hardware...');
  const gpu = detectGPU();
  const sys = detectSystem();
  log('');
  log(`  ${c.bold}Detected:${c.reset}`);
  if (gpu.found) {
    gpu.gpus.forEach(g => log(`    GPU:  ${g.model} (${g.vram_gb}GB VRAM)`));
  } else {
    log(`    GPU:  ${gpu.detected || 'none detected'}`);
  }
  log(`    CPU:  ${sys.cpu_model} (${sys.cpu_cores} cores)`);
  log(`    RAM:  ${sys.ram_gb}GB`);
  log(`    OS:   ${sys.os}`);
  log('');

  // 3. Check eligibility
  const elig = checkEligibility(gpu, sys);
  if (!elig.eligible) {
    err(`${c.bold}This machine can't earn on NodeHost yet:${c.reset}`);
    log('');
    elig.reasons.forEach(r => log(`    ${c.yellow}→${c.reset} ${r}`));
    log('');
    log(`  ${c.dim}NodeHost requires: NVIDIA RTX 3080 or newer, 10GB+ VRAM.${c.reset}`);
    log(`  ${c.dim}AMD, Intel, and Apple GPUs are not supported yet.${c.reset}`);
    log('');
    // Still report the failed attempt so it shows in their dashboard
    await apiPost('/nodes', {
      host_id: USER_KEY,
      name: sys.hostname,
      gpu_model: gpu.found ? gpu.gpus[0].model : (gpu.detected || 'Unsupported'),
      gpu_vram_gb: gpu.found ? Math.max(...gpu.gpus.map(g=>g.vram_gb)) : 0,
      ram_gb: sys.ram_gb, cpu_cores: sys.cpu_cores, os: sys.os,
      agent_version: '2.6'
    }).catch(()=>{});
    process.exit(1);
  }

  ok(`${c.bold}Your machine qualifies!${c.reset}`);
  log('');

  // Thermal Guardian: detect which control this machine allows
  initThrottleControl();
  log('');

  // 4. Register (or reuse existing node)
  const existing = loadConfig();
  if (existing && existing.node_id && existing.user_key === USER_KEY) {
    state.node_id = existing.node_id;
    ok(`Reconnecting existing node (${state.node_id.slice(0, 8)}...)`);
  } else {
    info('Registering your machine with NodeHost...');
    try {
      const node = await registerNode(gpu, sys);
      state.node_id = node.id;
      saveConfig({ node_id: node.id, user_key: USER_KEY, registered: new Date().toISOString() });
      ok(`Registered! Node ID: ${c.cyan}${node.id.slice(0, 8)}...${c.reset}`);
      log('');
      info(`Your node is now ${c.yellow}PENDING${c.reset} review. During early access we approve within 24h.`);
      info('Once approved, it starts earning automatically.');
    } catch (e) {
      err('Registration failed: ' + e.message);
      process.exit(1);
    }
  }

  // 5. Start heartbeat loop
  log('');
  log(`  ${c.dim}─────────────────────────${c.reset}`);
  log(`  ${c.bold}Live${c.reset} — your machine is connected. Keep this running.`);
  log(`  ${c.dim}Press Ctrl+C to stop. You can close this and run it again anytime.${c.reset}`);
  log('');

  await heartbeat();
  // Adaptive loop: 20s calm, 5s in combat (hot machine or paused —
  // exactly when fast command pickup and fast Guardian steps matter)
  (function loop(){
    heartbeat().catch(()=>{}).finally(() => {
      const combat = state.lastTemp >= COMBAT_TEMP || state.paused;
      setTimeout(loop, combat ? COMBAT_INTERVAL : INTERVAL);
    });
  })();

  // ── FAST COMMAND CHANNEL (v2.6) ─────────────────────────
  // Light poll every 5s: "any orders for me?" — near-instant remote
  // control without flooding the database with full heartbeats.
  // If the backend doesn't have the endpoint yet, we go quiet and
  // commands simply keep arriving via heartbeat (≤20s) as before.
  let cmdChannelDown = 0;
  (function commandPoll(){
    const combat = state.lastTemp >= COMBAT_TEMP || state.paused;
    // In combat mode the heartbeat is already at 5s — skip the extra poll
    if (combat || cmdChannelDown >= 3 || !state.node_id) {
      return setTimeout(commandPoll, COMMAND_POLL_INTERVAL);
    }
    apiGet('/agent/commands/' + state.node_id)
      .then(res => {
        if (res.status === 404) {
          cmdChannelDown++;
          if (cmdChannelDown === 3) info(`${c.dim}Fast command channel not on backend yet — commands arrive via heartbeat (≤20s).${c.reset}`);
          return;
        }
        cmdChannelDown = 0;
        if (res.body && res.body.command) return runCommand(res.body.command);
      })
      .catch(() => {})
      .finally(() => setTimeout(commandPoll, COMMAND_POLL_INTERVAL));
  })();
}

process.on('SIGINT', () => {
  log('');
  log('');
  info('NodeHost agent stopped. Your machine is now offline.');
  log(`${c.dim}Run the command again to reconnect and keep earning.${c.reset}`);
  log('');
  process.exit(0);
});

main().catch(e => { err('Fatal: ' + e.message); process.exit(1); });
