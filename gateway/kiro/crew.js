#!/usr/bin/env node
// Crew 面的开关(--on/--off/--status):Crew 自己 spawn kiro-cli acp,敲漏 KIRO_KAS_SERVER_PATH 会照常直连、花 Kiro 额度且看不出来。
// 官方注入点 KIROCREW_KIRO_BIN 的值原样当 argv[0](必须绝对路径);.env 指向一个壳,壳 exec crew-shim.js,只对 acp 那条取票→自检→注入,其余透传。
// .env 放壳而非替身:shebang 靠 PATH 找 node,而 Crew GUI 的 PATH 未必有(实测 exit 127),壳写死 node 绝对路径。
// .env 是凭据文件:只做可证明的追加,除我们那行外逐字节不变,先备份一次,不打印内容。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const cfgMod = require('../config');
const bridge = require('./bridge');
const run = require('./run');
const shim = require('./crew-shim');
const { line } = require('./fmt');

const SHIM = path.join(__dirname, 'crew-shim.js');
const ENTRY = path.join(cfgMod.DIR, 'crew-entry.sh');

// 不写死 ~/.kiro/crew:KIROCREW_HOME 是 Crew 官方覆盖点且桌面版自己会设;写死会把行写进别处,症状是"配好了却没生效"。
// 合法性照抄 _valid_override_home:解析后不是根、/usr、/System、/etc(/private/etc 也拒);不合法时 Crew 静默退回默认,我们照做。
// 用词法 resolve:Python 的 resolve() 会把 /etc 变 /private/etc,两种拼法都拒,结果等价且不怕路径不存在。
const UNSAFE_HOME = ['usr', 'System', 'etc'];

function unsafeHome(p) {
  const parts = path.resolve(p).split('/');
  if (parts[1] === '' && parts.length <= 2) return true;   // `/`
  if (UNSAFE_HOME.includes(parts[1])) return true;         // /usr /System /etc
  return parts[1] === 'private' && parts[2] === 'etc';     // /private/etc
}

function crewHome() {
  const fallback = path.join(os.homedir(), '.kiro', 'crew');
  const raw = String(process.env.KIROCREW_HOME || '').trim();
  if (!raw) return fallback;
  // ~ 由我们把关(Python 的 expanduser 做同一件事)。
  const p = path.resolve(raw.replace(/^~(?=\/|$)/, os.homedir()));
  return unsafeHome(p) ? fallback : p;
}

const CREW_DIR = crewHome();
const ENV_FILE = path.join(CREW_DIR, '.env');
const BAK = ENV_FILE + '.agentapi.bak';
const CONFIG = path.join(CREW_DIR, 'config.json');

const KEY = 'KIROCREW_KIRO_BIN';

// 两个纯函数是唯一会改用户文件的地方,改错的症状是"Crew 起不来"或凭据读不出来;离线钉住比实机撞便宜。

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 合并/删除我们那一行(value=null 删),除目标行外一个字节都不动;重复目标行只留第一处,否则生效值取决于 Crew 解析器,看不见也报不出。
function mergeEnv(text, key, value) {
  const re = new RegExp(`^\\s*${esc(key)}\\s*=`);
  const lines = String(text).split('\n');
  // 末尾空串是换行符的产物,不摘掉会在空文件上凭空多一行。
  if (lines[lines.length - 1] === '') lines.pop();
  const nl = String(text).endsWith('\n');

  const out = [];
  let put = false;
  for (const L of lines) {
    if (!re.test(L)) { out.push(L); continue; }
    if (put) continue;
    if (value !== null) out.push(`${key}=${value}`);
    put = true;
  }
  if (!put && value !== null) out.push(`${key}=${value}`);
  if (!out.length) return '';

  // 原文没结尾换行也不凭空添;但追加了新行必须补,否则新行会粘在上一行尾巴上,Crew 读到不存在的变量名且不报错。
  return out.join('\n') + (put && !nl ? '' : '\n');
}

// 当前值,没这一行返回 null;只看第一处,和 mergeEnv 同一条口径。
function envValue(text, key) {
  const re = new RegExp(`^\\s*${esc(key)}\\s*=(.*)$`);
  for (const L of String(text).split('\n')) {
    const m = re.exec(L);
    if (m) return m[1].trim();
  }
  return null;
}

