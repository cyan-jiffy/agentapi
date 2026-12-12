// Agent API 本地网关:只绑 127.0.0.1;数据面 /v1/* 与控制面 /__ctl/* 都认本机令牌(health 不认,托管层探活)。
// 数据面全程只有一条路:面→缝→商→缝→面;密钥只从钥匙串取,只在发往上游的请求头里出现,不落盘/不进日志/不回响应。
const http = require('http');
const crypto = require('crypto');

const cfgMod = require('./config');
const vault = require('./guard/vault');
const log = require('./guard/log');
const seam = require('./seam');

const modelsApi = require('./models');
const ledger = require('./ledger');
const prices = require('./prices');
const thinking = require('./thinking');
const history = require('./history');
const failover = require('./failover');

const kiroFace = require('./faces/kiro');
const FACES = [
  require('./faces/anthropic'),
  require('./faces/openai'),
  require('./faces/responses'),
  kiroFace,
];                                                                        // 加一格入口 = 加一行

const kiroTicket = require('./kiro/ticket');
const kiroMisc = require('./kiro/misc');
const kiroRoutes = require('./kiro/routes');
const kiroForward = require('./kiro/forward');
const kiroIdeFace = require('./kiro/ideface');
const kiroEgress = require('./kiro/egress');
const VENDORS = {
  openai: require('./vendors/openai'),
  anthropic: require('./vendors/anthropic'),
};                                                                        // 加一格出口 = 加一行

const { readJson } = require('./body');

// 只有 kind 'mcp' 用它:应答形状取决于 method(tools/list 要 result.tools,tools/call 要 content/error),空结构体在客户端眼里是坏应答;读不出来不抛,退回通用错误。
async function mcpPeek(req) {
  try {
    const o = await readJson(req);
    return {
      // 两个都是客户端给的值:截断,别让畸形的体把留痕或应答撑坏。
      method: typeof o.method === 'string' ? o.method.slice(0, 64) : null,
      id: typeof o.id === 'string' || typeof o.id === 'number' ? o.id : null,
    };
  } catch { return { method: null, id: null }; }
}

const VERSION = 1;

