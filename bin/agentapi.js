#!/usr/bin/env node
/* AgentAPI 的本机 CLI:只负责起停控制台;网关由控制台托管层按需拉起。 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'web', 'server.js');
const DATA_DIR = process.env.AGENT_API_HOME || path.join(os.homedir(), '.agentapi');
const PORT = Number(process.env.AGENTAPI_WEB_PORT) || 20800;
const PID_FILE = path.join(DATA_DIR, 'web.pid');
const LOG_FILE = path.join(DATA_DIR, 'web.log');
const URL = `http://localhost:${PORT}/agentapi.html`;
const IS_WIN = process.platform === 'win32';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const say = s => process.stdout.write(s + '\n');

function request(pathname, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, timeout: 1500 }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(d) }); }
        catch { resolve({ status: res.statusCode, json: null }); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}

async function running() {
  try { const r = await request('/api/services/agent-api'); return r.status === 200; } catch { return false; }
}

function lsofPid() {
  return new Promise(resolve => {
    if (IS_WIN) {
      execFile('netstat', ['-ano'], { timeout: 5000, windowsHide: true }, (e, out) => {
        if (e) return resolve(null);
        for (const line of String(out).split(/\r?\n/)) {
          if (!/(LISTENING|LISTEN)/.test(line) || !line.includes(':' + PORT)) continue;
          const cols = line.trim().split(/\s+/);
          const pid = Number(cols[cols.length - 1]);
          if (Number.isInteger(pid) && pid > 0) return resolve(pid);
        }
        resolve(null);
      });
      return;
    }
    execFile('lsof', ['-nP', `-iTCP:${PORT}`, '-sTCP:LISTEN', '-t'], { timeout: 3000 }, (e, out) => {
      if (e) return resolve(null);
      resolve(Number(String(out).split('\n').map(s => s.trim()).find(Boolean)) || null);
    });
  });
}

async function start() {
  if (await running()) { say(`= AgentAPI 已经在跑:${URL}`); return; }
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(LOG_FILE, 'a', 0o600);
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: Object.assign({}, process.env, { AGENT_API_HOME: DATA_DIR, AGENTAPI_WEB_PORT: String(PORT) }),
  });
  child.unref();
  try { fs.writeFileSync(PID_FILE, String(child.pid) + '\n', { mode: 0o600 }); } catch {}
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    if (await running()) {
      say(`✓ AgentAPI 已起:${URL}`);
      say(`  · 数据目录:${DATA_DIR}`);
      say(`  · 日志:${LOG_FILE}`);
      return;
    }
  }
  say(`? 控制台进程已起(pid ${child.pid}),但 ${PORT} 口还没就绪`);
  say(`  · 看日志:${LOG_FILE}`);
}

async function stop() {
  let pid = null;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || null; } catch {}
  if (!pid) pid = await lsofPid();
  if (!pid) { say('= AgentAPI 没在跑'); return; }
  try { process.kill(pid, 'SIGTERM'); } catch (e) {
    if (e.code === 'ESRCH') { say('= AgentAPI 没在跑'); return; }
    throw e;
  }
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    try { process.kill(pid, 0); } catch { say('✓ AgentAPI 已停'); return; }
  }
  if (IS_WIN) {
    await new Promise(resolve => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, () => resolve()));
    await sleep(250);
    try { process.kill(pid, 0); } catch { say('✓ AgentAPI 已停'); return; }
  }
  say(`? pid ${pid} 还没退;可稍后重试或手动结束`);
}

async function status() {
  try {
    const r = await request('/api/services/agent-api');
    const s = r.json && r.json.service;
    if (s) {
      say(`AgentAPI:${s.running ? '运行中' : '已停止'}  ${s.owner || '-'}  pid ${s.pid || '-'}`);
      say(`  控制台:${URL}`);
      say(`  网关端口:${s.port || '-'}`);
      return;
    }
  } catch {}
  say('AgentAPI:控制台未运行');
}

function open() {
  if (IS_WIN) {
    const child = spawn('cmd.exe', ['/c', 'start', '', URL], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return;
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd, [URL], { detached: true, stdio: 'ignore' });
  child.unref();
}

(async () => {
  const cmd = process.argv[2] || 'status';
  try {
    if (cmd === 'start') await start();
    else if (cmd === 'stop') await stop();
    else if (cmd === 'restart') { await stop(); await start(); }
    else if (cmd === 'status') await status();
    else if (cmd === 'open') { await start(); open(); }
    else {
      say('用法: agentapi start|stop|restart|status|open');
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(String((e && e.message) || e));
    process.exitCode = 1;
  }
})();
