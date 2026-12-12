// 非机密配置:落盘 ~/.agentapi/config.json(0600),铁律是永不保存密钥,密钥只进系统钥匙串(guard/vault.js)。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// AGENT_API_HOME 只用于同机第二实例;不能用 HOME 代替:macOS security 靠 HOME 定位登录钥匙串,换掉后任何密钥都查不到,症状却是"未配置上游密钥"。
const DIR = process.env.AGENT_API_HOME
  ? path.resolve(process.env.AGENT_API_HOME)
  : path.join(os.homedir(), '.agentapi');
const FILE = path.join(DIR, 'config.json');
const TOKEN_FILE = path.join(DIR, 'ctl.token');

// 厂家预设只是默认值,baseUrl 写到 /v1;vision/reasoning 未写一律按 false,宁可少显示也不给错的把握。
// vision 按预设判不按模型判,deepseek:true 是 2026-10-17 vision-probe 实测;reasoning 只认文档证据,当前仅 DeepSeek 经 reasoning-probe 实测。
const PRESETS = {
  deepseek:  { label: 'DeepSeek',   apiType: 'openai', baseUrl: 'https://api.deepseek.com/v1',                        model: 'deepseek-v4-flash', reasoning: true, vision: true },
  anthropic: { label: 'Anthropic',  apiType: 'anthropic', baseUrl: 'https://api.anthropic.com/v1',                     model: 'claude-sonnet-5', vision: true },
  openai:    { label: 'OpenAI',     apiType: 'openai', baseUrl: 'https://api.openai.com/v1',                          model: 'gpt-5',           vision: true },
  moonshot:  { label: 'Moonshot',   apiType: 'openai', baseUrl: 'https://api.moonshot.cn/v1',                         model: 'kimi-k2-0905-preview' },
  qwen:      { label: '通义千问',    apiType: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',  model: 'qwen3-max' },
  glm:       { label: '智谱 GLM',    apiType: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',               model: 'glm-4.6' },
  grok:      { label: 'xAI Grok',   apiType: 'openai', baseUrl: 'https://api.x.ai/v1',                                model: 'grok-4',          vision: true },
  bytedance: { label: '火山方舟',    apiType: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',           model: '' },
  tencent:   { label: '腾讯混元',    apiType: 'openai', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',           model: 'hunyuan-turbos-latest' },
  gemini:    { label: 'Gemini',     apiType: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-pro', vision: true },
  custom:    { label: '自定义',      apiType: 'openai', baseUrl: '',                                                model: '' },
};

// 上游存档的 id 只允许这种形状:它会进钥匙串账号名 up-<id>-<keyId>,宽松字符会让两套存档共用一把钥匙。
const ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

function defaults() {
  const p = PRESETS.deepseek;
  return {
    v: 2,
    bind: '127.0.0.1',
    port: 20900,
    // reasoning 跟着 upstream 走:换厂家时必须同进同退,孤立策略会残留错配;auto = 不发任何思考字段,页面必须写成"跟随上游默认"。
    upstreams: [{
      id: 'default', name: p.label, preset: 'deepseek', apiType: p.apiType,
      baseUrl: p.baseUrl, model: p.model, models: [], reasoning: 'auto', keys: [], keyId: null,
    }],
    activeUpstreamId: 'default',
    models: {},            // 客户端请求的模型名 → 上游模型名;未命中则用当前上游的 model
    // 按面可调项不放 upstream;webSearch 默认开(两种情况下请求都被拦截,开是为让证据首次打开页面就可见;搜索词会留本地 0600 痕迹)。
    // ide 默认关:会多两个免凭据回环口,属于需用户点头的口径变化;端口取 20901/20902。
    kiro: { webSearch: true, ide: { enabled: false, krsPort: 20901, cpsPort: 20902 } },
    // 失败自动切换默认开:401/403/429、连不上、超时才切,400 不切;页面给的开关改的就是这一格。
    failover: true,
  };
}

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
}

// 只认白名单字段:比按 key/secret 字样过滤更硬,不认识的字段进不了文件,也不会误伤 keyAccount 这类正当字段。
const FIELDS = ['v', 'bind', 'port', 'upstreams', 'activeUpstreamId', 'models', 'kiro', 'failover'];
const UP_FIELDS = ['id', 'name', 'preset', 'apiType', 'baseUrl', 'model', 'models', 'timeout', 'reasoning', 'keys', 'keyId'];
const KEY_FIELDS = ['id', 'account', 'label', 'invalid'];

// kiro 必须有独立白名单,否则 write() 整格替换会静默冲掉 maxTokens,faces/kiro.js 回落到默认值,症状是空回复 + MAX_TOKENS。
const KIRO_FIELDS = ['maxTokens', 'webSearch', 'forwardTimeoutMs', 'forwardMaxBytes', 'ide'];

// kiro.ide 是嵌套对象,而 pick 只做浅合并,只送 enabled 会把端口冲掉,所以再挑一层白名单。
const IDE_FIELDS = ['enabled', 'krsPort', 'cpsPort'];

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
  return out;
}

function idOk(v) { return typeof v === 'string' && ID_RE.test(v); }

// 钥匙只留引用:secret 这类字段在这里被丢掉,进了文件也读不回来。
function cleanKey(k) {
  if (!k || typeof k !== 'object' || !idOk(k.id)) return null;
  const out = pick(k, KEY_FIELDS);
  out.id = k.id;
  if (typeof out.account !== 'string' || !out.account) out.account = null;
  if (out.label != null) out.label = String(out.label).slice(0, 40);
  out.invalid = !!out.invalid;
  return out;
}

function cleanUpstream(u, fallbackId) {
  const d = defaults().upstreams[0];
  const out = Object.assign({}, d, pick(u, UP_FIELDS));
  out.id = idOk(out.id) ? out.id : fallbackId;
  out.name = String(out.name || out.id).slice(0, 40);
  out.keys = Array.isArray(u && u.keys) ? u.keys.map(cleanKey).filter(Boolean) : [];
  out.keyId = out.keys.some(k => k.id === out.keyId) ? out.keyId : (out.keys[0] ? out.keys[0].id : null);
  /* 模型目录是这套上游可点名的模型 ID;去重、限长,别让脏值进 /v1/models。 */
  out.models = Array.isArray(u && u.models)
    ? [...new Set(u.models.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 120)))].slice(0, 100)
    : [];
  return out;
}

// v1 只有一套上游:折成 id='default' 的一条,钥匙账号沿用旧的 keyAccount,这样旧钥匙串条目不用改名就能继续用。
function fromV1(raw) {
  const d = defaults();
  const u = raw.upstream && typeof raw.upstream === 'object' ? raw.upstream : {};
  const account = typeof raw.keyAccount === 'string' && raw.keyAccount ? raw.keyAccount : 'default';
  return cleanUpstream(Object.assign({}, u, {
    id: 'default',
    name: (PRESETS[u.preset] && PRESETS[u.preset].label) || '默认',
    keys: [{ id: 'k1', account, label: account }],
    keyId: 'k1',
  }), 'default');
}

function loadRaw() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return null; }
}

