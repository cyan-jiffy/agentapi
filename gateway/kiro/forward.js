// 转发:只服务 act:'forward'(目前 web_search/InvokeMCP),拦进来原样发回 AWS,目的是留痕+一键关。
// 必须逐字节:请求经 SigV4 签了头清单与载荷哈希,JSON.parse/stringify 几乎必然改变字节 → SignatureDoesNotMatch,症状是只有搜索恒定失败其他正常。
// 不删改任何被签过的头(authorization/x-amz-date/x-amz-target/x-amz-content-sha256);host 必须换回原主机名(preload 改写时删了它)。
// 不走参考实现的按主机名整段拦截:那要自己写反向代理;我们只摘清单几条,少一条真凭据经过进程的路径。
const https = require('https');

const routes = require('./routes');
const egress = require('./egress');
const log = require('../guard/log');

const DEFAULT_TIMEOUT = 30000;
const DEFAULT_CAP = 1024 * 1024;

// 原主机名头谁都能伪造,必须用 routes.HOST 全锚定重验,否则是一条 SSRF;复用同一个正则,两份会漂移。
function targetUrl(host, pathname, search) {
  const h = String(host || '');
  if (!routes.HOST.test(h)) throw new Error(`原主机名不合规(${h || '空'})`);
  return 'https://' + h + (pathname || '/') + (search || '');
}

// 跳段头只在当前连接有意义,原样带给 AWS 会让它按旧连接理解;Node 会按新连接重算。
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

// 我们自己的标记,到不了 AWS 才好。
const OURS = new Set([routes.TICKET_HEADER, routes.ORIGIN_HEADER, 'host']);

function copyHeaders(incoming, drop) {
  const out = {};
  for (const k of Object.keys(incoming)) {
    const key = k.toLowerCase();
    if (drop.has(key)) continue;
    out[key] = incoming[k];
  }
  return out;
}

// raw 管道那条一个头都不多碰(取不到摘要);content-length 不删,字节数没变。
function outHeaders(incoming, host, raw) {
  const out = copyHeaders(incoming, raw ? OURS : new Set([...HOP, ...OURS]));
  out.host = host;
  return out;
}

// 回给 Kiro 的头原样保留、只滤跳段头;x-amzn-requestid 是排障时唯一能拿去问 AWS 的。
const resHeaders = incoming => copyHeaders(incoming, HOP);

// 搜索词按白名单取:取错键等于把未知用户内容落盘;名称不在表里就记键名,下次照着补准。
// profileArn(能定位 AWS 身份)、header、非白名单值一律不进留痕。
const QKEYS = ['query', 'q', 'searchTerm', 'search_term', 'searchQuery', 'keyword', 'keywords', 'pattern'];

function summary(buf) {
  let j;
  try { j = JSON.parse(buf.toString('utf8')); } catch { return {}; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
  // 搜索词在 params 里,再往里一层常是 MCP 的 arguments;两层都试,取不到就记键名。
  const p = j.params && typeof j.params === 'object' ? j.params : j;
  const args = p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments) ? p.arguments : p;
  const out = {};
  if (typeof p.method === 'string') out.tool = p.method;          // 是不是 tools/call,一眼看得出
  if (typeof j.id === 'string' || typeof j.id === 'number') out.rid = j.id;   // 重试时同一个 id 会出现两条,这是正常的
  for (const k of QKEYS) {
    const v = args[k];
    if (typeof v === 'string' && v) return Object.assign(out, { q: v.slice(0, 120), qk: k });
  }
  out.qkeys = Object.keys(args).slice(0, 12).join(',');
  return out;
}