// ENOENT(文件不存在)按空文件处理;其余读错误(EPERM/EACCES/EISDIR…)一律抛出:
// 那是"读不到",不是"空的" —— 两者混为一谈,写回时就会整份覆盖这个凭据文件。
function readEnv() {
  try { return fs.readFileSync(ENV_FILE, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return '';
    const err = new Error(`读不了 ${ENV_FILE} —— ${e.message}`);
    err.code = e.code;
    throw err;
  }
}

// readEnv 的三态判定:ok:true = 读到了(空文件也算确认);ok:false = 读不到,无法确认。
// 调用方不许把 ok:false 当成"没这一行" —— EPERM 被误报成"没配"正是要修的反向结论。
function readEnvState() {
  try { return { ok: true, text: readEnv(), why: null }; }
  catch (e) { return { ok: false, text: null, why: e.message }; }
}

// 原子落盘保持原 mode:免得 Crew 正在读的中途看到半份 .env。
function writeEnv(text) {
  const mode = (() => {
    try { return fs.statSync(ENV_FILE).mode & 0o777; } catch { return 0o600; }
  })();
  const tmp = ENV_FILE + '.agentapi.tmp';
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, ENV_FILE);
}

// 备份只在第一次:第二次覆盖就把唯一的"原样"换成我们写过的版本。
function backupOnce(orig) {
  if (fs.existsSync(BAK)) return false;
  fs.writeFileSync(BAK, orig, { mode: 0o600 });
  fs.chmodSync(BAK, 0o600);
  return true;
}

// 落盘后读回确认,失败必须报 ok:false:唯一坏结局是"写失败却报成功",症状是"一切正常只是钱花在 Kiro 上"。
// expect = 落盘后应读到什么:--on 是 ENTRY,--off 是 null;两个方向共用判据,免得删除那扇门长出更弱的检查。
function commitEnv(orig, next, expect) {
  let fresh = false;
  let after;
  try {
    fresh = backupOnce(orig);
    writeEnv(next);
    after = envValue(readEnv(), KEY);
  } catch (e) {
    return { ok: false, why: e.message, fresh };
  }
  if (after !== expect) {
    return { ok: false, why: `落盘后读回的是 ${JSON.stringify(after)},期望 ${JSON.stringify(expect)}`, fresh };
  }
  return { ok: true, after, fresh };
}

// --on 的读失败一律走这里:绝不允许把"读不到"降级成空串再去写盘。
// 这是安全边界,不是提示语问题 —— commitEnv 拿空串当原文,就会把整份 .env 覆盖成一行。
function refuseUnreadable(why, extra) {
  console.log('\n  拒绝开启:读不到 .env 原文。');
  console.log(`  ${why}`);
  if (extra) console.log(`  ${extra}`);
  console.log('  --on 只做"在原文上改我们那一行",读不到原文就保证不了其余字节不变;');
  console.log('  而把空串当原文写回会**整份覆盖**这个文件,所以这里不写。');
  console.log('  这多半是读权限问题(例如沙箱保护);先解决读取,再跑 --on。');
  return 1;
}