const json = (res, status, obj) => {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

function same(a, b) {
  const A = Buffer.from(String(a || '')), B = Buffer.from(String(b || ''));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
}

function bearer(h) {
  const m = /^Bearer\s+(.+)$/i.exec(h || '');
  return m ? m[1].trim() : '';
}

// 短 TTL 缓存只为别每轮敲钥匙串;钥匙在页面外被换掉时缓存会一直拿旧钥匙,症状是"上游 401",极难想到缓存。
const KEY_TTL_MS = 60 * 1000;
const KEYCACHE = new Map();   // account → { value, at };多把钥匙各缓存各的,换一把不该把别的也清掉

function cachedKey(account) {
  if (!account) return null;
  const hit = KEYCACHE.get(account);
  if (hit && (Date.now() - hit.at) < KEY_TTL_MS) return hit.value;
  const key = vault.get(account);
  if (key) KEYCACHE.set(account, { value: key, at: Date.now() });
  return key;
}

function dropKey(account) {
  if (account) KEYCACHE.delete(account); else KEYCACHE.clear();
}

// 只认没标失效的钥匙;显式点了 keyId 就用那把,否则用上游当前选用的那把。
function keyOf(up, keyId) {
  const keys = (up && up.keys) || [];
  const usable = keys.filter(k => !k.invalid);
  if (keyId) return usable.find(k => k.id === keyId) || null;
  return usable.find(k => k.id === up.keyId) || usable[0] || null;
}

function upstreamOf(cfg, keyId) {
  const up = cfg.upstream;
  const t = (up && up.apiType) || 'openai';
  const v = VENDORS[t];
  if (!v) return { err: `上游类型 ${t} 还没接入(当前只有 ${Object.keys(VENDORS).join(' / ')} 这几种出口)` };
  const slot = keyOf(up, keyId);
  const key = slot ? cachedKey(slot.account) : null;
  if (!key) return { err: '未配置上游密钥,请先在 Agent API 页面写入' };
  const preset = cfgMod.PRESETS[up.preset];
  return {
    vendor: v,
    keyId: slot.id,
    up: {
      baseUrl: up.baseUrl,
      model: up.model,
      key,
      // 图收不收由出口商按上游能力定;custom 默认 false,宁可少一张图也不换硬错误。
      vision: !!(preset && preset.vision),
      timeout: up.timeout,   // 没配就用 vendor 自己的默认值
    },
  };
}

// headers 要递到 match:Kiro 是 AWS JSON,所有操作 POST /,操作名只在 x-amz-target;不传则推理请求认不出来。
function pickFace(method, pathname, headers) {
  for (const f of FACES) {
    const kind = f.match(method, pathname, headers);
    if (kind) return { face: f, kind };
  }
  return null;
}

const AUTH_MSG = '本地网关凭据不匹配:把客户端的 ANTHROPIC_AUTH_TOKEN / x-api-key 设成页面里给的那串';

// role = 进线口:null 主口要票,'krs'/'cps' 是 IDE 面的推理/控制口;它决定准入与原主。
async function data(req, res, url, role) {
  // 每请求现读现折成"当前上游"形状:active() 补上 cfg.upstream,下面只认旧形状的代码不用改。
  const cfg = cfgMod.active();
  const auth = () => same(req.headers['x-api-key'] || bearer(req.headers.authorization), cfgMod.ctlToken());

  // 模型清单不归任何面:两家同路径不同信封,这里直接答超集,与 FACES 顺序无关。
  if (req.method === 'GET' && /^\/v1\/models\/?$/.test(url.pathname)) {
    if (!auth()) return modelsApi.error(res, 401, AUTH_MSG, 'authentication_error');
    return json(res, 200, modelsApi.list(cfg));
  }

  const target = kiroRoutes.target(req.headers);
  const hit = pickFace(req.method, url.pathname, req.headers);
  let face = hit ? hit.face : null;
  let kind = hit ? hit.kind : null;
  // 按处置表走,routes.js 唯一出处;IDE 面用同一张表的 ideAct。
  let act = hit && hit.face.bridge
    ? (role ? kiroRoutes.ideAct(req.method, url.pathname, target) : kiroRoutes.act(req.method, url.pathname, target))
    : null;
  // 兜底认出的对话体读一次就带着走;sniffed 同行,因为兜底自己不记账。
  let body = null;
  let sniffed = false;

  // IDE 兜底放在准入之前:它不归任何面、拿不出 face 问票权,而 IDE 本来不要票;漂移的对话按 chat/seam 走。
  if (!face) {
    if (!role) {
      return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `未知路径 ${req.method} ${url.pathname}` } });
    }
    // 表说不认领而 ideAct 说要处理,只可能是两张口径对不上;静默答空会让该走缝的请求变空回复。
    if (kiroRoutes.ideAct(req.method, url.pathname, target) !== 'bypass') {
      log.err(`kiro 的 ${req.method} ${url.pathname} 表外却拿到了处置 —— routes.js 的 route() 与 ideAct() 口径不一致`);
      return kiroFace.error(res, 500, 'agent-api: kiro 路由表内部不一致', 'InternalServerException');
    }
    // host 一并递进去(多半空串),必须和 seen() 同形,否则同一事实两种写法会长出两行。
    const got = await kiroIdeFace.serve(req, res, {
      role, method: req.method, path: url.pathname, target,
      host: req.headers[kiroRoutes.ORIGIN_HEADER] || '',
    }, kiroFace.error);
    if (!got) return;                      // 已经答完了(空应答、或读体失败)
    // 兜底认出对话但自己不记账:只交 sniffed,由下面 seen('chat') 记,一条请求一行。
    face = kiroFace; kind = 'chat'; act = 'seam'; body = got.body; sniffed = !!got.sniffed;
  }

  // 两套凭据:一般客户端用控制口令,kiro 用桥票(只在 kiro 路径认,换不到控制面);一并交出控制口令等于密钥外泄通道。
  // IDE 是第三条且没有凭据:它只会往设置里的 URL 发请求,带不了头/票/口令;保护只有只绑回环,本机任何进程都能用它花上游密钥。
  // 边界按口分:主口 kiro 路径仍只认票;IDE 口只服务 kiro 面,别的面在这个口上照旧要口令。
  let client = null;
  if (face.bridge) {
    if (!role) {
      const tk = kiroTicket.lookup(req.headers[kiroRoutes.TICKET_HEADER]);
      if (!tk) {
        return face.error(res, 401, '桥票不对或已过期:请用 `node kiro/run.js` 起 Kiro,别直接敲 kiro-cli', 'AccessDeniedException');
      }
      // 归属由票决定且伪造不了;tk.for==='cli' 刻意留 null,安 client:'cli' 会让同一件事在新旧行裂成两组。
      if (tk.for !== 'cli') client = tk.for;
    }
  } else if (!auth()) {
    return face.error(res, 401, AUTH_MSG, 'authentication_error');
  }

  // 按处置表走,routes.js 唯一出处;原来硬编码 kind==='probe'||'misc',加路由忘改会把请求当对话走缝,客户端 400。
  // 本地应答/丢弃要先排空请求体,否则 Node 认为没读完会关连接,KAS 每次重连;转发不能 resume,body 还要原样发 AWS。
  if (face.bridge) {
    // AWS JSON 请求回 AWS JSON 型别(nexus 按此喂通);CLI 不带 target 时照旧 application/json。
    const type = role ? kiroIdeFace.typeOf(req.headers) : undefined;
    // 每条被拦下的请求都要留痕,本地答的两档也不例外;否则面板漏掉 /agents/activity 这个最大缺口。
    // extra 给调用方捎字段(眼下只有 sniffed),Object.assign 会跳过 null/undefined,不捎时写 seen()。
    // face 在这份留痕里是"哪个口"(ide/crew);两个口各一条相同 discard 时,去重键没这一格会吃掉第二条。
    const seen = (a, extra) => kiroEgress.note(Object.assign({
      act: a || act,
      method: req.method,
      host: req.headers[kiroRoutes.ORIGIN_HEADER] || '',
      path: url.pathname,
      target,
    }, role ? { face: 'ide', role } : (client ? { face: client } : {}), extra));
    if (act === 'local' || act === 'discard') {
      req.resume();
      seen();
      return kiroMisc.serve(res, cfg, kind, type);
    }
    // IDE 的 web_search 本轮不转发(先看清发什么);但不转发不等于回空:MCP 应答按 method 读,回错形状会每轮报错重试;留痕记 held 不是 forward。
    if (act === 'held') {
      const q = await mcpPeek(req);
      seen(act, q.method ? { mcp: q.method } : null);
      return kiroMisc.serve(res, cfg, kind, type, q);
    }
    if (act === 'forward') {
      // 一键关只改走哪条路不改判定:请求仍被拦下,否则"关"就成了直连且再也看不见;代价是 Kiro 搜索无结果,面板要写明,留痕带 off:true。
      if (cfg.kiro && cfg.kiro.webSearch === false) {
        // 关了转发也要按 method 答:MCP 坏应答会让 Kiro 每轮报错重试,那不叫关掉叫弄坏。
        const q = await mcpPeek(req);
        // 只记一条 discard+off,不记 forward:记两条会多出一次不存在的外发。
        kiroEgress.note({
          act: 'discard', off: true, method: req.method,
          host: req.headers[kiroRoutes.ORIGIN_HEADER] || '',
          path: url.pathname,
          target: kiroRoutes.target(req.headers),
          ...(q.method ? { mcp: q.method } : {}),
        });
        return kiroMisc.serve(res, cfg, kind, undefined, q);
      }
      return kiroForward.serve(req, res, url, cfg, face.error);
    }
    // 面认领了却没处置(或处置名拼错),只可能是表与分派对不上;静默放过=直连 AWS,这是最后一道能看见的失败。
    if (act !== 'seam') {
      log.err(`kiro 的 ${kind} 没有可用的处置(${act})—— routes.js 的表和这里的分派对不上了`);
      return face.error(res, 500, `agent-api: 未配置的 kiro 处置 ${kind}`, 'InternalServerException');
    }
    // 这轮对话归我们了也要留痕:IDE 没有 preload 那份,漏掉会让精确命中的请求一条都不留,只留兜底救回的那条,--status 恰好读反。
    // 记 chat(不是 seam);sniffed 让精确命中与兜底救回分得开,同一条请求一行。
    seen('chat', sniffed ? { sniffed: true } : null);
  }

  if (kind === 'count') {
    let b;
    try { b = await readJson(req); } catch (e) { return face.error(res, 400, e.message, 'invalid_request_error'); }
    return json(res, 200, face.countTokens(b));
  }

  // body 可能已被 IDE 兜底读过;一个请求体只能读一次,所以一路带到这里。
  if (!body) {
    try { body = await readJson(req); } catch (e) { return face.error(res, 400, e.message, 'invalid_request_error'); }
  }

  let sess;
  try {
    // cfg 一并递给面:有些默认值属于面(Kiro 的 max_tokens 是我们替它挑的),不该塞进缝,也不该让面读配置。
    sess = face.parse(body, cfg);
  } catch (e) {
    return face.error(res, 400, e.message, 'invalid_request_error');
  }

  // auto 是上游哨兵不是模型名:Kiro Crew 每轮都带它,无订阅账号会被拒一次再重发,纯白扔;在 parse 后、resolveModel 前换掉,asked 仍照实记。
  if (sess && sess.model === 'auto' && cfg.upstream && cfg.upstream.model) sess.model = cfg.upstream.model;


  // 账本从这一行开始记,必须排在 upstreamOf 前面:否则"没配密钥/类型未接入"这族最常见失败一条不记,失败率永远偏低。
  const meter = ledger.round({
    face: face.name, kind, role: role || null,
    // role 认 IDE 两个口,client 认带名票(crew);两条都落主口,光看 face 分不开。
    client,
    asked: sess.model, stream: sess.stream,
    preset: cfg.upstream.preset || null,
    api: cfg.upstream.apiType || 'openai',
    // 先记配置默认名,resolveModel 后再盖;asked 与 model 分开才看得出映射有没有把 A 的价算到 B 上。
    model: cfg.upstream.model || null,
    // 记请求的 max_tokens 是为了和 reason/out 一起回答"上限是谁卡的";出口商原样写进 body,所以这就是真发出去的那个。
    max: sess.maxTokens,
  });

  // 收尾口罩住到应答结束的整个区间:原来只挂 vendor finally,"没配钥匙→502"提前 return 一行不落;done 幂等。
  try {
    // 思考档位在这里定死并记实际发出的那档,不是配置值;排在 upstreamOf 前(纯函数),否则没配钥匙那族会丢 th 和降级理由。
    const rd = thinking.decision(cfg, face.name, sess);
    sess.reasoning = rd;
    meter.set('th', rd.label);
    if (rd.note) {
      meter.set('note', rd.note);
      noteOnce('reason:' + (cfg.upstream.preset || '-') + ':' + rd.label + ':' + rd.note,
        `思考档位降级(预设 ${cfg.upstream.preset || '-'} → ${rd.label}):${rd.note}`);
    }
    // 思考档下 temperature 会被上游静默忽略(官方文档);只在用户真踩上时提示一次。
    if (rd.effort && sess.temperature != null) {
      noteOnce('reason:temp:' + rd.effort,
        `思考档 ${rd.effort} 下 temperature 会被上游静默忽略(官方文档)—— 当前设的 ${sess.temperature} 不会生效`);
    }

    const asked = sess.model;                            // 回给客户端的仍是他要的那个名字
    const out = face.open(res, Object.assign({}, sess, { model: asked }), body);
    await runWithFailover(cfg, sess, meter, out, res);
  } finally {
    // 每轮都写且只写一次:throw 与提前 return 都从这里出去,崩掉的轮次不会消失。
    meter.done();
  }
}

