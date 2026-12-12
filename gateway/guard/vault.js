// 钥匙串(只写不读):密钥只进 macOS Keychain 不出明文;经 stdin 写入而非 argv,ps 里看不到;不用 script 包伪终端,无 TTY 时 tcgetattr 会失败。
const { spawn, execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./log');

const SERVICE = process.env.AGENT_API_KEYCHAIN_SERVICE || 'agentapi';
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const DATA_DIR = process.env.AGENT_API_HOME || path.join(os.homedir(), '.agentapi');
const WIN_FILE = path.join(DATA_DIR, 'secrets.dpapi.json');

function winRead() {
  try { const v = JSON.parse(fs.readFileSync(WIN_FILE, 'utf8')); return v && typeof v === 'object' ? v : {}; }
  catch { return {}; }
}
function winWrite(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const tmp = WIN_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(map) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, WIN_FILE);
}
function winKey(account) { return SERVICE + ':' + account; }
function winProtect(secret) {
  const script = 'Add-Type -AssemblyName System.Security; $p=[Console]::In.ReadToEnd(); $b=[Text.Encoding]::UTF8.GetBytes($p); $e=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($e)';
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: secret, encoding: 'utf8', windowsHide: true });
}
function winUnprotect(b64) {
  const script = 'Add-Type -AssemblyName System.Security; $x=[Console]::In.ReadToEnd().Trim(); $e=[Convert]::FromBase64String($x); $b=[Security.Cryptography.ProtectedData]::Unprotect($e,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Text.Encoding]::UTF8.GetString($b)';
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: b64, encoding: 'utf8', windowsHide: true });
}

function accountOf(cfg) {
  return (cfg && cfg.keyAccount) || 'default';
}

/* 写(新增或更新) */
function put(account, secret) {
  return new Promise(resolve => {
    if (!secret || secret.length < 8) return resolve({ ok: false, error: '密钥太短' });
    if (/[\r\n]/.test(secret)) return resolve({ ok: false, error: '密钥不能包含换行' });
    if (IS_WIN) {
      const r = winProtect(secret);
      if (r.status !== 0 || !String(r.stdout || '').trim()) {
        return resolve({ ok: false, error: 'DPAPI 加密失败: ' + String(r.stderr || '').trim().slice(0, 200) });
      }
      try {
        const map = winRead();
        map[winKey(account)] = String(r.stdout).trim();
        winWrite(map);
        log.info(`钥匙已写入 Windows 凭据存储(账号 ${account})`);
        resolve({ ok: true });
      } catch (e) { resolve({ ok: false, error: String(e.message || e) }); }
      return;
    }
    if (!IS_MAC) return resolve({ ok: false, error: '仅支持 macOS / Windows 钥匙串' });
    const child = spawn('security',
      ['add-generic-password', '-a', account, '-s', SERVICE, '-U', '-w'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('error', e => resolve({ ok: false, error: e.message }));
    child.on('close', code => {
      const clean = out.replace(secret, '«key»');
      if (code === 0) {
        log.info(`钥匙已写入钥匙串(账号 ${account})`);
        resolve({ ok: true });
      } else {
        resolve({ ok: false, error: `security 退出码 ${code}: ${clean.trim().slice(-200)}` });
      }
    });
    // security 不带 -w 的值时自己提示两遍(输入 + 复核),都从 stdin 喂
    child.stdin.write(secret + '\n' + secret + '\n');
    child.stdin.end();
  });
}

/* 是否存在(不带 -w,不会读出明文) */
function has(account) {
  if (IS_WIN) return !!winRead()[winKey(account)];
  if (!IS_MAC) return false;
  try {
    execFileSync('security', ['find-generic-password', '-a', account, '-s', SERVICE],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch { return false; }
}

/* 内部取用:只有网关发请求时调用,结果不进日志、不进响应 */
function get(account) {
  if (IS_WIN) {
    const b64 = winRead()[winKey(account)];
    if (!b64) return null;
    const r = winUnprotect(b64);
    if (r.status !== 0) return null;
    const v = String(r.stdout || '').replace(/\r?\n$/, '');
    if (!v) return null;
    log.registerSecret(v);
    return v;
  }
  if (!IS_MAC) return null;
  try {
    const v = execFileSync('security', ['find-generic-password', '-a', account, '-s', SERVICE, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!v) return null;
    log.registerSecret(v);
    return v;
  } catch { return null; }
}

function del(account) {
  if (IS_WIN) {
    const map = winRead();
    if (!map[winKey(account)]) return { ok: false, error: '删除失败(可能本就不存在)' };
    delete map[winKey(account)];
    winWrite(map);
    return { ok: true };
  }
  if (!IS_MAC) return { ok: false, error: '仅支持 macOS / Windows 钥匙串' };
  try {
    execFileSync('security', ['delete-generic-password', '-a', account, '-s', SERVICE],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    return { ok: true };
  } catch { return { ok: false, error: '删除失败(可能本就不存在)' }; }
}

module.exports = { SERVICE, accountOf, put, has, get, del };