// 路径要嵌进 sh 单引号,单引号本身也禁止;反斜杠/$/反引号在单引号里安全但一起拒,放行的代价是壳被切坏。
const UNSAFE = /['"`$\\\r\n]/;

function unsafePath(p) {
  if (UNSAFE.test(p)) return '含引号/反引号/`$`/反斜杠/换行';
  return null;
}

// 第一顺位用 kiro-cli 自己的 node(和 KAS 资产同一套机制解出),比 process.execPath 稳;当前 node 可能来自 nvm/mise,哪天收拾环境就没了。
// 不做版本判断:能不能跑由下一段的实测回答,不是猜。
function nodeFor() {
  const cands = [...bridge.kasRoots().map(r => path.join(path.dirname(r), 'node')), process.execPath];
  for (const p of cands) {
    if (!p) continue;
    try {
      if (!fs.statSync(p).isFile()) continue;
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch { /* 下一处 */ }
  }
  return null;
}

function entryText(node) {
  return `#!/bin/sh
# agent-api 的 Crew 入口 —— 由 \`node gateway/kiro/crew.js --on\` 生成,别手改。
#
# 为什么不把 crew-shim.js 直接写进 .env:它的 shebang 是 /usr/bin/env node,
# 那是靠 **PATH** 找 node 的,而 Crew 是 GUI 应用,它给子进程的 PATH 未必有 node
# (实测:PATH=/usr/bin:/bin 下起替身 = exit 127,一行都执行不到)。
# 这条链上 node 缺席的症状是「Crew 的 agent 起不来」,和病因隔着好几层。
# 写死绝对路径,把那条假设整个去掉。
#
# exec:替身**取代**这个 sh 而不是另起一层 —— 进程不翻倍,信号与退出码原样穿过,
# 而 Crew 关会话时是照着 pid 杀的。
exec '${node}' '${SHIM}' "$@"
`;
}

// 剥光环境起一次替身:同时证明壳+node 起得来、真 kiro-cli 解析得出;报的是固定三目录那条,Crew 真跑有 BUNDLED_DIR 时优先自带那份。
function probeEntry() {
  const r = spawnSync('/usr/bin/env', [
    '-i', `HOME=${os.homedir()}`, 'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
    ENTRY, shim.WHICH,
  ], { encoding: 'utf8', timeout: 20000 });

  if (r.error) return { ok: false, why: r.error.message };
  if (r.status !== 0) {
    const first = String(r.stderr || '').trim().split('\n')[0];
    return { ok: false, why: first || `退出码 ${r.status}` };
  }
  return { ok: true, cli: String(r.stdout || '').trim() };
}

// 只读 agent.acp_backend:不是 kas 时 KIRO_KAS_SERVER_PATH 是静默空转;不替用户改 Crew 配置,只报。
function backend() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); }
  catch (e) {
    return { value: null, why: e.code === 'ENOENT' ? `没有 ${CONFIG}` : `读不了 ${CONFIG}(${e.message})` };
  }
  const a = raw && raw.agent;
  return { value: a && typeof a.acp_backend === 'string' ? a.acp_backend : null, why: null };
}

function logTail(n) {
  let raw = '';
  try { raw = fs.readFileSync(shim.LOG, 'utf8'); } catch { return []; }
  const out = [];
  for (const L of raw.split('\n').filter(Boolean).slice(-n)) {
    try { out.push(JSON.parse(L)); } catch { /* 半行/写坏的一行,跳过 */ }
  }
  return out;
}

const when = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false });