// 出口商把失败揉进一句文本,状态码只在开头:「上游 401: …」。认不出就不切,400 这类不该切的正好被挡在外面。
function statusOf(message) {
  const m = /^上游 (\d{3})\b/.exec(String(message || ''));
  return m ? Number(m[1]) : null;
}

// 一次尝试先攒着不发出去:失败且还能跳时,这些字节不该到客户端;成功(或不再跳)才一次性交出去。
async function attempt(cfg, sess, meter) {
  const src = upstreamOf(cfg);
  if (src.err) return { ok: false, status: null, message: src.err, keyId: null, events: [] };
  src.up.model = cfgMod.resolveModel(sess.model, cfg);
  const events = [];
  let failed = null;
  const k = seam.sink(e => { if (e.type === 'error') failed = e.message; else events.push(e); });
  try {
    await src.vendor.run(sess, src.up, k, null);
  } catch (e) {
    return { ok: false, status: null, message: '网关内部: ' + e.message, keyId: src.keyId, events, internal: true };
  }
  return {
    ok: !failed, status: statusOf(failed), message: failed, keyId: src.keyId, events,
    model: src.up.model, preset: cfg.upstream.preset || null, upstreamId: cfg.upstream.id,
  };
}

function commit(meter, out, r) {
  meter.set('model', r.model);
  meter.set('preset', r.preset);
  meter.set('up', r.upstreamId);
  meter.set('key', r.keyId);
  for (const e of r.events) { meter.observe(e); out.emit(e); }
  if (!r.ok) { meter.fail(r.message); out.emit({ type: 'error', message: r.message }); }
}

function stepTo(full, nxt) {
  // 拷一份再改 keyId:active() 给的 upstream 与原配置是同一个对象,直接改会把"选用哪把"写进内存里的配置。
  const up = Object.assign({}, full.upstreams.find(u => u.id === nxt.upstreamId));
  up.keyId = nxt.keyId;
  const upstreams = full.upstreams.map(u => (u.id === up.id ? up : u));
  return cfgMod.active(Object.assign({}, full, { activeUpstreamId: up.id, upstreams }));
}

