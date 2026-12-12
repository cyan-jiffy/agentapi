#!/usr/bin/env node
// Kiro 启动器:取票→自检→起 Kiro,自检不过拒绝启动;--check 只到自检,--dry-run 只打印,--v3 由启动器负责。
// 必须有启动器:默认 v2 原生引擎桥无效,敲漏 --v3 会照常出回复但全程绕过网关花 Kiro 额度,用户无法发现。
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const cfgMod = require('../config');
const bridge = require('./bridge');

const USAGE = `用法:node kiro/run.js [--check|--dry-run] [-- kiro-cli 的参数…]

  --check     只做前置检查与自检,不起 Kiro
  --dry-run   只打印将要做什么(不发自检、不 spawn)

之后的一切原样转给 \`kiro-cli chat\`;--v3 由本启动器负责,不用你敲。`;

const say = m => process.stdout.write(m + '\n');
const die = m => { process.stderr.write('✗ ' + m + '\n'); process.exitCode = 1; };

// 票由网关签发,生命周期跟网关进程一致;取票走控制面但口令只留在本进程,交给 Kiro 的只有票。
// opts.for 是取票方(cli/crew),网关据此记归属;不给就是 cli,旧调用点行为不变。
function takeTicket(port, token, opts) {
  const body = opts && opts.for ? JSON.stringify({ for: opts.for }) : '';
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/__ctl/kiro/ticket',
      method: 'POST',
      headers: body
        ? { 'x-ctl-token': token, 'content-length': Buffer.byteLength(body), 'content-type': 'application/json' }
        : { 'x-ctl-token': token, 'content-length': 0 },
    }, res => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => { d += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch { /* 交给下面报错 */ }
        if (j && j.ok && j.ticket) return resolve(j.ticket);
        reject(new Error(j && j.error ? j.error : `网关没给票(HTTP ${res.statusCode})`));
      });
    });
    req.on('error', e => reject(new Error(`连不上网关 127.0.0.1:${port} —— ${e.message}。先确认杂物箱里的网关在跑。`)));
    if (body) req.write(body);
    req.end();
  });
}

// 网关重启会让票作废,替身取票连不上就拒绝启动,Crew 读成后端起不来且不会自己重试;重试救不回已死会话,救的是重启那几秒窗口。
// 代价:网关真关着时新会话最多多等 totalMs(默认 5 秒),所以窗口必须短;宁可多等,也别让重启变成一次 Crew 重启。
// 只在连不上(ECONNREFUSED/超时/网络错)时重试;网关在跑但拒绝(401/500)立刻抛,重试只会拖成 5 秒沉默。
function isConnectFailure(e) {
  const code = e && e.code;
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return true;
  // takeTicket 的 on('error') 把 HTTP 层失败重写成带中文前缀、无 code 的 Error;两个出口都是"连不上",别只认一个有 code 的。
  return /连不上网关/.test(String((e && e.message) || ''));
}

async function takeTicketWithRetry(port, token, opts) {
  const o = opts || {};
  const totalMs = o.totalMs === undefined ? 5000 : o.totalMs;
  const stepMs = o.stepMs === undefined ? 500 : o.stepMs;
  const deadline = Date.now() + totalMs;

  for (;;) {
    try {
      return await takeTicket(port, token, opts);
    } catch (e) {
      /* 不是"连不上"就立刻抛 —— 网关在跑但拒绝,重试改变不了它。 */
      if (!isConnectFailure(e)) throw e;
      const left = deadline - Date.now();
      if (left <= 0) {
        // 超时仍抛原来那条错误:文案已说清"先确认网关在跑",换成长句只会更长更不清楚。
        throw e;
      }
      await new Promise(r => setTimeout(r, Math.min(stepMs, left)));
    }
  }
}

function prepare() {
  const cli = bridge.kiroCli();
  if (!cli) return { err: 'PATH 里找不到 kiro-cli(/usr/local/bin、/opt/homebrew/bin、~/.local/bin 都看过了)' };

  const kas = bridge.kasServer();
  if (!kas) {
    return { err: '找不到 v3 引擎的资产(acp-server.js)。先跑一次 `kiro-cli chat --v3` 让它把资产解出来 —— 这一步不需要走网关。' };
  }

  const cfg = cfgMod.read();
  const port = Number(process.env.AGENT_API_PORT) || cfg.port;
  const unmatched = path.join(cfgMod.DIR, 'kiro-unmatched.log');
  return { cli, kas, cfg, port, unmatched };
}

async function main(argv) {
  const mode = argv.includes('--check') ? 'check' : argv.includes('--dry-run') ? 'dry' : 'run';
  const cut = argv.indexOf('--');
  const rest = argv.filter(a => !['--check', '--dry-run', '--'].includes(a));

  const p = prepare();
  if (p.err) return die(p.err);

  say(`  引擎资产  ${p.kas.file}`);
  say(`            (版本 ${p.kas.version})`);
  say(`  网关端口  ${p.port}`);
  say(`  未识别留痕 ${p.unmatched}`);
  say('');

  if (mode === 'dry') {
    say('  --dry-run:到此为止。会做的是:');
    say(`    1. 向 http://127.0.0.1:${p.port}/__ctl/kiro/ticket 取一张票`);
    say('    2. 自检:在干净的 Node 子里装上改写,真发一发身份探针');
    say(`    3. ${p.cli} chat --v3 ${rest.join(' ')}`.trimEnd());
    return;
  }

  let ticket;
  try {
    ticket = await takeTicket(p.port, cfgMod.ctlToken());
  } catch (e) {
    return die(e.message);
  }

  try {
    await bridge.verify({ port: p.port, ticket });
  } catch (e) {
    return die(e.message);
  }
  say('  ✓ 自检过了:改写生效,网关在接。');
  if (mode === 'check') return say('  --check:到此为止,没有起 Kiro。');

  say(`  ✓ 起 Kiro(v3 引擎,${rest.length ? rest.join(' ') : '交互式'})`);
  say('');
  // stdio 全 inherit:这是交互式终端,转发会丢 TTY,而 Kiro 界面要 TTY。
  const child = spawn(p.cli, ['chat', '--v3', ...rest], {
    stdio: 'inherit',
    env: Object.assign({}, process.env, bridge.env({ port: p.port, ticket, unmatched: p.unmatched, kas: p.kas.file })),
  });
  child.on('exit', code => { process.exitCode = code == null ? 0 : code; });
  child.on('error', e => die(`起不来:${e.message}`));
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) { say(USAGE); }
  else main(argv).catch(e => die(e.message));
}

module.exports = { takeTicket, takeTicketWithRetry, isConnectFailure, prepare };
