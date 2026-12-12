const { spawn, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'gateway', 'server.js');
const DATA_DIR = process.env.AGENT_API_HOME || path.join(os.homedir(), '.agentapi');
const PORT_FALLBACK = 20900;
const LOG_CAP = 600;
const PROBE_MS = 700;
const KILL_GRACE_MS = 3000;
const IS_WIN = process.platform === 'win32';

const PROCS = { child: null, startedAt: null, exitCode: null, signal: null, log: [] };

function gatewayPort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));
    return Number(cfg.port) || PORT_FALLBACK;
  } catch { return PORT_FALLBACK; }
}
function tokenFile() { return path.join(DATA_DIR, 'ctl.token'); }

function logLine(s) {
  for (const raw of String(s || '').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line) continue;
    PROCS.log.push(line);
    if (PROCS.log.length > LOG_CAP) PROCS.log.splice(0, PROCS.log.length - LOG_CAP);
  }
}

function probeTcp(port) {
  return new Promise(resolve => {
    if (!port) return resolve(false);
    const s = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = v => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(PROBE_MS);
    s.once('connect', () => fin(true));
    s.once('timeout', () => fin(false));
    s.once('error', () => fin(false));
  });
}

function probeHealth(port) {
  return new Promise(resolve => {
    if (!port) return resolve(false);
    const req = http.get({ host: '127.0.0.1', port, path: '/__ctl/health', timeout: PROBE_MS }, res => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 400);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function netstatPid(port) {
  return new Promise(resolve => {
    if (!port) return resolve(null);
    execFile('netstat', ['-ano'], { timeout: 5000, windowsHide: true }, (e, out) => {
      if (e) return resolve(null);
      const lines = String(out).split(/\r?\n/);
      for (const line of lines) {
        if (!/(LISTENING|LISTEN)/.test(line)) continue;
        if (!line.includes(':' + port)) continue;
        const cols = line.trim().split(/\s+/);
        const pid = Number(cols[cols.length - 1]);
        if (Number.isInteger(pid) && pid > 0) return resolve(pid);
      }
      resolve(null);
    });
  });
}

function lsofPid(port) {
  if (IS_WIN) return netstatPid(port);
  return new Promise(resolve => {
    if (!port) return resolve(null);
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeout: 3000 }, (e, out) => {
      if (e) return resolve(null);
      const pid = String(out).split('\n').map(s => Number(s.trim())).find(n => Number.isInteger(n) && n > 0);
      resolve(pid || null);
    });
  });
}

function psCommand(pid) {
  if (IS_WIN) {
    return new Promise(resolve => {
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}").CommandLine`;
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 5000, windowsHide: true }, (e, out) => {
        resolve(e ? '' : String(out).trim());
      });
    });
  }
  return new Promise(resolve => {
    execFile('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 3000 }, (e, out) => {
      resolve(e ? '' : String(out).trim());
    });
  });
}