// 先试当前上游当前钥匙;失败且属于可切换的那几类,才按 failover.pick 跳,单请求最多两跳。
async function runWithFailover(cfg, sess, meter, out, res) {
  const full = cfgMod.read();
  let cur = cfg;
  let hops = 0;
  const tried = [];
  let r = await attempt(cur, sess, meter);
  for (;;) {
    tried.push({ upstreamId: cur.upstream.id, keyId: r.keyId, status: r.status });
    if (r.internal) { meter.fail(r.message); throw new Error(r.message); }
    const nxt = r.ok ? null : failover.pick({
      cfg: full, upstreamId: cur.upstream.id, keyId: r.keyId,
      status: r.status, message: r.message, hops,
    });
    if (!nxt) break;
    hops += 1;
    history.append({
      action: nxt.kind === 'key' ? 'key' : 'switch', by: 'failover',
      from: `${cur.upstream.id}/${r.keyId || '-'}`, to: `${nxt.upstreamId}/${nxt.keyId}`,
    });
    log.warn(`自动切换 ${cur.upstream.id}/${r.keyId || '-'} → ${nxt.upstreamId}/${nxt.keyId}(${r.status || r.message})`);
    cur = stepTo(full, nxt);
    r = await attempt(cur, sess, meter);
  }
  meter.set('hops', hops);
  // 先写留痕头再交结果:非流式出错时面会自己 writeHead,晚了就补不进去。
  if (hops) resHeader(res, hops, cur, tried);
  commit(meter, out, r);
  out.end();
}

// 留痕进响应头:账本记最终落点,响应头记这一轮跳了几跳,两处对得上。头一旦发出就补不了,流式首字先到时只能靠账本。
function resHeader(res, hops, cur, tried) {
  if (!res || res.headersSent) return;
  res.setHeader('x-agent-failover', `${hops}; to=${cur.upstream.id}/${cur.upstream.keyId}`);
  res.setHeader('x-agent-failover-tried', tried.map(t => `${t.upstreamId}/${t.keyId || '-'}:${t.status || 'net'}`).join(' '));
}

// 三个本机写法都算:漏 [::1] 会因 macOS 先把 localhost 解析到 IPv6 而不发 ACAO,页面永远显示网关没应答。
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

// 重现时别刷屏(离线页面每 4 秒敲门),但隔一阵要再报,否则"刚发生"和"没发生"分不开。
const _warned = new Map();
function warnOnce(key, msg) {
  const t = Date.now();
  if (t - (_warned.get(key) || 0) < 30000) return;
  _warned.set(key, t);
  log.warn(msg);
}

// 只报一次而非一个窗口一次:降级已进账本和面板,日志只需首次解释;每 30 秒重报会挤掉只在这儿看得见的警告。
const _noted = new Set();
function noteOnce(key, msg) {
  if (_noted.has(key)) return;
  _noted.add(key);
  log.warn(msg);
}

function cors(req, res) {
  const o = req.headers.origin;
  if (!o) return false;                     // 非浏览器(curl/托管层探活)——谈不上 CORS,不必吵
  if (!LOCAL_ORIGIN.test(o)) {
    // 补最要命的盲区:被 CORS 拦掉的请求网关一切正常、日志不吭声,"页面说没应答"和"真没应答"分不开。
    warnOnce('cors:' + o, `CORS 拒了来源 ${o}(${req.method} ${req.url})——不在本机白名单里,浏览器会把这单整个丢掉`);
    return false;
  }
  res.setHeader('access-control-allow-origin', o);
  res.setHeader('vary', 'origin');
  res.setHeader('access-control-allow-headers', 'content-type, x-ctl-token');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
  // 预检缓存 60 秒;原来 600 会让浏览器把十分钟前的判定存着,服务端改了传不过去。
  res.setHeader('access-control-max-age', '60');
  return true;
}

function publicStatus(cfg) {
  const view = cfg.upstream ? cfg : cfgMod.active(cfg);
  const up = view.upstream || { id: null, name: '', preset: null, apiType: 'openai', baseUrl: '', model: '', reasoning: 'auto', keys: [] };
  return {
    v: VERSION,
    bind: cfg.bind,
    port: cfg.port,
    pid: process.pid,
    uptime: Math.round(process.uptime()),
    upstream: {
      id: up.id,
      name: up.name,
      preset: up.preset || null,
      apiType: up.apiType,
      baseUrl: up.baseUrl,
      model: up.model,
      supported: !!VENDORS[up.apiType],
    },
    // 已接出口清单:页面当场判类型有没有出口,不必保存后吃 502。
    apiTypes: Object.keys(VENDORS),
    activeUpstreamId: cfg.activeUpstreamId,
    failover: cfg.failover !== false,
    // 钥匙只报有没有,不报账号名以外的东西;账号名不是密钥。
    keyAccount: view.keyAccount,
    hasKey: !!(view.keyAccount && vault.has(view.keyAccount)),
    upstreams: cfg.upstreams.map(u => ({
      id: u.id, name: u.name, preset: u.preset, apiType: u.apiType,
      baseUrl: u.baseUrl, model: u.model, models: u.models || [], reasoning: u.reasoning, keyId: u.keyId,
      active: u.id === cfg.activeUpstreamId,
      keys: u.keys.map(k => ({ id: k.id, label: k.label || k.account, invalid: !!k.invalid, has: vault.has(k.account) })),
    })),
    models: cfg.models,
    // 四格各有用途:value 是当前档(认不出退回默认),applies 只说 openai 兼容出口,verified 由 presetOk 判并在开关旁照实写。
    reasoning: {
      value: thinking.VALUES.includes(up.reasoning) ? up.reasoning : thinking.DEFAULT,
      options: thinking.VALUES,
      default: thinking.DEFAULT,
      applies: up.apiType === 'openai',
      verified: thinking.presetOk(view),
      preset: up.preset || null,
    },
    // 账本路径在这儿,聚合不在:status 是 4 秒轮询,聚合是 O(行数),挂上来会每次自刷扫全部月份。
    usageDir: ledger.DIR,
  };
}

