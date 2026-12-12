// 网关侧留痕:记我们拦下什么,与 preload 的 kiro-unmatched.log(漏了什么)合起来才回答"到底出去过什么"。
// preload 看不见 body,所以搜索词只有网关拿得到;转发结果是 200 还是 503 也只有网关知道。
// 绝不记 header/body 原文:转发请求带完整 SigV4 签名,打进去等于把凭据写进日志;只记谁/去哪/什么操作/结果。
// 文件 egress.log,JSONL,0600,与 config.json 同目录。
const fs = require('fs');
const path = require('path');

const config = require('../config');
const log = require('../guard/log');

const FILE = path.join(config.DIR, 'egress.log');
// 路径必须与 kiro/run.js 那行一致,否则页面读空文件、另一个文件却在涨。
const UNMATCHED = path.join(config.DIR, 'kiro-unmatched.log');

// 超了留尾部 1MiB;有损,所以截断必须记一行,否则"留痕里没有"重新变得不可信。
const CAP = 2 * 1024 * 1024;
const KEEP = 1024 * 1024;

// 只有机器按节拍重复的三档去重(local/discard/bypass):activity 每 3 秒一条,不去重会埋没真正外发的那条。其余一律每次落盘。
// IDE 推理请求 key 逐字相同,去重会让"刚发一句却没新行"被误读成请求没到(实测撞过,差点去查不存在的环境变量问题)。
// 新档默认可见,要隐身须显式进名单;宁可吵,也不能自己消失。chat/held/forward 每次算数,去重会把"搜了三次"抹成一次。
const REPEATS = new Set(['local', 'discard', 'bypass']);
const seen = new Set();

let ready = false;

function ensure() {
  if (ready) return;
  config.ensureDir();
  // flag 'a' 不存在就建;建完再 chmod,上一版建出的文件可能是 0644,不能因为已存在就放着。
  try { fs.writeFileSync(FILE, '', { mode: 0o600, flag: 'a' }); } catch { /* 只读盘/无权限 → 下面 append 会再失败一次,同样吞掉 */ }
  try { fs.chmodSync(FILE, 0o600); } catch { /* 不是我们建的就改不动,不必吵 */ }
  ready = true;
}

// ev 字段:act 处置,face 口(ide/crew,不写=CLI),method/host/path/target 请求,q 搜索词(仅 forward),qk/qkeys 键名,st/ms 结果;一律吞掉错误,留痕不该影响转发。
function note(ev) {
  try {
    if (REPEATS.has(ev.act)) {
      // 去重键必须带 target 与 face:否则同一口上第二个操作被当重复吃掉,两个口各一条相同 discard 也会吃掉第二条。
      const key = `${ev.act} ${ev.method} ${ev.host} ${ev.path} ${ev.target || ''} ${ev.face || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    ensure();
    fs.appendFileSync(FILE, JSON.stringify(Object.assign({ t: new Date().toISOString() }, ev)) + '\n');
  } catch { /* 见上 */ }
}

// 坏行原样带出 {raw}:读不懂的行本身就是格式漂移的证据。
function tail(n) {
  let text;
  try { text = fs.readFileSync(FILE, 'utf8'); } catch { return []; }
  const lines = text.split('\n').filter(Boolean);
  return lines.slice(-n).map(s => {
    try { return JSON.parse(s); } catch { return { raw: s }; }
  });
}

// preload 那份是给人读的文本(带 HIT/PASS/MISS),原样带出,不解析。
function unmatched(n) {
  try { return fs.readFileSync(UNMATCHED, 'utf8').split('\n').filter(Boolean).slice(-n); }
  catch { return []; }
}

// 放启动时而非定时器:多一个后台定时器就多一处"它还在跑吗"的疑问,而这件事只在文件太大时需要。
function trim() {
  let st;
  try { st = fs.statSync(FILE); } catch { return; }
  if (st.size <= CAP) return;
  let text;
  try { text = fs.readFileSync(FILE, 'utf8'); } catch { return; }
  const kept = text.slice(-KEEP);
  // 从第一个换行之后开始留,否则头部是切断的 JSON,读出来是坏行。
  const cut = kept.indexOf('\n');
  const body = cut < 0 ? '' : kept.slice(cut + 1);
  const dropped = st.size - Buffer.byteLength(body);
  try {
    fs.writeFileSync(FILE, body, { mode: 0o600 });
    // 截断有损,必须留一行,否则"留痕里没有"重新变得不可信。
    log.info(`留痕已截断:丢弃最早 ${dropped} 字节(上限 ${CAP});要完整清单请先把文件挪走再跑`);
  } catch { /* 写不进去就维持原样,下次启动再试 */ }
}

module.exports = { FILE, UNMATCHED, note, tail, unmatched, trim };