async function externalInfo(port) {
  const pid = await lsofPid(port);
  if (!pid) return { pid: null, why: `端口 ${port} 上没有可识别的监听进程` };
  const cmd = await psCommand(pid);
  const marker = path.join('gateway', 'server.js');
  const markerWin = marker.replace(/\//g, '\\');
  if (cmd && !cmd.includes(marker) && !cmd.includes(markerWin)) {
    return { pid: null, why: `端口 ${port} 被别的进程占着:${cmd.slice(0, 120)}` };
  }
  return { pid, cmd };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function stopPid(pid) {
  try { process.kill(pid, 'SIGTERM'); } catch (e) {
    if (e.code === 'ESRCH') return { ok: true, pid, owner: 'external', already: true };
    return { ok: false, error: `发信号失败:${e.message}` };
  }
  const t0 = Date.now();
  while (Date.now() - t0 < KILL_GRACE_MS) {
    await sleep(120);
    if (!pidAlive(pid)) return { ok: true, pid, owner: 'external' };
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
  if (IS_WIN && pidAlive(pid)) {
    await new Promise(resolve => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, () => resolve()));
  }
  await sleep(250);
  return pidAlive(pid) ? { ok: false, error: `pid ${pid} 在强杀后仍活着` } : { ok: true, pid, owner: 'external', killed: 'SIGKILL' };
}

function status() {
  const port = gatewayPort();
  return probeHealth(port).then(async up => {
    const pid = PROCS.child ? PROCS.child.pid : up ? await lsofPid(port) : null;
    return {
      name: 'agent-api', label: 'AgentAPI 本地网关', port,
      running: up || !!PROCS.child,
      owner: PROCS.child ? 'supervised' : up ? 'external' : null,
      pid,
      startedAt: PROCS.startedAt,
      exitCode: PROCS.exitCode,
      signal: PROCS.signal,
      logCap: LOG_CAP,
    };
  });
}

async function start() {
  const port = gatewayPort();
  if (PROCS.child) return { ok: true, pid: PROCS.child.pid, owner: 'supervised', already: true };
  if (await probeHealth(port)) {
    const ext = await externalInfo(port);
    return { ok: true, pid: ext.pid, owner: 'external', already: true, warning: ext.pid ? null : ext.why };
  }
  const env = Object.assign({}, process.env, {
    AGENT_API_HOME: DATA_DIR,
    AGENT_API_PORT: String(port),
  });
  PROCS.startedAt = Date.now();
  PROCS.exitCode = null;
  PROCS.signal = null;
  let child;
  try {
    child = spawn(process.execPath, [ENTRY], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    logLine('[spawn 失败] ' + e.message);
    return { ok: false, error: 'spawn 失败: ' + e.message };
  }
  PROCS.child = child;
  logLine(`[托管] node gateway/server.js (pid ${child.pid}, ${DATA_DIR})`);
  child.stdout.on('data', d => logLine(d));
  child.stderr.on('data', d => logLine(d));
  child.on('error', e => logLine('[error] ' + e.message));
  child.on('exit', (code, signal) => {
    PROCS.child = null;
    PROCS.exitCode = code;
    PROCS.signal = signal;
    logLine(`[退出] code=${code} signal=${signal || '-'}`);
  });
  return { ok: true, pid: child.pid, owner: 'supervised', already: false };
}

async function stop() {
  const port = gatewayPort();
  if (!PROCS.child) {
    if (!(await probeHealth(port))) return { ok: false, error: '未在运行' };
    const ext = await externalInfo(port);
    if (!ext.pid) return { ok: false, error: '定位不到监听进程:' + ext.why };
    return stopPid(ext.pid);
  }
  const child = PROCS.child;
  const gone = child.exitCode !== null || child.signalCode !== null;
  const dead = gone ? Promise.resolve() : new Promise(res => child.once('exit', res));
  if (!gone) child.kill('SIGTERM');
  const timer = gone ? null : setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, KILL_GRACE_MS);
  await dead;
  if (timer) clearTimeout(timer);
  return { ok: true, owner: 'supervised' };
}

async function restart() {
  if (PROCS.child || await probeHealth(gatewayPort())) {
    const r = await stop();
    if (!r.ok) return r;
  }
  return start();
}

function token() {
  try {
    const t = fs.readFileSync(tokenFile(), 'utf8').trim();
    if (t) return t;
  } catch { /* 未生成 */ }
  /* 网关第一次被控制面问到时才生成口令;页面可能比那更早来取,这里代它生成一次。 */
  const prev = process.env.AGENT_API_HOME;
  process.env.AGENT_API_HOME = DATA_DIR;
  try {
    const cfg = require(path.join(ROOT, 'gateway', 'config'));
    return cfg.ctlToken();
  } catch { return ''; }
  finally {
    if (prev === undefined) delete process.env.AGENT_API_HOME;
    else process.env.AGENT_API_HOME = prev;
  }
}
function logs(n = 200) { return PROCS.log.slice(-Math.min(Number(n) || 200, LOG_CAP)); }

module.exports = { DATA_DIR, gatewayPort, status, start, stop, restart, token, logs, probeHealth, probeTcp };