async function ctl(req, res, url) {
  const preflight = req.method === 'OPTIONS';
  cors(req, res);
  if (preflight) { res.writeHead(204); return res.end(); }

  const cfg = cfgMod.read();
  if (!same(req.headers['x-ctl-token'] || bearer(req.headers.authorization), cfgMod.ctlToken())) {
    warnOnce('400:' + (req.headers.origin || '-') + url.pathname,
      `控制口令不对(${req.method} ${url.pathname} · 来源 ${req.headers.origin || '非浏览器'})`);
    return json(res, 401, { ok: false, error: '控制口令不对' });
  }

  const p = url.pathname.replace(/\/+$/, '') || '/__ctl';

  try {
    if (req.method === 'GET' && p === '/__ctl/status') return json(res, 200, { ok: true, status: publicStatus(cfg) });
    if (req.method === 'GET' && p === '/__ctl/presets') return json(res, 200, { ok: true, presets: cfgMod.PRESETS });
    if (req.method === 'GET' && p === '/__ctl/config') return json(res, 200, { ok: true, config: cfg });
    if (req.method === 'GET' && p === '/__ctl/log') {
      const n = Math.min(Number(url.searchParams.get('tail')) || 200, 400);
      return json(res, 200, { ok: true, lines: log.recent(n) });
    }
    if (req.method === 'GET' && p === '/__ctl/key') {
      const view = cfgMod.active(cfg);
      return json(res, 200, { ok: true, account: view.keyAccount, has: !!(view.keyAccount && vault.has(view.keyAccount)) });
    }
    if (req.method === 'POST' && p === '/__ctl/key') {
      const b = await readJson(req);
      const view = cfgMod.active(cfg);
      const account = b.account || view.keyAccount;
      if (!account) return json(res, 400, { ok: false, error: '当前上游还没有钥匙,先在钥匙面板加一把' });
      const r = await vault.put(account, String(b.secret || ''));
      if (r.ok) dropKey(account);   // 换钥匙后立刻失效,不等 TTL
      return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, has: true } : r);
    }
    if (req.method === 'DELETE' && p === '/__ctl/key') {
      const view = cfgMod.active(cfg);
      if (!view.keyAccount) return json(res, 400, { ok: false, error: '当前上游没有钥匙' });
      const r = vault.del(view.keyAccount);
      dropKey(view.keyAccount);
      return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, has: false } : r);
    }
    if (req.method === 'PUT' && p === '/__ctl/config') return json(res, 200, putConfig(await readJson(req), cfg));
    // 聚合在服务端、形状固定:页面没有文件系统权是结构性事实,自由 group by 会让"一轮/哪列算钱"出现第二处定义。
    if (req.method === 'GET' && p === '/__ctl/usage') {
      // 月份数与明细条数设上限:页面能反复拉,months=99999 会把整个账本读进内存。
      const months = Math.min(Math.max(Number(url.searchParams.get('months')) || 3, 1), 24);
      const tail = Math.min(Math.max(Number(url.searchParams.get('tail')) || 100, 1), 500);
      const r = ledger.read({ months });
      const agg = ledger.aggregate(r.rows, { prices, tail });
      return json(res, 200, {
        ok: true,
        files: { dir: ledger.DIR, months: r.files, trash: r.trash, unknown: r.unknown },
        // 钱的出处与核对日期一起给:没有 as-of 日期的金额是会静默过期的谎。
        prices: { snapshot: prices.SNAPSHOT, source: prices.SOURCE, currency: 'USD', peakUTC: prices.PEAK_UTC },
        ...agg,
      });
    }
    // 只删整月绝不截断:截断丢掉最近(最想留的),整月删看得见说得清;移 trash 30 天,"删过"也追加进账本。
    if (req.method === 'POST' && p === '/__ctl/usage/prune') {
      const b = await readJson(req);
      const months = Array.isArray(b.months) ? b.months.slice(0, 24).map(String) : [];
      if (!months.length) return json(res, 400, { ok: false, error: '要清理哪几个月?一个都没给' });
      const r = ledger.prune(months);
      if (r.moved.length) log.info(`账本按月清理:移走 ${r.moved.map(x => x.month).join(' ')}`);
      // missing/refused 都省不得:用户勾的月"没找到"和"被拒绝"是两件事,只回完成会让他以为删掉了。
      return json(res, 200, { ok: true, ...r, trashDir: ledger.TRASH, trashDays: ledger.TRASH_DAYS });
    }
    // 票只有网关能发,生命周期必须跟网关进程一致;启动器自己造票会变成永不过期的通行证。
    if (req.method === 'POST' && p === '/__ctl/kiro/ticket') {
      // port 给实际在听的那个口不是 cfg.port(AGENT_API_PORT 会不同);今天没人读,但"看着权威值却错"的字段是陷阱。
      // for 不认识的直接拒,不折默认值:一次拼错会变成永久错归属,而账本上跟真的一样;不给体=老启动器=cli。
      const b = await readJson(req);
      if (b.for !== undefined && !kiroTicket.FOR.includes(b.for)) {
        return json(res, 400, { ok: false, error: `不认识的取票方 ${JSON.stringify(b.for)}(只有 ${kiroTicket.FOR.join(' / ')})` });
      }
      return json(res, 200, { ok: true, ticket: kiroTicket.issue(b.for), port: PORT });
    }
    // 两份一起给:网关这份答"拦下什么",preload 那份答"漏了什么"(漂移唯一信号);只看第一份分不清没记和没发。
    if (req.method === 'GET' && p === '/__ctl/kiro/trace') {
      const n = Math.min(Number(url.searchParams.get('tail')) || 100, 400);
      return json(res, 200, {
        ok: true,
        egress: kiroEgress.tail(n),
        unmatched: kiroEgress.unmatched(n),
        files: { egress: kiroEgress.FILE, unmatched: kiroEgress.UNMATCHED },
      });
    }
    if (req.method === 'POST' && p === '/__ctl/test') return await testUpstream(res, cfgMod.active(cfg));
    if (req.method === 'GET' && p === '/__ctl/history') return json(res, 200, { ok: true, events: history.tail(50) });
    if (req.method === 'POST' && p === '/__ctl/rollback') {
      const b = await readJson(req);
      const r = history.rollback(String(b.ts || ''));
      if (r.ok) { dropKey(null); log.info('配置已回滚'); }
      return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, status: publicStatus(r.config) } : r);
    }
    if (req.method === 'POST' && p === '/__ctl/failover') {
      const b = await readJson(req);
      if (typeof b.on !== 'boolean') return json(res, 400, { ok: false, error: 'on 必须是 true 或 false' });
      const next = cfgMod.write({ failover: b.on });
      history.append({ action: 'edit', from: String(cfg.failover !== false), to: String(b.on), by: 'user', snap: cfg });
      return json(res, 200, { ok: true, failover: next.failover });
    }
    if (req.method === 'POST' && p === '/__ctl/upstreams') return json(res, 200, await upstreamsCtl(await readJson(req), cfg));
    if (req.method === 'POST' && p === '/__ctl/keys') return json(res, 200, await keysCtl(await readJson(req), cfg));
    if (req.method === 'POST' && p === '/__ctl/models') return json(res, 200, await modelsCtl(await readJson(req), cfg));
    return json(res, 404, { ok: false, error: `未知控制路径 ${req.method} ${p}` });
  } catch (e) {
    log.err(`控制面 ${p}: ${e.message}`);
    return json(res, 400, { ok: false, error: e.message });
  }
}