async function on() {
  const cfg = cfgMod.read();
  const port = Number(process.env.AGENT_API_PORT) || cfg.port;

  // 前置 0:读不到 .env 原文就绝不开。放在最前且在任何写盘之前 —— 拒绝的路径上不留入口文件、不留备份。
  // commitEnv 的承诺是"除我们那行外逐字节不变",它拿到的必须是原文;读失败当空串写回 = 整份覆盖。
  const pre = readEnvState();
  if (!pre.ok) return refuseUnreadable(pre.why);

  // 前置 1:不满足时后面全无意义 —— v2 原生引擎不看 KIRO_KAS_SERVER_PATH,配了也是空转。
  const be = backend();
  if (be.value !== 'kas') {
    console.log('\n  拒绝开启:Crew 的 `agent.acp_backend` 不是 `kas`。');
    line('现在', be.value === null ? `—(${be.why || '这个键没写'})` : be.value);
    console.log('  此时 Crew 走的是 v2 原生引擎,`KIRO_KAS_SERVER_PATH` 是个**静默空转**的变量:');
    console.log('  注入进去了,请求照旧直连 —— 花了钱还看不出来。');
    console.log('  **我们不会替你改 Crew 的配置**(那是你的决定)。改成 `kas` 之后再来。');
    return 1;
  }

  // 前置 2:真 kiro-cli 找得到,否则被拦下的那条也起不来。
  const cli = bridge.kiroCli();
  if (!cli) {
    console.log('\n  拒绝开启:固定三目录里找不到 kiro-cli。');
    console.log('  替身要 exec 的就是它 —— 找不到的话,被拦下的那一条也起不来。');
    return 1;
  }

  // 前置 3:node 和那两条路径要能安全嵌进 sh。
  const node = nodeFor();
  if (!node) {
    console.log('\n  拒绝开启:找不到可用的 node。');
    console.log('  替身是个 node 程序,而 `.env` 指向的那个壳要把 node 的绝对路径写死。');
    return 1;
  }
  for (const p of [node, SHIM, ENTRY]) {
    const bad = unsafePath(p);
    if (bad) {
      console.log(`\n  拒绝开启:路径${bad},没法安全地嵌进入口脚本 ——\n    ${p}`);
      console.log('  Crew 那个 `.env` 是手写的解析器,不保证引号与转义,所以这里宁可不开。');
      return 1;
    }
  }
  // 入口路径是唯一写进 .env 的东西:Crew 手写解析器可能把空格当分隔符、# 当注释,读成不存在的路径;node 与替身在单引号里,空格无害。
  if (/[\s#]/.test(ENTRY)) {
    console.log(`\n  拒绝开启:入口路径含空格或 \`#\`,写进 Crew 的 .env 会被读错 ——\n    ${ENTRY}`);
    console.log('  换一个不含这些字符的 AGENT_API_HOME(或 HOME)再来。');
    return 1;
  }

  // 先写壳再测:下面那条前置测的正是这个文件起不起得来;壳在 .env 指向它前是惰性的,不会留下半个开关。
  fs.writeFileSync(ENTRY, entryText(node), { mode: 0o700 });
  fs.chmodSync(ENTRY, 0o700);

  // 前置 4 剥光环境起一次替身:Crew 是 GUI,PATH 未必有 node;这里失败只是没开成,不测就写 .env 则是 agent 起不来。
  const p = probeEntry();
  if (!p.ok) {
    console.log('\n  拒绝开启:入口脚本在**剥光环境**下起不来。');
    line('入口', ENTRY);
    line('node', node);
    console.log(`  ${p.why}`);
    console.log('  没写 `.env`。这一步拦住的是「Crew 的 agent 起不来」—— 那个症状看不出病因。');
    return 1;
  }

  // 前置 5:网关在跑且真自检过;票带 crew 名,网关据此记归属。
  let ticket;
  try {
    ticket = await run.takeTicket(port, cfgMod.ctlToken(), { for: 'crew' });
  } catch (e) {
    console.log(`\n  拒绝开启:${e.message}`);
    return 1;
  }
  try {
    await bridge.verify({ port, ticket });
  } catch (e) {
    console.log(`\n  拒绝开启:自检没过 —— ${e.message}`);
    return 1;
  }

  // 写 .env:只追加/替换我们那一行。这里再读一次,不用前面那份快照 ——
  // 上面几步可能花十几秒(探测/取票),期间原文可能被改过;读失败同样拒绝,绝不拿旧快照或空串覆盖。
  const cur = readEnvState();
  if (!cur.ok) return refuseUnreadable(cur.why, '没有写回,也没有备份 —— 别以为开了。');
  const orig = cur.text;
  const next = mergeEnv(orig, KEY, ENTRY);
  if (next === orig) {
    console.log(`\n  已经是开着的:${KEY} 指的正是这个入口。`);
    console.log(`  ${ENTRY}`);
    console.log('  没动文件。要生效仍以"重启 Crew"为准(见下)。');
  } else {
    const added = envValue(orig, KEY) === null;
    const linesBefore = orig.split('\n').filter(Boolean).length;
    const linesAfter = next.split('\n').filter(Boolean).length;
    // 报什么由 commitEnv 的结论决定,这是唯一通向"已开启"的路。
    const r = commitEnv(orig, next, ENTRY);
    if (!r.ok) {
      console.log(`\n  写 ${ENV_FILE} 失败:${r.why}`);
      console.log('  **没有改成** —— 别以为开了。');
      if (r.fresh) console.log(`  原文已备份在 ${BAK},可以直接用它还原。`);
      return 1;
    }
    line(added ? '已开启' : '已更新', ENTRY);
    line('文件', `${ENV_FILE} —— ${added ? '新增 1 行' : '原地替换 1 行'},共 ${linesBefore} → ${linesAfter} 行`);
    line('备份', r.fresh ? `${BAK}(本次新建,0600)` : `${BAK}(已存在,没覆盖)`);
  }

  console.log(`\n  下一步:**重启 Crew 一次**。`);
  console.log('  `.env` 是 Crew **启动时读一次**的(而且是 setdefault,不覆盖已有环境变量),');
  console.log('  所以改完不重启,它手里还是旧的 —— 这个状态**没有任何症状**,别凭感觉判断。');
  console.log('  重启之后**每个新会话**都走网关,不必逐会话重启。');
  console.log(`\n  验证跑通了没有,看这行是不是在涨:${shim.LOG}`);

  console.log('\n  ⚠ 两点要知道:');
  console.log('    1. 网关不在跑的时候,**Crew 的 agent 会起不来** —— 替身自检不过就拒绝启动。');
  console.log('       这是有意的:桥没装上的失败形态是"一切正常、钱花在 Kiro 上",事后看不出来。');
  console.log('       要交还给官方直连:`node kiro/crew.js --off`,然后重启 Crew。');
  console.log('    2. 会话行为有一处变化:替身递给引擎的是**和 CLI 面同一套** bridge.env(),');
  console.log('       包括那四个 KIRO_DISABLE_*(会话标题、recap、特性配置上报、遥测)。');
  console.log('       也就是说 Crew 的会话会**和 CLI 一样**少掉那两个"偷偷发的模型调用"。');
  return 0;
}

function off() {
  const orig = readEnv();
  const next = mergeEnv(orig, KEY, null);
  if (next === orig) {
    console.log(`\n  本来就没开:${ENV_FILE} 里没有 ${KEY} 这一行。`);
    return 0;
  }
  const r = commitEnv(orig, next, null);
  if (!r.ok) {
    console.log(`\n  删 ${ENV_FILE} 里那一行失败:${r.why}`);
    console.log('  **没有改成** —— 别以为交了。');
    if (r.fresh) console.log(`  原文已备份在 ${BAK},可以直接用它还原。`);
    return 1;
  }
  console.log(`\n  已交还:${ENV_FILE} 里删掉了 ${KEY} 那一行(其余逐字节没动)。`);
  if (r.fresh) console.log(`  原件备份在 ${BAK}。`);
  console.log('  同样要**重启 Crew 一次**才生效;在那之前它手里的还是我们那个入口。');
  return 0;
}

async function status() {
  const be = backend();

  console.log('\n  ── .env ──');
  // 三态:读到这一行 / 确认没有 / 读不到。第三种绝不能折成"没有" ——
  // EPERM/EACCES 这类读权限错误(例如沙箱保护)会被误报成"没配",结论正好相反。
  const env = readEnvState();
  const v = env.ok ? envValue(env.text, KEY) : null;
  line('文件', ENV_FILE);
  if (!env.ok) {
    line('我们那一行', '—(读不到,无法确认)');
    console.log(`  ${env.why}`);
  } else if (v === null) {
    line('我们那一行', '—(确认没有这一行)');
  } else if (v === ENTRY) {
    line('我们那一行', `${ENTRY} ✓(就是当前这个入口)`);
  } else {
    line('我们那一行', `${v} ← 不是当前入口(当前是 ${ENTRY})`);
  }
  // backend 行放在值前面:不是 kas 的话 .env 配得再对也是空转。
  line('acp_backend', be.value === 'kas' ? 'kas ✓' : `${be.value === null ? '—' : be.value} ← 不是 kas,替身是空转的(${be.why || '这个键没写'})`);

  console.log('\n  ── 替身 ──');
  const on = fs.existsSync(ENTRY);
  line('入口', on ? ENTRY : `${ENTRY} —(还没有,跑 --on 才会生成)`);
  if (on) {
    const p = probeEntry();
    line('剥环境启动', p.ok ? '起得来 ✓(PATH 只有 /usr/bin:/bin)' : `起不来 —— ${p.why}`);
    if (p.ok) {
      line('解析真 CLI', p.cli);
      console.log('                 ↑ 按固定三目录解析。Crew 真跑时会设');
      console.log('                   KIROCREW_BUNDLED_KIRO_DIR,那条优先级更高(它自带那份)。');
    }
  }

  // 看最后几条:回答"最近几次会话从我们这儿过了没有",不是历史总量。
  const N = 200;
  const evs = logTail(N);
  console.log(`\n  ── 留痕(最后 ${N} 条)──`);
  if (!evs.length) {
    console.log(`  一条都没有(${shim.LOG})。`);
    console.log('  替身是每次 `acp` 启动写一行 —— 一条都没有 = **它从来没被叫起来过**。');
  } else {
    for (const e of evs.slice(-5)) {
      line(e.ok ? '起' : '拒', `${when(Date.parse(e.t))}${e.ok ? `  端口 ${e.port}  argv: ${e.argv || '(空)'}` : `  ${e.why}`}`);
    }
    const denied = evs.filter(e => !e.ok).length;
    if (denied) console.log(`\n  最后 ${evs.length} 条里 ${denied} 条是被拒的(原因见上)。`);
  }

  // 这条是"改了 .env 没重启"半开状态的探测器:该状态没有症状,只能靠写入时间 vs 替身启动时间说清。
  console.log('\n  ── 生效 ──');
  if (!env.ok) {
    // 读不到时不下任何结论:既不说"开着",也不说"直连"。让用户用留痕自行确认。
    const lastOk = [...evs].reverse().find(e => e.ok);
    let envMtime = 0;
    try { envMtime = fs.statSync(ENV_FILE).mtimeMs; } catch { /* 连 stat 都不给时只报留痕时间 */ }
    console.log('  **无法确认** —— `.env` 读不到,现在既不能确认开着,也不能确认走官方直连。');
    console.log('  这是读权限问题(例如沙箱保护挡住了读取),**不是"没配"**。');
    console.log(`  要自己核实是否生效,看 ${shim.LOG} 的最近成功记录(ok:true):`);
    if (!lastOk) {
      console.log(`  最后 ${N} 条里没有 ok:true —— 至少这段时间替身没跑成功过。`);
    } else {
      console.log(`  最近一条成功在 ${when(Date.parse(lastOk.t))} —— 它说明替身当时真的跑过。`);
      if (envMtime) {
        console.log(`  \`.env\` 的改动时间是 ${when(envMtime)}:成功记录更晚 = 新配置已跑过;更早 = Crew 还没重启。`);
      } else {
        console.log('  把它的时间和你最近一次改 `.env` 的时间比一比:更晚 = 新配置已跑过;更早 = Crew 还没重启。');
      }
    }
    console.log('  先解决读取权限,再跑 --status;在那之前跑 --on 也会被拒绝(不会写文件),别盲目跑。');
    return 0;
  }
  if (v === null) {
    console.log('  `.env` 里确认没有我们那一行 —— Crew 现在走的是官方直连。要接管就跑 --on。');
    return 0;
  }
  if (v !== ENTRY) {
    console.log(`  \`.env\` 里有 ${KEY},但值是 ${v},不是当前入口。`);
    console.log('  不能据此判断走官方直连 —— 若是旧入口,替身可能仍在中间。');
    console.log('  跑 --on 把这一行更新成当前入口,再重启 Crew。');
    return 0;
  }
  let mtime = 0;
  try { mtime = fs.statSync(ENV_FILE).mtimeMs; } catch { /* 刚读过,不至于;0 当作未知 */ }
  const last = evs.length ? Date.parse(evs[evs.length - 1].t) : 0;
  line('.env 改动时间', when(mtime));
  line('最近一次替身启动', last ? when(last) : '—(从来没有)');
  if (!last) {
    console.log('\n  `.env` 指着我们,但替身**从来没被叫起来过** —— Crew 还没重启,现在照旧直连。');
  } else if (last < mtime) {
    console.log('\n  `.env` 是在最近一次替身启动**之后**改的 —— Crew 还没重启,手里还是旧的。');
  } else {
    console.log('\n  替身在 `.env` 改动之后跑过 ✓ —— Crew 读到的是新配置。');
  }
  return 0;
}

function usage() {
  console.log(`
  node gateway/kiro/crew.js --on | --off | --status

    --on      让 Crew 的会话走本网关。做法是把 ~/.kiro/crew/.env 里的
              KIROCREW_KIRO_BIN 指向一个入口脚本(crew-shim.js 的壳),
              它只对 \`acp\` 那一条:取票 → 自检 → 注入改写 → 起真 kiro-cli。
              会先验证五条前置,**一条不过就不写**。写完**要重启 Crew 一次**。
    --off     删掉那一行,交还官方直连。同样要重启 Crew。
    --status  现状:.env、Crew 的 acp_backend、替身起不起得来、留痕里有没有
              真的从我们这儿过、以及"改了没重启"这个半开状态。
`);
}

async function main() {
  const cmd = process.argv[2];
  try {
    if (cmd === '--on') return await on();
    if (cmd === '--off') return off();
    if (cmd === '--status') return await status();
    usage();
    return cmd ? 2 : 0;
  } catch (e) {
    console.error(`\n  出错:${e.message}`);
    return 1;
  }
}

module.exports = {
  KEY, ENV_FILE, BAK, CONFIG, ENTRY, SHIM, CREW_DIR,
  mergeEnv, envValue, entryText, nodeFor, backend,
  crewHome, unsafeHome, commitEnv, readEnv, readEnvState, writeEnv, backupOnce,
};

// 只有直接跑才执行;测试要 import 纯函数,mergeEnv 改的是凭据文件,值得离线钉死。
if (require.main === module) main().then(c => { process.exitCode = c; });
