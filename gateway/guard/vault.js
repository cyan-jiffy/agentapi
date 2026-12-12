// 钥匙串(只写不读):密钥只进 macOS Keychain 不出明文;经 stdin 写入而非 argv,ps 里看不到;不用 script 包伪终端,无 TTY 时 tcgetattr 会失败。
const { spawn, execFileSync } = require('child_process');
const log = require('./log');

const SERVICE = process.env.AGENT_API_KEYCHAIN_SERVICE || 'agentapi';
const IS_MAC = process.platform === 'darwin';

function accountOf(cfg) {
  return (cfg && cfg.keyAccount) || 'default';
}

/* 写(新增或更新) */
function put(account, secret) {
  return new Promise(resolve => {
    if (!IS_MAC) return resolve({ ok: false, error: '仅支持 macOS 钥匙串' });
    if (!secret || secret.length < 8) return resolve({ ok: false, error: '密钥太短' });
    // 密钥含换行会让 stdin 的两遍输入错位,security 会安静记下被截断的密钥(退出码仍 0),之后全部 401,所以当场拒绝。
    if (/[\r\n]/.test(secret)) return resolve({ ok: false, error: '密钥不能包含换行' });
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
  if (!IS_MAC) return false;
  try {
    execFileSync('security', ['find-generic-password', '-a', account, '-s', SERVICE],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch { return false; }
}

/* 内部取用:只有网关发请求时调用,结果不进日志、不进响应 */
function get(account) {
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
  if (!IS_MAC) return { ok: false, error: '仅支持 macOS 钥匙串' };
  try {
    execFileSync('security', ['delete-generic-password', '-a', account, '-s', SERVICE],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    return { ok: true };
  } catch { return { ok: false, error: '删除失败(可能本就不存在)' }; }
}

module.exports = { SERVICE, accountOf, put, has, get, del };