// 密钥以明文 Bearer 发出,http 等于交给路上每一跳;只给自建上游留回环口子。
const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;

// 只校验不写:上游存档那条路要先验证再整表落盘,写在这里会把"校验"变成"顺手改了当前上游"。
function checkConfig(patch) {
  if (patch.bind !== undefined || patch.port !== undefined) {
    return '绑定地址与端口改动需要重启网关,阶段 1 不支持在线改';
  }
  // IDE 开关只由 kiro/ide.js 动,这里一律拒:口是启动时绑的,配置说开着没人听会造成半开状态;写设置前必须先证明口上是我们。
  if (patch.kiro && patch.kiro.ide !== undefined) {
    return 'IDE 面请用 `node gateway/kiro/ide.js --on|--off`,开完要重启网关';
  }
  if (patch.upstream) {
    const u = patch.upstream;
    if (u.preset && !cfgMod.PRESETS[u.preset]) return `不认识预设 ${u.preset}`;
    // 档位值校验住在这儿:write() 只按字段名白名单挑不校验值,拼错的档会被写进配置再悄悄退回 auto。
    if (u.reasoning !== undefined && !thinking.VALUES.includes(u.reasoning)) {
      return `思考档位只能是 ${thinking.VALUES.join(' / ')}`;
    }
    if (u.baseUrl !== undefined && u.baseUrl !== '') {
      let parsed = null;
      try { parsed = new URL(String(u.baseUrl).trim()); } catch { /* 交给下面统一报错 */ }
      if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
        return '上游地址必须是 http(s):// 开头的完整地址';
      }
      if (parsed.protocol === 'http:' && !LOOPBACK_HOST.test(parsed.hostname)) {
        return '上游地址只允许 https;http 仅限本机回环(自建上游)';
      }
    }
  }
  return null;
}

function putConfig(patch, cfg) {
  const why = checkConfig(patch);
  if (why) return { ok: false, error: why };
  const next = cfgMod.write(patch);
  dropKey(null);
  log.info('配置已更新');
  history.append({ action: 'edit', from: cfg.activeUpstreamId, to: next.activeUpstreamId, by: 'user', snap: cfg });
  return { ok: true, status: publicStatus(next) };
}

function freshId(prefix, used) {
  for (let i = 1; i < 1000; i++) {
    const id = prefix + i;
    if (!used.has(id)) return id;
  }
  return null;
}

// 增 / 改 / 删 / 设为当前。op 不给时:带 id 且已存在 = 改,否则 = 增。
async function upstreamsCtl(b, cfg) {
  const list = cfg.upstreams.map(u => Object.assign({}, u, { keys: u.keys.slice() }));
  const used = new Set(list.map(u => u.id));
  const op = b.op || (b.id && used.has(b.id) ? 'update' : 'add');

  if (op === 'use') {
    if (!used.has(b.id)) return { ok: false, error: `没有这套上游 ${b.id}` };
    const next = cfgMod.write({ activeUpstreamId: b.id });
    history.append({ action: 'switch', from: cfg.activeUpstreamId, to: b.id, by: 'user', snap: cfg });
    log.info(`切换上游 ${cfg.activeUpstreamId} → ${b.id}`);
    return { ok: true, status: publicStatus(next) };
  }
  if (op === 'remove') {
    if (list.length < 2) return { ok: false, error: '最后一套上游不能删' };
    const rest = list.filter(u => u.id !== b.id);
    if (rest.length === list.length) return { ok: false, error: `没有这套上游 ${b.id}` };
    const active = cfg.activeUpstreamId === b.id ? rest[0].id : cfg.activeUpstreamId;
    const next = cfgMod.write({ upstreams: rest, activeUpstreamId: active });
    history.append({ action: 'edit', from: b.id, to: null, by: 'user', snap: cfg });
    return { ok: true, status: publicStatus(next) };
  }

  const up = op === 'update' ? list.find(u => u.id === b.id) : null;
  if (op === 'update' && !up) return { ok: false, error: `没有这套上游 ${b.id}` };
  const id = up ? up.id : (cfgMod.ID_RE.test(b.id || '') && !used.has(b.id) ? b.id : freshId('u', used));
  if (!id) return { ok: false, error: '上游太多了' };
  const draft = Object.assign({}, up || {}, {
    id, name: b.name || (up && up.name) || id,
    preset: b.preset || (up && up.preset) || 'custom',
    apiType: b.apiType || (up && up.apiType) || 'openai',
    baseUrl: b.baseUrl != null ? b.baseUrl : (up ? up.baseUrl : ''),
    model: b.model != null ? b.model : (up ? up.model : ''),
    models: Array.isArray(b.models) ? b.models : ((up && up.models) || []),
    reasoning: b.reasoning || (up && up.reasoning) || 'auto',
  });
  const why = checkConfig({ upstream: draft });
  if (why) return { ok: false, error: why };
  const idx = list.findIndex(u => u.id === id);
  if (idx >= 0) list[idx] = Object.assign(up, draft); else list.push(draft);
  const next = cfgMod.write({ upstreams: list });
  history.append({ action: 'edit', from: up ? up.id : null, to: id, by: 'user', snap: cfg });
  return { ok: true, status: publicStatus(next) };
}

