// 拦截清单:唯一知道哪些请求归我们、归了之后怎么办的地方,preload 与网关都读它;两边各写会改一边漏一边,症状是请求被改写进来网关却回 404。
// 处置(act)也长在这张表上,不能另写一份:加路由忘改那行会把请求当对话走缝,客户端拿到 400。
// 这一版 KAS 走 AWS JSON:所有操作 POST <host> /,操作名只在 x-amz-target;只按路径匹配必然静默漏掉推理请求,钱花在 Kiro 上。
// 按 2026-09-28 kiro-unmatched.log 复核;遥测没有证据支撑,不写规则(写了也是永不命中的假保护)。

// 身份探针名字故意不叫 /__kiroapi_identity,免得残留监听替我们回答;应答体放这里,因为 misc 答、bridge 核,两处共用一个事实。
const IDENTITY_PATH = '/__agentapi_kiro_identity';
const IDENTITY_BODY = { proxy: 'agent-api', role: 'kiro' };

// 比对基准也要两处(桥自检、ide --on);比整份并按 key 排序,少比一个字段就多一个别人也能满足的空子。
const canon = o => Object.keys(o).sort().map(k => [k, o[k]]);
const IDENTITY_WANT = JSON.stringify(canon(IDENTITY_BODY));

// 两个地方都要问这一个问题,所以答案也只该有一处。
function isIdentity(text) {
  try { return JSON.stringify(canon(JSON.parse(text))) === IDENTITY_WANT; }
  catch { return false; }
}

// 票头:preload 写、server.js 认,两边约定收在这里。
const TICKET_HEADER = 'x-agentapi-ticket';

// 原主机名头:preload 改写会删 host,网关看不见原主机名;转发要给 AWS 发回原来那个(SigV4 签的就是它),不带就没有目标。
const ORIGIN_HEADER = 'x-agentapi-origin-host';

// 区域只要求 [a-z0-9-]+,不卡死 us-east-1:卡死会让换写法时静默直连 Kiro;这个正则也是转发目标的闸门。
const HOST = /^(?:runtime|management|telemetry)\.[a-z0-9-]+\.kiro\.dev$/i;


// 两个拼法都认:x-amzn-target 是错的,但 nexus 对着真实客户端撞出来也读它;认错代价为零,不认的代价是整条请求认不出来。
const TARGET_HEADERS = ['x-amz-target', 'x-amzn-target'];

// 取法只此一处,必须认三种形状:fetch Headers(.get 大小写不敏感)、普通头对象(大小写不敏感找)、空(返回空串);各写一遍迟早漏别名。
function target(headers) {
  const h = headers;
  if (!h) return '';
  try {
    if (typeof h.get === 'function') {
      for (const k of TARGET_HEADERS) { const v = h.get(k); if (v) return String(v); }
      return '';
    }
    for (const key of Object.keys(h)) {
      if (!TARGET_HEADERS.includes(key.toLowerCase())) continue;
      if (h[key]) return String(h[key]);
    }
  } catch { /* 取不动就当没有:见上,这条不能抛 */ }
  return '';
}

