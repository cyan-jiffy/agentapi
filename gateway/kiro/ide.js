// IDE 面端点接管:IDE 引擎嵌在扩展宿主里、没有子进程可劫持,唯一口子是把 krsEndpoints/cpsEndpoints 指走;改完必须重载窗口,值只在模块初始化时读一次。
// region 是精确匹配,匹配不上悄悄回落官方端点,所以两个 region 都写;指了端点也不等于拦住 app.kiro.dev 与遥测,它们仍直连。
// 网关不在跑 = IDE 的 AI 挂(固有代价,--off 必须好使);不需要装扩展,改 settings.json + 重载即可。
// 前置检查不是走过场:没证明口上应答的是我们就写设置,等于写一个连不上的地址,症状是"AI 突然不会说话了"。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const config = require('../config');
const routes = require('./routes');
const egress = require('./egress');
const { line } = require('./fmt');

const KEY_KRS = 'codewhisperer.config.krsEndpoints';
const KEY_CPS = 'codewhisperer.config.cpsEndpoints';
const NEXUS_KEY = 'kiroNexus.enabled';

/* 备份后缀。`--on` 之前存一份,`--off` 改不动原文时拿它兜底。 */
const BAK = '.agentapi.bak';

// nexus 是唯一真正的对手:它抢的是这两个键,cleanupLocalEndpointsSync 会删掉带 127.0.0.1/localhost 的整条,activate 关着时还会写回空;判据取磁盘目录不取设置项。
function nexusExt() {
  const root = path.join(os.homedir(), '.kiro', 'extensions');
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return null; }
  // 按扩展 ID 前缀认、不带版本号:写死版本的话它一升级这个守卫就静默失效。
  const hit = dirs.find(d => /^nexus\.kiro-nexus-gateway/i.test(d));
  return hit || null;
}

// macOS/Linux 两个落脚点,Windows 不在本轮;不存在也返回第一个,让调用方能报出找的路径。
function settingsPath() {
  const h = os.homedir();
  const cands = [
    path.join(h, 'Library', 'Application Support', 'Kiro', 'User', 'settings.json'),
    path.join(h, '.config', 'Kiro', 'User', 'settings.json'),
  ];
  for (const p of cands) { try { fs.accessSync(p); return p; } catch { /* 下一处 */ } }
  return cands[0];
}

function readSettings() {
  const p = settingsPath();
  let text;
  try { text = fs.readFileSync(p, 'utf8'); }
  catch (e) { throw new Error(`读不到 Kiro 的设置文件 ${p}:${e.message}(Kiro 装了吗?路径对不对?)`); }
  return { path: p, text };
}

// 原子写:临时文件+rename,否则写到一半会截断用户设置文件;权限继承原文件,rename 后再 chmod(writeFileSync 的 mode 只在创建时生效)。
function writeSettings(p, text) {
  let mode = 0o600;
  try { mode = fs.statSync(p).mode & 0o777; } catch { /* 原文件不在就用 0600 */ }
  const tmp = p + '.agentapi.tmp';
  fs.writeFileSync(tmp, text, { mode });
  try { fs.chmodSync(tmp, mode); } catch { /* 改不动就算了,不至于因此不写 */ }
  fs.renameSync(tmp, p);
}

// 不用 JSON.parse 再序列化:设置是 JSONC,解析会因一条注释失败且抹掉格式;只动两个键,其余逐字节不变,认不出就抛绝不猜。

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 用 "key"\s*: 只认键名本身,不会误伤 xxxKey 之类的同后缀键。
function findKey(text, key) {
  const m = new RegExp(`"${esc(key)}"\\s*:`).exec(text);
  return m ? m.index : -1;
}

// 数层数找配对 ],并跳过字符串里的方括号;靠"第一个 ]"会被带偏,把用户设置切坏。
function matchBracket(text, start) {
  let depth = 0, inStr = false, escd = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (escd) escd = false;
      else if (c === '\\') escd = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '[') depth++;
    else if (c === ']') { depth--; if (!depth) return i; }
  }
  return -1;
}

