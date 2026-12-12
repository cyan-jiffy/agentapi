#!/usr/bin/env node
// Crew 替身:`.env` 的 KIROCREW_KIRO_BIN 指向 crew.js 生成的 sh 壳,壳再 exec 本文件;绕壳是因为 shebang 靠 PATH 找 node,Crew GUI 的 PATH 未必有(实测 exit 127)。
// KiroCrew 不让设环境变量,但官方注入点 KIROCREW_KIRO_BIN 的值原样当 argv[0],于是能中间站一下。
// 只对 acp 一条做 取票→自检→注入 bridge.env→起真 kiro-cli;其余 argv/env/stdio 一字不碰,能改的越少能改坏的越少。
// 自检不过拒绝启动:桥没装上的失败形态是 Kiro 一切正常、钱花在 Kiro 上;代价是 Crew 看到 agent 起不来(可见)而非悄悄直连(不可见)。
// 每次写一行日志:替身 stderr 在 Crew 日志里、不在用户眼前;同时回答"Crew 到底拿什么参数叫我们"。
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const cfgMod = require('../config');
const log = require('../guard/log');
const bridge = require('./bridge');
const run = require('./run');

// 我们自己的开关,取一个 kiro-cli 不可能有的名字。
const WHICH = '--agentapi-which';

const LOG = path.join(cfgMod.DIR, 'crew-shim.log');
const ARGV_MAX = 200;

// 纯函数导出:判断错了的症状是"Crew 起不来 agent",离线钉住比实机撞便宜。
function classify(argv) {
  const a = argv || [];
  if (a[0] !== 'acp') return 'pass';
  // acp --help 走透传:Crew readiness 探针期望退出码 0,这里取票会把它读成"客户端不支持 ACP"。
  if (a.includes('--help') || a.includes('-h')) return 'pass';
  return 'acp';
}

// 要 Crew 自己会用的那份:顺序 KIROCREW_KIRO_BIN → 它自带 → 系统 → PATH;顶掉第一格后必须轮到自带那份,否则跑在 Crew 没测过的版本上。
// 自带目录由 Electron 设的 KIROCREW_BUNDLED_KIRO_DIR 给出,不写死 /Applications;可执行名是 kiro-cli-chat 不是启动器,启动器会悄悄跑用户装的那份。
// 不走 PATH:替身若被软链进 PATH 会调到自己。
const BUNDLED_DIR_ENV = 'KIROCREW_BUNDLED_KIRO_DIR';
const BUNDLED_ENTRY = 'kiro-cli-chat';

function bundledCli() {
  const dir = String(process.env[BUNDLED_DIR_ENV] || '').trim();
  if (!dir) return null;
  const p = path.join(dir, BUNDLED_ENTRY);
  try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { return null; }
}

function realCli() {
  const self = (() => { try { return fs.realpathSync(__filename); } catch { return __filename; } })();
  for (const p of [bundledCli(), bridge.kiroCli()]) {
    if (!p) continue;
    try { if (fs.realpathSync(p) === self) continue; } catch { /* 读不动就当它是别人 */ }
    return p;
  }
  return null;
}

// 每次 acp 启动一行;写不进去也绝不影响启动,留痕是诊断,不该改变被诊断的事。
function note(ev) {
  try {
    cfgMod.ensureDir();
    try { fs.writeFileSync(LOG, '', { mode: 0o600, flag: 'a' }); } catch { /* 下面 append 会再失败一次,同样吞掉 */ }
    try { fs.chmodSync(LOG, 0o600); } catch { /* 不是我们建的 */ }
    fs.appendFileSync(LOG, JSON.stringify(Object.assign({ t: new Date().toISOString() }, ev)) + '\n');
  } catch { /* 见上 */ }
}

// argv 落盘前脱敏并截断;ACP 正文走 stdio,argv 只有 --agent/--model,仍照规矩过一遍。
const argvText = a => log.redact((a || []).join(' ')).slice(0, ARGV_MAX);

function refuse(why) {
  process.stderr.write(`✗ agent-api:拒绝启动这条 Crew 的 ACP 会话 —— ${why}\n`);
  process.stderr.write('  桥没装上的话 Crew 一切照常,只是钱花在 Kiro 上、事后看不出来,所以宁可不启动。\n');
  process.stderr.write('  排查:node gateway/kiro/crew.js --status\n');
  return 1;
}

// stdio inherit 是唯一正确形状:Crew 用管道跟本进程讲 ACP,转一层会让帧被我们动过,最难归因。
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

function exec(cli, argv, env) {
  return new Promise(resolve => {
    const child = spawn(cli, argv, { stdio: 'inherit', env });
    const relay = {};
    for (const s of SIGNALS) {
      relay[s] = () => { try { child.kill(s); } catch { /* 已经没了 */ } };
      process.on(s, relay[s]);
    }
    const detach = () => { for (const s of SIGNALS) process.off(s, relay[s]); };

    child.on('exit', (code, sig) => {
      detach();
      // 子进程被信号带走,我们照样死;报 0 会让 Crew 以为正常结束。先摘转发再重发,避免绕圈。
      if (sig) { process.kill(process.pid, sig); return; }
      resolve(code == null ? 0 : code);
    });
    child.on('error', e => { detach(); process.stderr.write(`✗ 起不来:${e.message}\n`); resolve(1); });
  });
}

async function acp(cli, argv) {
  const cfg = cfgMod.read();
  // 口按 AGENT_API_PORT 优先,和 run.js 同一口径(自环验证、同机第二实例)。
  const port = Number(process.env.AGENT_API_PORT) || cfg.port;

  const kas = bridge.kasServer();
  const bad = why => { note({ ok: false, why, argv: argvText(argv), port }); return refuse(why); };
  if (!kas) {
    return bad('找不到 v3 引擎资产(acp-server.js)。先跑一次 `kiro-cli chat --v3` 让它把资产解出来');
  }

  // 取票带短重试:网关重启几秒内 Crew 会话拉活会撞"连不上"而拒绝启动;救不回已判死会话,只救重启窗口。
  let ticket;
  try {
    ticket = await run.takeTicketWithRetry(port, cfgMod.ctlToken(), { for: 'crew' });
  } catch (e) {
    return bad(e.message);
  }

  try {
    await bridge.verify({ port, ticket });
  } catch (e) {
    return bad(e.message);
  }

  note({ ok: true, argv: argvText(argv), port });
  return exec(cli, argv, Object.assign({}, process.env, bridge.env({
    port, ticket, unmatched: path.join(cfgMod.DIR, 'kiro-unmatched.log'), kas: kas.file,
  })));
}

async function main() {
  const argv = process.argv.slice(2);

  // --agentapi-which 让 crew.js --on 在剥光环境下起一次替身,同时证明 node 起得来、拿到真 CLI;解析逻辑只一处。
  if (argv[0] === WHICH) {
    const cli = realCli();
    if (!cli) { process.stderr.write('找不到真 kiro-cli(或只找到了我自己)\n'); return 1; }
    process.stdout.write(cli + '\n');
    return 0;
  }

  const cli = realCli();
  if (!cli) {
    note({ ok: false, why: '找不到真 kiro-cli(固定三目录里都没有,或只找到了我自己)', argv: argvText(argv) });
    return refuse('找不到真 kiro-cli');
  }

  return classify(argv) === 'acp' ? await acp(cli, argv) : await exec(cli, argv, process.env);
}

module.exports = { classify, WHICH, LOG };

// 只有被当可执行文件起时才跑;测试要 import 上面的纯函数。
if (require.main === module) main().then(c => { process.exitCode = c; });