// 迁移前先备份:v1 文件是唯一能证明"迁之前长什么样"的东西,迁坏了没有它就回不去。
function backupV1(raw) {
  const bak = path.join(DIR, `config.json.bak-v1-${Date.now()}`);
  try {
    fs.writeFileSync(bak, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(bak, 0o600);
  } catch { /* 备份失败不挡迁移:配置仍按读到的形状用,只是少了一份退路 */ }
  return bak;
}

function normalize(raw) {
  const d = defaults();
  const v1 = !raw || raw.v !== 2 || !Array.isArray(raw.upstreams);
  const list = v1
    ? [raw ? fromV1(raw) : d.upstreams[0]]
    : raw.upstreams.map((u, i) => cleanUpstream(u, 'u' + (i + 1))).filter(u => u.id);
  const seen = new Set();
  const upstreams = list.filter(u => (seen.has(u.id) ? false : seen.add(u.id)));
  if (!upstreams.length) upstreams.push(d.upstreams[0]);
  const cfg = Object.assign({}, d, pick(raw, ['bind', 'port', 'kiro', 'failover']));
  cfg.v = 2;
  cfg.upstreams = upstreams;
  const want = raw && raw.activeUpstreamId;
  cfg.activeUpstreamId = upstreams.some(u => u.id === want) ? want : upstreams[0].id;
  cfg.kiro = Object.assign({}, d.kiro, pick(raw && raw.kiro, KIRO_FIELDS));
  cfg.kiro.ide = Object.assign({}, d.kiro.ide, pick(raw && raw.kiro && raw.kiro.ide, IDE_FIELDS));
  // 逐字保留未知键:另一名员工正在往 models 加键,迁移若只认白名单会把那一键静默丢掉。
  cfg.models = Object.assign({}, (raw && raw.models) || {});
  cfg.failover = raw && typeof raw.failover === 'boolean' ? raw.failover : d.failover;
  cfg._migrated = !!(raw && v1);
  return cfg;
}

function read() {
  return normalize(loadRaw());
}

// 落盘形状:去掉 _migrated 这种运行期标记,它不是配置。
function persist(cfg) {
  const out = pick(cfg, FIELDS);
  out.upstreams = cfg.upstreams.map(u => cleanUpstream(u, u.id));
  ensureDir();
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, FILE);
  return read();
}