// 读全不截断:超限只意味着不摘要,不意味着改写请求;content-length 超限的根本不走这儿(见 serve)。
function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// fail 由 server.js 注入,AWS 错误信封归面管;kiro/ 不反向依赖 faces/,这里只负责原样转发+报错。
function serve(req, res, url, cfg, fail) {
  const k = cfg.kiro || {};
  const cap = Number(k.forwardMaxBytes) > 0 ? Number(k.forwardMaxBytes) : DEFAULT_CAP;
  const timeout = Number(k.forwardTimeoutMs) > 0 ? Number(k.forwardTimeoutMs) : DEFAULT_TIMEOUT;

  const host = String(req.headers[routes.ORIGIN_HEADER] || '');
  const path = url.pathname + (url.search || '');
  const base = { act: 'forward', method: req.method, host, path, target: routes.target(req.headers) };

  let target;
  try {
    target = targetUrl(host, url.pathname, url.search);
  } catch (e) {
    // 目标不合规=接线错或头被伪造;不猜不回落默认区,502+InternalServerException 不可重试。
    log.err(`拒绝转发:${e.message}(${req.method} ${url.pathname})`);
    egress.note(Object.assign({}, base, { st: 502, err: e.message }));
    return fail(res, 502, `agent-api: 拒绝转发 —— ${e.message}`, 'InternalServerException');
  }

  const declared = Number(req.headers['content-length']);
  // 声明超限就原样管道转走,不缓冲不摘要:可观测性不该以打断搜索为代价;代价(没进留痕)要自己说出来。
  const tooBig = Number.isFinite(declared) && declared > cap;
  const reqHeaders = outHeaders(req.headers, host, tooBig);

  // 留痕只落一次:先应答后出错两处都会走 done,不锁会让一次外发变两行。
  let recorded = false;
  const done = (st, extra) => {
    if (recorded) return;
    recorded = true;
    egress.note(Object.assign({}, base, extra, { st }));
  };

  const up = https.request({ host, port: 443, method: req.method, path, headers: reqHeaders }, upRes => {
    // 状态码/头连 4xx/5xx 照抄,别改写成我们的信封(KAS 会只看到 unknown error);应答体 pipe 不解析,普通 JSON 与 EventStream 都可能。
    res.writeHead(upRes.statusCode, resHeaders(upRes.headers));
    upRes.pipe(res);
    upRes.on('end', () => done(upRes.statusCode));
    upRes.on('error', () => {
      // 已开流只能交一个断掉的流;这行必须写,它是区分"上游断了"与"网关自己崩了"的唯一痕迹。
      done(upRes.statusCode || 502);
      res.destroy();
      log.err(`转发中途断了(${req.method} ${host}${url.pathname})—— 上游连接出错`);
    });
  });

  up.setTimeout(timeout, () => up.destroy(new Error(`转发超时(${timeout}ms)`)));

  up.on('error', e => {
    if (res.headersSent) { done(502); res.destroy(); log.err(`转发中途断了:${e.message}`); return; }
    done(503, { err: e.message });
    // 503+ServiceUnavailableException 故意选可重试那个(bundle 带 $retryable),我们的故障是瞬时的;消息只说主机名与原因,绝不带签名头。
    fail(res, 503, `agent-api: 转发失败 —— ${e.message}`, 'ServiceUnavailableException');
  });

  if (tooBig) {
    // "放弃摘要"本身要跟着留痕走,不留一行 st:0 的残迹。
    base.q = '(超限,未摘要)';
    req.pipe(up);
    return;
  }

  readRaw(req).then(buf => {
    const info = buf.length > cap
      ? { q: '(超限,未摘要)' }
      : summary(buf);
    Object.assign(base, info);          // 摘要跟着最后一次 note 一起落,不留两行
    up.end(buf);                        // 原样的字节,一个都不重新序列化
  }).catch(e => {
    done(400, { err: e.message });
    fail(res, 400, `agent-api: 请求体读不出来 —— ${e.message}`, 'InvalidRequestException');
  });
}

module.exports = { targetUrl, outHeaders, resHeaders, summary, serve, DEFAULT_CAP, DEFAULT_TIMEOUT };