// 插在结尾花括号之前,注释/缩进/键序一律不动;根对象非空且末项没逗号才补,不写多余尾逗号。
function insertAtRoot(text, entries) {
  const close = text.lastIndexOf('}');
  if (close < 0) throw new Error('设置文件里找不到根对象的结束花括号,没敢动它');
  const open = text.indexOf('{');
  const tail = text.slice(open + 1, close).replace(/\s+$/, '');
  // 末项没带逗号才补;我们改的是用户文件,不该顺手改他的风格。
  const sep = !tail ? '' : (tail.endsWith(',') ? '' : ',');
  const block = entries.map(([k, v]) => `\n  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',');
  return text.slice(0, close) + sep + block + '\n' + text.slice(close);
}

/* 把 entries(键 → 值)写进原文。已存在的只换值,不存在的一次性插进去。 */
function apply(text, entries) {
  const missing = [];
  let out = text;
  for (const [key, value] of entries) {
    const idx = findKey(out, key);
    if (idx < 0) { missing.push([key, value]); continue; }
    const colon = out.indexOf(':', idx);
    let v = colon + 1;
    while (v < out.length && /\s/.test(out[v])) v++;
    if (out[v] !== '[') {
      throw new Error(`设置里 ${key} 的形状不是数组(第 ${out.slice(0, v).split('\n').length} 行),我没动它 —— 请自己看一眼`);
    }
    const end = matchBracket(out, v);
    if (end < 0) throw new Error(`设置里 ${key} 的数组没有配对的 \`]\`,没敢动它`);
    out = out.slice(0, v) + JSON.stringify(value) + out.slice(end + 1);
  }
  return missing.length ? insertAtRoot(out, missing) : out;
}

// 两个 region 都写指向同一口:匹配不上是静默回落而非报错,Kiro 只有这两个 CodeWhisperer region。
function endpoints(port) {
  return [
    { region: 'us-east-1', endpoint: `http://127.0.0.1:${port}` },
    { region: 'eu-central-1', endpoint: `http://127.0.0.1:${port}` },
  ];
}

// 只探 TCP 不够:nexus 也占口,指向不是我们的端口比不改还糟;打身份探针比整份应答,判法同桥的自检。
function probe(port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: routes.IDENTITY_PATH, timeout: timeoutMs }, res => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => { d += c; });
      res.on('end', () => resolve(routes.isIdentity(d) ? 'us' : 'other'));
    });
    /* 超时和报错都归成 'down' —— 但要在报文里分开说,见 why()。 */
    req.on('timeout', () => { req.destroy(); resolve('down'); });
    req.on('error', () => resolve('down'));
  });
}

const MOUTH = { us: '是我们', other: '有人应答,但不是我们', down: '没人应答' };

function warnOff() {
  console.log('\n  ⚠ 端点指向本机之后,**网关不在跑 = IDE 的 AI 就不可用**。');
  console.log('    要交还给官方 Kiro:node gateway/kiro/ide.js --off,然后重载窗口。');
}