// 处置:seam 走缝;local 本地伪造;discard 本地回 200 丢弃;forward 拦下再由网关原样转发;pass 不改写、故意不碰。
// pass 是补的:preload 只按"拦没拦住"记,故意放行与协议漂移漏掉的都躺在 unmatched 里,人会被引去修不存在的漏洞。pass 不记(除非 TRACE),漏拦照记。
// GenerateAssistantResponse 唯一计费走缝;ListAvailableModels 放出去列的是它的模型;InvokeMCP 要留痕转发;activity 每 3 秒上传完整对话;featureconfig 开关没生效时照样发所以 pass。
// 一键关(kiro.webSearch)只改走哪条路,不改判定:请求永远被拦下,否则"关"就成了直连 AWS 且再也看不见它出去过。
const ROUTES = [
  { act: 'seam', kind: 'chat', target: 'KiroRuntimeService.GenerateAssistantResponse' },
  { act: 'local', kind: 'misc', target: 'KiroControlPlaneBearerService.ListAvailableModels' },
  // 额度查询原先漏了会直连官方、不进留痕;应答由 misc.js 本地伪造。
  // 认两种写法:Smithy 带 HTTP trait GET /Get-Usage-Limits,只写 target 会悄悄直连且不进留痕;一行两种认法,同 InvokeMCP。
  { act: 'local', kind: 'usage', target: 'KiroControlPlaneBearerService.GetUsageLimits',
    method: 'GET', path: '/Get-Usage-Limits' },
  // 模型降级偏好:放出去 KAS 会从官方拿到降级链;本地空 map 返回空链,没有降级比降级到官方安全;同样 target+路径两种认法。
  { act: 'local', kind: 'prefs', target: 'KiroControlPlaneBearerService.GetUserPreference',
    method: 'GET', path: '/Get-User-Preference' },
  // 遥测丢弃:OTLP 只看状态码,200 即视为已导出;非 2xx 会让它把整批数据留在内存反复重发。
  { act: 'discard', kind: 'telemetry', method: 'POST', path: '/v1/metrics' },
  { act: 'discard', kind: 'telemetry', method: 'POST', path: '/v1/traces' },
  // InvokeMCP 两种写法写在同一行:分两行就是同一操作两份 act,症状是表里看着有、实际没命中。
  { act: 'forward', kind: 'mcp', target: 'KiroRuntimeService.InvokeMCP', method: 'POST', path: '/mcp' },

  { act: 'discard', kind: 'activity', method: 'POST', path: '/agents/activity' },
  { act: 'pass', kind: 'featureconfig', target: 'KiroRuntimeService.GetFeatureConfiguration' },

  // 路径表这一版 KAS 走不到,留着防回退旧协议时直接漏到 AWS(看起来一切正常,只是没走网关)。
  // 实测有客户端 POST /mcp 不带 target(同一秒既有 held InvokeMCP 又有 bypass /mcp,且没有尾斜杠),所以 InvokeMCP 同时带 target 与 path,一分叉就会表里有、实际没命中。
  // /mcp/stream 没加:留痕里从没出现,没有证据的规则是永不命中的假保护。
  { act: 'seam', kind: 'chat', method: 'POST', path: '/generateAssistantResponse' },
  { act: 'seam', kind: 'chat', method: 'POST', path: '/SendMessageStreaming' },
  { act: 'local', kind: 'misc', method: 'GET', path: '/List-Available-Models' },
  { act: 'local', kind: 'probe', method: 'GET', path: IDENTITY_PATH },
];

// target 表从同一份清单长出来,手抄第二份就又回到两张表。
const BY_TARGET = {};
for (const r of ROUTES) if (r.target) BY_TARGET[r.target] = r;

// 比对前必须去尾斜杠:awsJson 序列化器会补 /,精确比对必然落空,落空会掉进兜底,轻则留痕全是 sniffed,重则被答 {} 成空回复;全斜杠归一到 /。
function norm(p) {
  const cut = String(p || '').replace(/\/+$/, '');
  return cut || '/';
}

// 先查 target 再扫路径:这一版 KAS 全是 POST /,路径分不开;探针没 target,靠路径命中。null = 不认识,应回 404。
function route(method, pathname, target) {
  if (target && BY_TARGET[target]) return BY_TARGET[target];
  const p = norm(pathname);
  for (const r of ROUTES) if (r.method && r.method === method && norm(r.path) === p) return r;
  return null;
}

// pass 不认领:我们不碰它,也答不了它。
function kind(method, pathname, target) {
  const r = route(method, pathname, target);
  return r && r.act !== 'pass' ? r.kind : null;
}

// 网关侧认领之后怎么办,见上面的处置表。
function act(method, pathname, target) {
  const r = route(method, pathname, target);
  return r ? r.act : null;
}

/* preload 侧:这条出线的请求要不要改写到回环。 */
function intercept(method, pathname, target) {
  const r = route(method, pathname, target);
  return !!r && r.act !== 'pass';
}

// IDE 是被端点指过来的,每个请求都到门口,所以表外必须答点什么;CLI 由 preload 只挑清单,表外不存在。
// forward 在 IDE 上先 held(回空+留痕):转发要把 IDE 真凭据发出去,先看清它发什么;pass/表外答 {}(nexus 实测形状),否则 Node 挂着没人应答的请求。
function ideAct(method, pathname, target) {
  const r = route(method, pathname, target);
  if (!r || r.act === 'pass') return 'bypass';
  if (r.act === 'forward') return 'held';
  return r.act;                     // local / discard / seam 三档两个口一个样
}

// 主机命中 Kiro 却不认识的判定留在 preload(只有它看得见主机名);那是协议漂移漏请求的唯一信号。

module.exports = {
  IDENTITY_PATH, IDENTITY_BODY, IDENTITY_WANT, isIdentity, TICKET_HEADER, ORIGIN_HEADER,
  TARGET_HEADERS, target, HOST,
  ROUTES, route, kind, act, intercept, ideAct,
};