// 读到 v1 就迁一次并备份;幂等:已经是 v2 的文件不会再备份、也不会改写。
function migrate() {
  const raw = loadRaw();
  if (!raw) return { cfg: persist(defaults()), migrated: false, backup: null };
  const cfg = normalize(raw);
  if (!cfg._migrated) return { cfg, migrated: false, backup: null };
  const backup = backupV1(raw);
  return { cfg: persist(cfg), migrated: true, backup };
}

// 整份覆盖:回滚要的是"当时长什么样",合并会把后来加的上游留下。
function replace(cfg) {
  return persist(normalize(cfg));
}

// 按 id 合并而非整表替换:页面保存时只送改过的字段,不带 keys 的那一格不能把已有的钥匙冲掉。
function mergeUpstreams(cur, patch) {
  const prev = new Map((cur || []).map(u => [u.id, u]));
  const merged = patch.map(u => {
    const old = prev.get(u && u.id) || {};
    const src = Object.assign({}, old, u);
    if (!Array.isArray(u && u.keys)) src.keys = old.keys || [];
    return src;
  });
  return normalize({ v: 2, upstreams: merged }).upstreams;
}

function write(patch) {
  const cur = read();
  const p = pick(patch || {}, FIELDS);
  const cfg = Object.assign({}, cur, p);
  if (p.upstreams) cfg.upstreams = mergeUpstreams(cur.upstreams, p.upstreams);
  if (p.kiro) {
    cfg.kiro = Object.assign({}, cur.kiro, pick(p.kiro, KIRO_FIELDS));
    if (p.kiro.ide) cfg.kiro.ide = Object.assign({}, cur.kiro.ide, pick(p.kiro.ide, IDE_FIELDS));
  }
  if (p.models) cfg.models = Object.assign({}, p.models);      // 模型映射整表替换,便于删条目
  if (typeof p.failover === 'boolean') cfg.failover = p.failover;
  return persist(cfg);
}

// 当前生效的那一套,折成旧的单上游形状:thinking.js 等只认识 cfg.upstream 的调用方不用改。
function active(cfg) {
  const c = cfg || read();
  const u = c.upstreams.find(x => x.id === c.activeUpstreamId) || c.upstreams[0];
  const key = u.keys.find(k => k.id === u.keyId) || u.keys.find(k => !k.invalid) || null;
  return Object.assign({}, c, { upstream: u, keyAccount: key ? key.account : null, activeKey: key });
}

/* 控制面凭据:仅本机、每次安装随机一次;serve.js 的页面通过 /api/services/:n/token 取用 */
function ctlToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  } catch { /* 未生成 */ }
  ensureDir();
  const t = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  fs.chmodSync(TOKEN_FILE, 0o600);
  return t;
}

/* 把客户端请求的模型名映射到上游 */
function resolveModel(requested, cfg) {
  const map = cfg.models || {};
  const active = cfg.upstream || (cfg.upstreams || []).find(u => u.id === cfg.activeUpstreamId);
  if (requested && active && Array.isArray(active.models) && active.models.includes(requested)) return requested;
  const hit = requested && map[requested];
  // 映射项可为字符串或 {preset, model};直接 return 对象会得到 422,且账本显示 [object Object]。
  if (hit) {
    if (typeof hit === 'string') return hit;
    if (hit.model) return hit.model;
  }
  const up = active;
  if (up && up.model) return up.model;
  return requested;
}

module.exports = {
  DIR, FILE, TOKEN_FILE, PRESETS, ID_RE, defaults, read, write, replace, migrate, active,
  ctlToken, resolveModel, ensureDir, normalize,
};