// 钥匙只写不读:新增把密钥放进钥匙串,配置里只留账号名;失效/选用只改标记。
async function keysCtl(b, cfg) {
  const list = cfg.upstreams.map(u => Object.assign({}, u, { keys: u.keys.slice() }));
  const up = list.find(u => u.id === (b.upstreamId || cfg.activeUpstreamId));
  if (!up) return { ok: false, error: '没有这套上游' };

  if (b.op === 'invalid' || b.op === 'use' || b.op === 'remove') {
    const k = up.keys.find(x => x.id === b.id);
    if (!k) return { ok: false, error: '没有这把钥匙' };
    const oldKeyId = up.keyId;
    if (b.op === 'invalid') k.invalid = b.invalid !== false;
    if (b.op === 'use') up.keyId = k.id;
    if (b.op === 'remove') {
      up.keys = up.keys.filter(x => x.id !== k.id);
      if (up.keyId === k.id) {
        const nextKey = up.keys.find(x => !x.invalid) || up.keys[0] || null;
        up.keyId = nextKey ? nextKey.id : null;
      }
    }
    const next = cfgMod.write({ upstreams: list });
    let warning = null;
    if (b.op === 'remove') {
      const r = vault.del(k.account);
      if (!r.ok) warning = r.error;
      dropKey(k.account);
    }
    history.append({ action: 'key', from: oldKeyId, to: b.op === 'remove' ? null : k.id, by: 'user', snap: cfg });
    return { ok: true, status: publicStatus(next), ...(warning ? { warning } : {}) };
  }

  const secret = String(b.secret || '');
  const id = freshId('k', new Set(up.keys.map(k => k.id)));
  const account = `up-${up.id}-${id}`;
  const r = await vault.put(account, secret);
  if (!r.ok) return r;
  up.keys.push({ id, account, label: b.label ? String(b.label).slice(0, 40) : account, invalid: false });
  if (!up.keyId) up.keyId = id;
  dropKey(account);
  const next = cfgMod.write({ upstreams: list });
  history.append({ action: 'key', from: null, to: `${up.id}/${id}`, by: 'user', snap: cfg });
  return { ok: true, status: publicStatus(next) };
}

// 模型目录:用这套上游的钥匙问上游 /models;只回 ID,不回密钥,也不落盘。
async function modelsCtl(b, cfg) {
  const up = b.upstreamId ? cfg.upstreams.find(u => u.id === b.upstreamId) : null;
  if (b.upstreamId && !up) return { ok: false, error: '没有这套上游' };
  const baseUrl = String((b.baseUrl || (up ? up.baseUrl : '')) || '').trim();
  const apiType = b.apiType || (up ? up.apiType : 'openai');
  if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: '先填接口地址(http/https)' };
  let secret = typeof b.secret === 'string' ? b.secret : '';
  if (!secret && up) {
    const k = up.keys.find(x => x.id === up.keyId) || up.keys.find(x => !x.invalid);
    if (k) secret = vault.get(k.account) || '';
  }
  if (!secret) return { ok: false, error: '这套上游还没有可用的钥匙' };
  const url = baseUrl.replace(/\/+$/, '') + '/models';
  const headers = apiType === 'anthropic'
    ? { 'x-api-key': secret, 'anthropic-version': '2023-06-01', accept: 'application/json' }
    : { authorization: `Bearer ${secret}`, accept: 'application/json' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20000);
  let r, text = '';
  try {
    r = await fetch(url, { headers, signal: ac.signal });
    text = await r.text();
  } catch (e) {
    return { ok: false, error: `连不上模型目录:${e.name === 'AbortError' ? '超时' : e.message}` };
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = JSON.parse(text); } catch { /* 上游可能回文本错误 */ }
  if (!r.ok) {
    const d = data && (data.error || data.message);
    const detail = typeof d === 'string' ? d : (d && (d.message || JSON.stringify(d))) || text.slice(0, 300);
    return { ok: false, error: `上游返回 ${r.status}:${String(detail).slice(0, 300)}` };
  }
  const raw = Array.isArray(data) ? data : ((data && (data.data || data.models)) || []);
  const ids = [...new Set(raw
    .map(x => typeof x === 'string' ? x : (x && (x.id || x.name)))
    .filter(x => typeof x === 'string' && x)
    .map(x => x.slice(0, 120)))].slice(0, 500);
  if (!ids.length) return { ok: false, error: '上游没有返回模型列表' };
  return { ok: true, upstreamId: up ? up.id : null, models: ids };
}

async function testUpstream(res, cfg) {
  const src = upstreamOf(cfg);
  if (src.err) return json(res, 200, { ok: false, error: src.err });
  const t0 = Date.now();
  let text = '', err = null;
  const sess = seam.session({
    model: cfg.upstream.model,
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 1,
    temperature: 0,
    stream: false,
  });
  const k = seam.sink(e => {
    if (e.type === 'text') text += e.text;
    if (e.type === 'error') err = e.message;
  });
  await src.vendor.run(sess, src.up, k);
  return json(res, 200, err
    ? { ok: false, error: err, ms: Date.now() - t0 }
    : { ok: true, ms: Date.now() - t0, model: cfg.upstream.model, reply: text.slice(0, 60) });
}

// 启动时迁一次:read() 只在内存里折形状,不落盘;不在这里迁,v1 文件会一直是 v1,每次启动都再备份一份。
const boot = cfgMod.migrate();
if (boot.migrated) log.info(`配置已从 v1 迁到 v2,原文件备份在 ${boot.backup}`);
const cfg0 = boot.cfg;
// 故意不读 PORT:那是控制台端口,继承会抢同一口;端口归属由本服务配置说了算,托管层喂 PORT 也不认。
const PORT = Number(process.env.AGENT_API_PORT) || cfg0.port || 20900;
const BIND = '127.0.0.1';