async function on() {
  const cfg = config.read();
  const ide = cfg.kiro.ide;
  const s = readSettings();

  // 前置 1:nexus 必须没装。原判据查 kiroNexus.enabled 是反的:nexus activationEvents 每次开窗都激活,而"关着"会走 restoreEndpoint 把两个键写回空。
  // 它把带 127.0.0.1/localhost 的端点当垃圾删;用户越关着,它越要擦掉我们的端点。
  // 判据改成磁盘上有没有这个目录:只要在,与开着还是关着无关,我们都守不住。
  const nx = nexusExt();
  if (nx) {
    console.log(`\n  拒绝写入:nexus 还装着(${nx})。`);
    console.log('  它每次开窗都会激活,并把这两个键写回空 —— 与它是开是关无关');
    console.log('  (它"关着"的时候反而更要保证"没在重定向")。装着我们守不住,先卸了它。');
    console.log('  IDE 扩展面板卸载 nexus,然后**重启** IDE,再跑这一条。');
    return 1;
  }

  // 前置 2:口上应答的必须是我们;"网关没起"与"别人占着口"两种病治法不同,报成一句探针失败等于没说。
  const krs = await probe(ide.krsPort);
  const cps = await probe(ide.cpsPort);
  if (krs !== 'us' || cps !== 'us') {
    console.log('\n  两个口现在是这样:');
    line(`KRS ${ide.krsPort}`, MOUTH[krs]);
    line(`CPS ${ide.cpsPort}`, MOUTH[cps]);
    if (krs === 'other' || cps === 'other') {
      console.log('\n  拒绝写入:口上有别人应答。往设置里写一个**不是我们的**地址,');
      console.log('  比不改还糟 —— 那是把 IDE 的 AI 交给一个我们不认识的东西。');
      return 1;
    }
    if (!ide.enabled) {
      // 口还没起来,证明不了任何事:先写开关让用户重启网关,这一步不碰设置文件。
      config.write({ kiro: { ide: { enabled: true } } });
      console.log(`\n  IDE 面还没开。已写进配置(kiro.ide.enabled = true,口 ${ide.krsPort}/${ide.cpsPort})。`);
      console.log('  下一步:**重启网关** —— 那两个口是启动时绑的。');
      console.log('  起来之后再跑一次 `--on`,那时才会动 Kiro 的设置。');
      return 0;
    }
    console.log('\n  配置里 IDE 面是开着的,但口上没人应答 —— 网关没在跑?');
    console.log('  先把网关起起来(或看它的日志),再跑这一条。');
    return 1;
  }

  // 备份已存在则不覆盖:第一次接管前那份才是原样,覆盖就把唯一还原点换成我们写过的版本。
  const bak = s.path + BAK;
  let back = '';
  if (!fs.existsSync(bak)) { fs.writeFileSync(bak, s.text); back = `\n  原件已备份到 ${bak}`; }
  else back = `\n  备份已存在,没覆盖 ${bak}`;

  const text = apply(s.text, [[KEY_KRS, endpoints(ide.krsPort)], [KEY_CPS, endpoints(ide.cpsPort)]]);
  writeSettings(s.path, text);

  // 写完再读一遍,挡"正则改到不该改的地方";那种错误一旦发生,用户设置文件已经坏了。
  const after = fs.readFileSync(s.path, 'utf8');
  for (const k of [KEY_KRS, KEY_CPS]) {
    if (findKey(after, k) < 0) {
      console.log(`\n  写完却读不到 ${k} —— 设置文件可能已经坏了。原文在 ${bak},请用它还原。`);
      return 1;
    }
  }

  console.log(`\n  已接管:两个键都指向 http://127.0.0.1:${ide.krsPort}(KRS)/ ${ide.cpsPort}(CPS)。${back}`);
  console.log('  下一步:**在 Kiro 里重载窗口**(命令面板 → Developer: Reload Window)。');
  console.log('  不重载不生效 —— 那两个值在 kiro-agent 初始化时只读一次。');
  warnOff();
  return 0;
}

function off() {
  const s = readSettings();
  try {
    writeSettings(s.path, apply(s.text, [[KEY_KRS, []], [KEY_CPS, []]]));
  } catch (e) {
    // 只在改不动原文时用备份整份还原;正常路径还原会连带撤销用户后来改的别的设置。
    const bak = s.path + BAK;
    if (!fs.existsSync(bak)) throw e;
    fs.copyFileSync(bak, s.path);
    console.log(`\n  改不动当前的设置(${e.message}),已用备份 ${bak} 整份还原。`);
    return 0;
  }
  console.log('\n  已交还:两个键都写回 [] —— Kiro 会回落到官方端点。');
  console.log('  同样要**重载窗口**才生效。');
  return 0;
}

