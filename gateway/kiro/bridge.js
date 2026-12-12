// 桥:找资产、拼环境、自检;只负责让 Kiro 请求拐到我们这儿,不碰协议。
// 自检是先决条件:桥没装上的失败形态是 Kiro 一切正常、回复照出,只是钱花在 Kiro 上,用户无法发现。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const routes = require('./routes');

const PRELOAD = path.join(__dirname, 'preload.cjs');
const WRAPPER = path.join(__dirname, 'wrapper.cjs');

// macOS 与 Linux 两个落脚点;Windows 不在本轮(整个网关的密钥层就是 macOS 钥匙串)。
function kasRoots() {
  const h = os.homedir();
  return [
    path.join(h, 'Library', 'Application Support', 'kiro-cli', 'kas'),
    path.join(h, '.local', 'share', 'kiro-cli', 'kas'),
  ];
}

// 取 mtime 最新的 acp-server.js;取错版本不报错,引擎照样起但行为微妙地不对,所以启动时打印路径让人有机会看出不对。
function kasServer() {
  const found = [];
  for (const root of kasRoots()) {
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const f = path.join(root, d.name, 'node_modules', '@kiro', 'agent', 'dist', 'server', 'acp-server.js');
      let m = 0;
      try { m = fs.statSync(f).mtimeMs; } catch { continue; }
      found.push({ file: f, version: d.name, mtime: m });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found[0] || null;
}

function kiroCli() {
  const roots = ['/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.local', 'bin')];
  for (const r of roots) {
    const p = path.join(r, 'kiro-cli');
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* 下一处 */ }
  }
  return null;
}

// 回环请求必须绕过系统代理,否则症状是"上游不可达",跟代理八竿子打不着。
function noProxy(prev) {
  const items = String(prev || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const v of ['127.0.0.1', 'localhost', '::1']) if (!items.includes(v)) items.unshift(v);
  return items.join(',');
}

// 这里没有 NODE_OPTIONS:二进制会把它当 spawn 前清洗项,只留一条真生效的路 KIRO_KAS_SERVER_PATH→wrapper。
function env({ port, ticket, unmatched, kas }) {
  return {
    KIRO_KAS_SERVER_PATH: WRAPPER,
    KIRO_API_REAL_KAS_SERVER: kas,        // 替身据此 import 真的 acp-server
    AGENT_API_KIRO_PORT: String(port),
    AGENT_API_KIRO_TICKET: ticket,
    AGENT_API_KIRO_UNMATCHED: unmatched,

    // 关掉偷偷发的两次模型调用(起标题 simple-task、recap):它们都落到 generate 路径,用户会为起标题付一次模型钱;关比伪造省事。
    KIRO_DISABLE_SESSION_TITLE_LLM: 'true',
    KIRO_DISABLE_RECAP: 'true',

    // 2026-09-28 改设:每会话都会发 GetFeatureConfiguration,等于向 AWS 报"我在用";官方开关比伪造应答干净。
    // 设了之后多半仍在发(开关有没有被读到由 KAS 说了算),所以 routes.js 标 pass:真发了也不算漏拦;要确认看留痕,别信这个变量。
    KIRO_DISABLE_EXPERIMENT_CONFIG: 'true',

    // 遥测 2026-09-28 实测真的在发(两条 OTLP 流,指标带 x-kiro-machineid),直连 AWS;该开关是真值判断,不是比 "1"(与 AGENT_API_KIRO_TRACE 相反)。
    // 但它只覆盖 tui.js 那条:引擎自己把地址硬编码在 acp-server.js,KIRO_*TELEMETRY* 开关一个都没有,要拦引擎那条只能靠 routes.js。
    // 留着没坏处,但别信它;实测 21:12 那次两条流照发。
    KIRO_DISABLE_TELEMETRY: '1',

    NO_PROXY: noProxy(process.env.NO_PROXY || process.env.no_proxy),
    no_proxy: noProxy(process.env.no_proxy || process.env.NO_PROXY),
  };
}

// 干净 Node 子里装改写并发身份探针到不存在的地址;能答上来只可能是改写生效了。
// 比整份 IDENTITY_BODY 并按 key 排序,基准与判法只在 routes.js 一处,否则两处各排一次会"自检永远过/不过"。
const WANT = routes.IDENTITY_WANT;

const PROBE = (path, timeout) => `
const https = require('node:https');
const want = ${JSON.stringify(WANT)};
const canon = o => Object.keys(o).sort().map(k => [k, o[k]]);
const req = https.get('https://runtime.us-east-1.kiro.dev${path}', { timeout: ${timeout} }, res => {
  let d = '';
  res.setEncoding('utf8');
  res.on('data', c => { d += c; });
  res.on('end', () => {
    let ok;
    try { ok = JSON.stringify(canon(JSON.parse(d))) === want; }
    catch { process.exit(${FAIL.JSON}); }
    process.exit(ok ? 0 : ${FAIL.BODY});
  });
});
req.on('timeout', () => req.destroy(new Error('timeout')));
req.on('error', () => process.exit(${FAIL.CONN}));
`;

// 分细是因为"自检失败"没信息量:没连上、连上但不是我们、答的不是 JSON,三种病治法不同。
const FAIL = { BODY: 10, JSON: 11, CONN: 12, TIMEOUT: 13, SPAWN: 14 };

const WHY = {
  [FAIL.BODY]: '探针有人应答,但应答的不是本网关(多半是机器上残留的另一个同名监听)',
  [FAIL.JSON]: '探针的应答不是 JSON',
  [FAIL.CONN]: '探针连不上 —— 改写没生效,或者网关没在这个端口上听',
  [FAIL.TIMEOUT]: '探针超时',
  [FAIL.SPAWN]: '自检子进程起不来',
};

function verify({ port, ticket, timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', PRELOAD, '--eval', PROBE(routes.IDENTITY_PATH, 2000)], {
      stdio: 'ignore',
      env: Object.assign({}, process.env, env({ port, ticket, unmatched: '', kas: '' })),
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经没了 */ }
      reject(new Error(`自检超时 —— ${WHY[FAIL.TIMEOUT]}`));
    }, timeoutMs);

    child.once('error', e => { clearTimeout(timer); reject(new Error(`自检起不来:${e.message}`)); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      reject(new Error(`自检没过(${code}) —— ${WHY[code] || '未知原因'}。**拒绝启动**:桥没装上的话,Kiro 一切照常,只是钱花在 Kiro 上,事后看不出来。`));
    });
  });
}

module.exports = { PRELOAD, WRAPPER, FAIL, kasRoots, kasServer, kiroCli, env, verify };