// 每个来源只报一次:CORS 毛病全看 origin,而它是网关卡看不见、页面说不清的。
const _origins = new Set();
function noteOrigin(req) {
  const o = req.headers.origin;
  if (!o || _origins.has(o)) return;
  _origins.add(o);
  log.info(`首个来源 ${o}(${req.method} ${req.url.split('?')[0]})`);
}

function handle(req, res, role) {
  const url = new URL(req.url, `http://${BIND}:${PORT}`);
  noteOrigin(req);

  // IDE 面没有控制面:那个口连凭据都没有,少开一扇门少一份论证,也不该从谁都能连的口问口令。
  if (role && url.pathname.startsWith('/__ctl/')) {
    return kiroFace.error(res, 404, `agent-api: IDE 面没有控制面(${req.method} ${url.pathname})`, 'ResourceNotFoundException');
  }

  if (url.pathname === '/__ctl/health') {
    // 不认口令(托管层探活),但要放行本机 CORS,否则浏览器把答案当失败丢掉。
    cors(req, res);
    return json(res, 200, { ok: true, service: 'agent-api', v: VERSION, pid: process.pid });
  }
  const work = url.pathname.startsWith('/__ctl/') ? ctl(req, res, url) : data(req, res, url, role);
  Promise.resolve(work).catch(e => {
    log.err(`${req.method} ${url.pathname}: ${e.message}`);
    // 兜底要说对方听得懂的话:控制面 {ok},数据面 {type:error},IDE 用 AWS 信封;回错形状会盖住病根。
    if (!url.pathname.startsWith('/__ctl/')) {
      const hit = pickFace(req.method, url.pathname, req.headers);
      if (hit) return hit.face.error(res, 500, e.message, 'api_error');
      if (role) return kiroFace.error(res, 500, e.message, 'InternalServerException');
    }
    json(res, 500, { ok: false, error: e.message });
  });
}

// 两个回环地址族都听且仅限回环:macOS 先把 localhost 解析到 IPv6,只监听 IPv4 会出现同一浏览器一边通一边不通,且日志一条不留。
const ADDRS = ['127.0.0.1', '::1'];

// role 是口的身份;IDE 两个口只在 kiro.ide.enabled 为真时开,默认关——多两个口就多两块要论证的地。
const IDE = cfg0.kiro.ide;
const MOUTHS = [{ port: PORT, role: null, label: '主口' }];
if (IDE.enabled) {
  MOUTHS.push({ port: IDE.krsPort, role: 'krs', label: 'IDE KRS 口' });
  MOUTHS.push({ port: IDE.cpsPort, role: 'cps', label: 'IDE CPS 口' });
}

// 落定(绑上或报错)与绑上分开数:只数落定会因两族都 EADDRINUSE 而宣布成功;现在每个口各数各的,IDE 绑不上不拖垮主口。
for (const m of MOUTHS) { m.settled = 0; m.listening = 0; m.finished = false; }
let pending = MOUTHS.length;

function shutdown() {
  for (const s of servers) { try { s.close(); } catch { /* 已关 */ } }
}

function up() {
  cfgMod.ctlToken();   // 起手就把口令备好:页面要通过托管层来取它
  // 留痕超了就截一次;放启动时而非定时器,多一个后台定时器就多一处"它还在跑吗"。
  kiroEgress.trim();
  // 启动时清 trash 里超 30 天的:没有自动清理、没有 KEEP_MONTHS,账本默认永久保留,删哪月只能由人勾。
  ledger.sweep();
  // v2 配置没有顶层 upstream/keyAccount:启动日志必须走 active() 折出来的当前上游,否则起手就 TypeError。
  const act = cfgMod.active(cfg0);
  const has = vault.has(act.keyAccount);
  log.info(`Agent API 网关起在 http://${BIND}:${PORT} 与 http://[::1]:${PORT}(${act.upstream.preset || 'custom'} · ${act.upstream.model || '未选模型'}${has ? '' : ' · 还没写钥匙'})`);
  if (cfg0.bind !== BIND) log.warn(`配置里写的是 ${cfg0.bind},网关只绑回环,已忽略`);
  // 每次启动都说:这个口没票,本机任何进程都能花上游密钥;明知故犯的代价需要被记住。
  if (IDE.enabled) log.warn('IDE 面没有凭据:那两个口只绑回环,本机任何进程都能用它花你的上游密钥');
}

const settle = (m, ok) => {
  if (ok) m.listening++;
  if (m.finished || ++m.settled < ADDRS.length) return;
  m.finished = true;
  if (!m.listening) {
    if (m.role) {
      // IDE 绑不上不是启动失败,但端点已指向时 AI 就没了;用 err 级并写后果,免得被当 IPv6 噪音略过。
      log.err(`${m.label}(${m.port})没绑上 —— 端点已指向它的话,IDE 的 AI 现在不可用`);
    } else {
      log.err(`回环 ${ADDRS.join(' 与 ')} 都没绑上 ${m.port},网关没起来(端口多半被另一个网关占着)`);
      process.exitCode = 1;
    }
  } else if (m.role) {
    log.info(`${m.label}在 http://${BIND}:${m.port}(IDE 面:只绑回环、不要票)`);
  }
  if (--pending) return;
  // 主口没起来就是启动失败;IDE 会攥着句柄,不能再靠事件循环空转退出,必须显式收摊,否则托管层以为还在跑。
  if (!MOUTHS[0].listening) return shutdown();
  up();
};

const servers = [];
for (const m of MOUTHS) {
  for (const addr of ADDRS) {
    const s = http.createServer((req, res) => handle(req, res, m.role));
    s.on('clientError', (e, sock) => { try { sock.destroy(); } catch { /* 已断 */ } });
    // 某一族绑不上(极少数环境禁 IPv6)不该拖垮整个口:记一条,另一族照常服务。
    s.on('error', e => { log.warn(`${m.label} 回环 ${addr}:${m.port} 监听失败:${e.message}`); settle(m, false); });
    servers.push(s);
    s.listen(m.port, addr, () => settle(m, true));
  }
}

process.on('unhandledRejection', e => log.err(`未处理的拒绝: ${e && e.message}`));