async function status() {
  const cfg = config.read();
  const ide = cfg.kiro.ide;
  console.log('\n  ── 配置 ──');
  line('IDE 面', ide.enabled ? `开着(口 ${ide.krsPort}/${ide.cpsPort})` : '关着');
  line('web_search', cfg.kiro.webSearch === false ? '关(本地丢弃)' : '开(原样转发)');

  console.log('\n  ── Kiro 设置 ──');
  let s;
  try { s = readSettings(); }
  catch (e) { console.log(`  ${e.message}`); return 1; }
  line('文件', s.path);
  // nexus 这行放在值前面:它是这些值能不能守住的前提;装着时写什么都擦,顺序不能反。
  const nx = nexusExt();
  line('nexus', nx ? `还装着(${nx})—— 它会擦掉下面这两个键,先卸掉` : '没装 ✓');
  // 孤儿设置只报不自动删:动用户设置要有理由,而这条不碍事。
  if (!nx && new RegExp(`"${esc(NEXUS_KEY)}"`).test(s.text)) {
    line('孤儿设置', `${NEXUS_KEY} 还在(nexus 已卸,没人读它,不碍事)`);
  }
  const shown = [];
  for (const k of [KEY_KRS, KEY_CPS]) {
    const idx = findKey(s.text, k);
    let v = '—(没有这个键)';
    if (idx >= 0) {
      const start = s.text.indexOf('[', idx);
      const end = start < 0 ? -1 : matchBracket(s.text, start);
      v = start < 0 || end < 0 ? '—(读不出来)' : s.text.slice(start, end + 1);
    }
    shown.push([k, v]);
    line(k.replace('codewhisperer.config.', ''), v);
  }

  const pointed = shown.every(([, v]) => v.includes('127.0.0.1'));
  console.log('\n  ── 口 ──');
  const krs = await probe(ide.krsPort);
  const cps = await probe(ide.cpsPort);
  line(`KRS ${ide.krsPort}`, MOUTH[krs]);
  line(`CPS ${ide.cpsPort}`, MOUTH[cps]);

  // 看最后一段而不是全量:要回答"现在通没通";去重口径下这些数是"有几种操作"不是"调用几次"。
  const N = 4000;
  const evs = egress.tail(N).filter(e => e && e.face === 'ide');
  console.log(`\n  ── 留痕(最后 ${N} 条里的 IDE 面)──`);
  if (!evs.length) {
    console.log('  一条都没有。');
    if (pointed) {
      console.log('  端点指着我们、却一条进线都没有 —— 按可能性排:');
      console.log('   1. 写完设置之后**没重载窗口**(那两个值只读一次);');
      console.log('   2. 重载了但还没发过消息;');
      console.log('   3. profile ARN 的 region 不在写入的那两条里 —— 这会让 Kiro **静默**');
      console.log('      回落到官方端点,我们一条都收不到。两个 region 都写了,所以只有');
      console.log('      "账户在别的 region"这一种可能(目前 Kiro 只有这两个)。');
    } else {
      console.log('  端点也没指向我们 —— IDE 现在走的是官方 Kiro。要接管就跑 --on。');
    }
    return 0;
  }

  const by = {};
  for (const e of evs) by[e.act] = (by[e.act] || 0) + 1;
  line('处置', Object.keys(by).sort().map(a => `${a}×${by[a]}`).join('  '));

  const chats = evs.filter(e => e.act === 'chat');
  const sniffed = chats.filter(e => e.sniffed).length;
  if (!chats.length) {
    console.log('\n  有进线,但**一条推理都没认出来** —— 全是兜底在扛。');
    console.log('  说明 routes.js 那张表缺了真实的操作名。把上面那行的路径接上对应的');
    console.log('  x-amz-target 看一眼,补进表里。');
  } else if (sniffed === chats.length) {
    console.log(`\n  推理命中 ${chats.length} 条,**全部来自兜底**(嗅探),不是规则。`);
    console.log('  对话能走通,但表该补一条 —— 补完这里的 sniffed 就该消失。');
  } else {
    console.log(`\n  推理命中 ${chats.length} 条,其中 ${chats.length - sniffed} 条是**精确规则**命中。`);
  }
  return 0;
}

function usage() {
  console.log(`
  node gateway/kiro/ide.js --on | --off | --status

    --on      把 Kiro 的端点接管到本网关。会先证明两个口上应答的是我们,
              再动 Kiro 的设置文件(原件备份到 settings.json.agentapi.bak)。
              写完**需要重载窗口**。口还没起来时会先开配置,让你重启网关。
    --off     交还官方端点(两个键写回 [])。同样要重载窗口。
    --status  现状:配置、Kiro 设置里的两个键、两个口、以及留痕里有没有进线。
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

module.exports = { KEY_KRS, KEY_CPS, NEXUS_KEY, BAK, settingsPath, nexusExt, findKey, matchBracket, insertAtRoot, apply, endpoints };

// 只有直接跑才执行;测试要 import 纯函数,文本手术切坏用户设置最值得单测。
if (require.main === module) main().then(c => { process.exitCode = c; });
