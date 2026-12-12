// 用量账本:回答"各花了多少"。与 kiro/egress.log(哪些出去过/被拦下过)口径相反,合成一个模块迟早会被"统一"错。
// 账本永不 dedupe、一轮一行、只按整月删;留痕三档去重、2MiB 截头。敏感面:账本只有数字+模型名,留痕含搜索词。
// 三条口径:null≠0(没报 vs 报 0);同请求多份 usage 字段级非零覆盖、绝不 +=(翻倍看不出来),ue 记收了几份作证;只删整月绝不截断。
const fs = require('fs');
const path = require('path');

const config = require('./config');
const log = require('./guard/log');

const DIR = path.join(config.DIR, 'usage');
// 名字只写一遍:回收站路径与扫目录跳过的那项共用,两处各写字面量会把 trash/ 变成不认识的文件。
const TRASH_NAME = 'trash';
const TRASH = path.join(DIR, TRASH_NAME);

// 行形状版本:旧行无法迁移,所以每行自己说按哪套字段解释。
const V = 1;

// 只认月份文件;别的既不算账也不算数,但要在面板原样列出——静默忽略等于替用户做判断。
const MONTH_RE = /^(\d{4})-(\d{2})\.jsonl$/;

// 移走的月份在 trash 待 30 天(无损、可还原):账本删的是不可再生历史,手滑勾错是必然,代价只是磁盘晚回收。
const TRASH_DAYS = 30;

// 客户端可控字符串落盘前截断;它们是 byModel 的键,而那张表要进 innerHTML。
const MAX_NAME = 64;
const MAX_ERR = 160;

// 撞上限却明显没给够的判据,留 10% 余量防误标;真异常(要 20000 只给 8192)差六成,放不过。
const SHORT_RATIO = 0.9;

// 一轮能改的字段白名单;不然落盘形状变成谁都能改。
// up/key 记最终落到哪套上游哪把钥匙,hops 记这一轮自动切了几跳:不在白名单里就写不进账本,页面上看不见切过。
const SETTABLE = ['model', 'asked', 'preset', 'th', 'note', 'up', 'key', 'hops'];

let ready = false;
let wroteOnce = false;      // 写失败只报一次,理由见下面的 noteFail

// 写失败只报一次:每轮都报会刷满日志,而刷满的日志和没有一样,账本整天不涨也没人在意。
function noteFail(what, e) {
  if (wroteOnce) return;
  wroteOnce = true;
  log.warn(`用量账本${what}失败(${e.message})—— 这一轮照常,但账目已经开始少记了`);
}

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DIR, 0o700); } catch { /* 不是我们建的,改不动就不改 */ }
}

// 建文件再 chmod:上一版建出的 0644 不能因为已存在就放着,权限口径要一致。
function ensureFile(file) {
  try { fs.writeFileSync(file, '', { mode: 0o600, flag: 'a' }); } catch { /* 下面 append 会再失败一次,同样吞掉 */ }
  try { fs.chmodSync(file, 0o600); } catch { /* 同 ensureDir */ }
}

const clipName = v => (v == null ? null : String(v).slice(0, MAX_NAME));
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const monthOf = iso => String(iso).slice(0, 7);          // ISO 是 UTC,月份也就按 UTC 切

// 非零覆盖、零不动;第一次看到就连 0 一起收,否则"上游说 0"和"没报"分不开。
function merge(store, key, val) {
  const v = num(val);
  const cur = store[key];
  if (cur === undefined || cur === null) { store[key] = v; return; }
  if (v !== null && v !== 0) store[key] = v;
}

// 建得越早越好:要提到取上游参数之前,否则"未配置密钥"那族失败一条不记,失败率永远偏低。
function round(ctx) {
  const c = ctx || {};
  const t0 = Date.now();
  const row = {
    v: V,
    t: new Date().toISOString(),        // UTC:峰谷定价按 UTC 算,存本地钟会让改时区重算历史
    face: clipName(c.face),
    role: clipName(c.role),             // IDE 面那两条线(krs/cps)靠它分开
    // client 由票说了算;CLI 刻意留 null,安 'cli' 会让同一件事在新旧行裂成两组,看起来像多了一个客户端。
    client: clipName(c.client),
    asked: clipName(c.asked),           // 客户端以为在用哪个模型
    model: clipName(c.model),           // 实际花钱的是哪个(计价键),映射后被覆盖
    preset: clipName(c.preset),
    api: clipName(c.api),
    stream: !!c.stream,
    in: null, out: null, cr: null, cw: null, miss: null, reasoning: null,
    ue: 0,                              // 收到几份 usage 帧 —— "账有没有翻倍"的可查证据
    nou: false,                         // 一份都没出现
    // 请求的 max_tokens:要和 reason/out 配起来才判得出谁卡的上限;没有它,上游侧截断永远验不出来。
    max: num(c.max),
    reason: null,
    ms: 0,
    ok: true,
    err: null,
    th: clipName(c.th),                 // 实际发出去的思考档,不是配置值
    note: clipName(c.note),             // 降级说明。空字符串视同没记(落盘时折成 null)
    up: clipName(c.up),                 // 最终用的上游存档 id;没切过就是当初那套
    key: clipName(c.key),               // 最终用的钥匙 id(不是账号名,更不是密钥)
    hops: 0,                            // 这一轮自动切了几跳;0 = 没切
  };

  // 两个计量通道分开:缝的 cr/cw 被 ||0 兜过底,分不出"报 0"与"没报";带外 usageOf 分得出,所以优先带外。
  const viaSeam = {};
  const viaVendor = {};
  let closed = false;

  return {
    // 只读不改:它挂在 sink 前面,多写一个字节都会影响这轮对话。
    observe(ev) {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'usage') {
        row.ue += 1;
        merge(viaSeam, 'in', ev.inputTokens);
        merge(viaSeam, 'out', ev.outputTokens);
        merge(viaSeam, 'cr', ev.cacheReadTokens);
        merge(viaSeam, 'cw', ev.cacheWriteTokens);
      } else if (ev.type === 'stop') {
        row.reason = clipName(ev.reason);
      } else if (ev.type === 'error') {
        row.ok = false;
        if (!row.err) row.err = clipName(log.redact(ev.message)).slice(0, MAX_ERR);
      }
    },

    // 带外通道:出口商交上它那种拼写的用量;这是唯一知道 DeepSeek 字段名的地方,缝不认识厂家。
    usage(u) {
      if (!u || typeof u !== 'object') return;
      merge(viaVendor, 'in', u.in);
      merge(viaVendor, 'out', u.out);
      merge(viaVendor, 'cr', u.cacheRead);
      merge(viaVendor, 'cw', u.cacheWrite);
      merge(viaVendor, 'miss', u.cacheMiss);
      merge(viaVendor, 'reasoning', u.reasoning);
    },

    // 失败也要记账,尤其是还没走到出口商就失败的那族;不记则失败率永远缺最常见的一项。
    fail(msg) {
      row.ok = false;
      if (!row.err) row.err = clipName(log.redact(msg)).slice(0, MAX_ERR);
    },

    set(k, v) {
      if (!SETTABLE.includes(k)) return;
      // hops 是次数不是名字:clipName 会把它变成字符串,聚合时按数字比就比不动了。
      row[k] = k === 'hops' ? (Number.isFinite(v) ? v : 0) : clipName(v);
    },

    // 收尾只做一件事且全 try/catch:账本写不进去也绝不能影响这轮对话。
    done() {
      if (closed) return;
      closed = true;
      try {
        // 只有 in/out 回落缝,cr/cw/miss/reasoning 不回:缝对 cr/cw 做了 ||0,会给没有缓存写入的 DeepSeek 记假 0;回落不到记 null 走保守的 assumed-miss。
        row.in = pick('in');
        row.out = pick('out');
        for (const k of ['cr', 'cw', 'miss', 'reasoning']) {
          const v = viaVendor[k];
          row[k] = v === undefined ? null : v;
        }
        row.nou = row.ue === 0;
        row.ms = Date.now() - t0;
        // 空字符串视同没记:否则页面上会多出一条没有内容的 note 行。
        if (!row.note) row.note = null;
        append(row);
      } catch (e) {
        noteFail('写入', e);
      }
    },
  };

  // 带外优先、缝兜底;两处读数正常应相等,不等就是某边有 bug,ue 是唯一线索。
  function pick(k) {
    const v = viaVendor[k];
    if (v !== undefined && v !== null) return v;
    const s = viaSeam[k];
    return s === undefined || s === null ? null : s;
  }
}

function append(row) {
  try {
    ensureDir();
    const file = path.join(DIR, monthOf(row.t) + '.jsonl');
    ensureFile(file);
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  } catch (e) {
    noteFail('写入', e);
  }
}

// 一次遍历说清目录/大小/行数/明细;不做查询语言,也不收 tail:截取是聚合层的事,放这儿会让合计与图表悄悄缩水。
function read({ months = 3 } = {}) {
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { /* 目录还没有 = 一次都没记过账 */ }

  // 三分类:月份/我们的回收站/别的;别的原样交面板,回收站必须按名字跳过,否则会淹掉真正的意外。
  const known = [], unknown = [];
  for (const n of names.sort()) {
    if (n === TRASH_NAME) continue;
    (MONTH_RE.test(n) ? known : unknown).push(n);
  }
  unknown.sort();

  // YYYY-MM 的字典序就是时间序,不必解析日期。
  known.sort().reverse();
  const listed = known.map(n => {
    const full = path.join(DIR, n);
    let st = null, text = '';
    try { st = fs.statSync(full); } catch { /* 刚被移走 */ }
    try { text = fs.readFileSync(full, 'utf8'); } catch { /* 读不动就当空的 */ }
    const lines = text ? text.split('\n').filter(Boolean) : [];
    return { month: n.slice(0, 7), name: n, bytes: st ? st.size : 0, rows: lines.length, mtime: st ? st.mtime.toISOString() : null, lines };
  });

  // 明细只取最新 months 个月,行数照旧数全部;否则未展开月份的 0 行读起来像"那些月是空的"。
  const rows = [];
  for (const f of listed.slice(0, Math.max(1, months))) {
    for (const line of f.lines) {
      // 坏行原样带出 {raw}:读不懂的行就是格式漂移证据;条数由 aggregate 数,两边各数会不一致。
      try { rows.push(JSON.parse(line)); } catch { rows.push({ raw: line.slice(0, 200) }); }
    }
  }
  const files = listed.map(({ lines, ...rest }) => rest);
  return { files, unknown, trash: trashList(), rows };
}

function trashList() {
  try { return fs.readdirSync(TRASH).filter(n => !n.startsWith('.')).sort(); }
  catch { return []; }
}

// prices 从外面传、不 require:账本不该认识钱怎么算,那一层要能换、能断言。
function aggregate(rows, { prices, tail = 100 } = {}) {
  const t = {
    rounds: 0, okRounds: 0, failRounds: 0,
    // 六个 token 字段初值 null 不是 0:0 会读成"一次缓存都没命中",真相是"不知道"。
    in: null, out: null, cr: null, cw: null, miss: null, reasoning: null,
    noUsage: 0, cacheKnown: 0, msAvg: 0, msP50: 0, msP95: 0, costUSD: 0, costBasis: 'exact',
  };
  const models = new Map(), faces = new Map(), days = new Map(), efforts = new Map();
  const unpriced = new Map(), degraded = new Map(), ignored = new Map(), truncated = new Map();
  const ms = [];
  let bad = 0, assumed = false, anyUsage = false;

  // null 当没这个数不当 0:把没报的当 0 加,总额偏小,而偏小的账看起来正常。
  const add = (v, k) => { if (typeof v === 'number') { t[k] = (t[k] || 0) + v; return true; } return false; };

  for (const r of rows) {
    if (!r || typeof r !== 'object' || r.raw !== undefined) { bad += 1; continue; }
    // 清理记录不是一轮对话;算进轮数会让成功率因为删了一次账而变。
    if (r.kind === 'prune') continue;

    t.rounds += 1;
    if (r.ok === false) t.failRounds += 1; else t.okRounds += 1;
    const used = ['in', 'out'].filter(k => add(r[k], k)).length > 0;
    add(r.cr, 'cr'); add(r.cw, 'cw'); add(r.miss, 'miss'); add(r.reasoning, 'reasoning');
    // 缓存命中率的分母只算命中与未命中都报了的轮次,否则 cr/(cr+miss) 会掺进没报缓存的轮次。
    if (typeof r.cr === 'number' && typeof r.miss === 'number') t.cacheKnown += 1;
    if (r.nou) t.noUsage += 1;
    if (used) anyUsage = true;
    if (typeof r.ms === 'number') ms.push(r.ms);

    const c = prices.cost(r);
    if (c.usd !== null) t.costUSD += c.usd;
    if (c.basis === 'assumed-miss') assumed = true;
    const unpriceable = c.basis === 'unpriced';
    if (unpriceable) {
      const u = unpriced.get(r.model || '(没记模型)') || { model: r.model || '(没记模型)', rounds: 0, tokens: 0 };
      u.rounds += 1;
      u.tokens += (r.in || 0) + (r.out || 0);
      unpriced.set(u.model, u);
    }

    // byModel 键是客户端可控字符串;落盘已截 64,出信封再截一次,这一格要进 innerHTML。
    group(models, r.model || '(没记)', { rounds: 1, in: r.in, out: r.out, cr: r.cr, miss: r.miss, reasoning: r.reasoning, costUSD: c.usd, unpriced: unpriceable ? 1 : 0, asked: r.asked });
    // IDE 面(krs/cps)单独成行:那个口没凭据,本机任何进程都能连,花了多少要单独看得见。
    group(faces, whoOf(r), { rounds: 1, in: r.in, out: r.out, costUSD: c.usd, unpriced: unpriceable ? 1 : 0 });
    // 按本机日期分组:行里存 UTC 供峰谷,而"昨天花了多少"是用户按本机钟理解的。
    group(days, localDay(r.t), { rounds: 1, in: r.in, out: r.out, costUSD: c.usd, unpriced: unpriceable ? 1 : 0 });
    // 没有这张表,思考开关就没有观测面:换了档位却看不见区别。
    group(efforts, r.th || 'auto', { rounds: 1, reasoning: r.reasoning, out: r.out, costUSD: c.usd, unpriced: unpriceable ? 1 : 0 });
    if (r.note) group(degraded, r.note, { rounds: 1, th: r.th || null });
    // 发了真档位却没回思考 token,就是参数被静默忽略的证据;存疑项写成账本能回答的问题。
    if (r.th && r.th !== 'auto' && r.th !== 'off' && (r.reasoning === null || r.reasoning === 0)) {
      group(ignored, r.th, { rounds: 1, th: r.th });
    }

    // 撞上限的轮次按档位分组,旧行也数;maxMin/outMax 是判"上游把输出砍在固定数上"的全部依据。
    if (r.reason === 'max_tokens') {
      const th = r.th || 'auto';
      const g = truncated.get(th) || { th, rounds: 0, short: 0, maxMin: null, outMax: null };
      g.rounds += 1;
      if (typeof r.max === 'number') g.maxMin = g.maxMin === null ? r.max : Math.min(g.maxMin, r.max);
      if (typeof r.out === 'number') g.outMax = g.outMax === null ? r.out : Math.max(g.outMax, r.out);
      if (typeof r.max === 'number' && typeof r.out === 'number' && r.out < r.max * SHORT_RATIO) g.short += 1;
      truncated.set(th, g);
    }
  }

  ms.sort((a, b) => a - b);
  t.msAvg = ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : 0;
  t.msP50 = pct(ms, 0.5);
  t.msP95 = pct(ms, 0.95);
  // 有一轮算不出价,总额就只是下限,信封必须说出来,否则会被读成"这个月花了这么多"。
  t.costBasis = unpriced.size ? 'lower-bound' : (t.rounds && !anyUsage ? 'no-usage' : (assumed ? 'assumed-miss' : 'exact'));
  t.costUSD = Math.round(t.costUSD * 1e6) / 1e6;

  return {
    totals: t,
    byModel: flatten(models, ['model']),
    byFace: flatten(faces, ['face']),
    byDay: flatten(days, ['day']).sort((a, b) => (a.day < b.day ? -1 : 1)),
    byEffort: flatten(efforts, ['th']),
    unpriced: [...unpriced.values()].sort((a, b) => b.tokens - a.tokens),
    degraded: [...degraded.values()].sort((a, b) => b.rounds - a.rounds),
    ignored: [...ignored.values()].sort((a, b) => b.rounds - a.rounds),
    // short 才是要看的;"撞上限"可能只是客户端要得多,混排会把真异常压下去。
    truncated: [...truncated.values()].sort((a, b) => b.short - a.short || b.rounds - a.rounds),
    // 最近明细由新到旧:页面要"刚才那几轮",倒着给就不必再排一次。
    recent: rows.filter(r => r && typeof r === 'object' && r.raw === undefined && r.kind !== 'prune').slice(-tail).reverse(),
    bad,
  };
}

// "谁开的门"唯一出处:client(带名票)优先于 face,role 是 IDE 两个口;老行自动退回 face,归属不迁移。
const whoOf = r => (r.client || r.face || '(没记)') + (r.role ? '/' + r.role : '');

// en-CA 的短日期格式恰好是 YYYY-MM-DD,不必自己拼 padStart。
const localDay = iso => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '(时间读不动)' : d.toLocaleDateString('en-CA');
};

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

// 分组:金额只在 costUSD!==null 时累;unpriced 数着这一组有几轮没算出来,面板据此写"至少 $X"。
// 只开调用方真会累的字段,且累加字段先落 null;给每张表塞固定空字段会分不清"没有"与"不统计"。
const SUM = new Set(['in', 'out', 'cr', 'miss', 'reasoning']);
const SAMPLE = new Set(['asked', 'th']);     // 只留一个样本(「asked 和 model 是不是两个名字」这类问题靠它回答)

function group(map, key, add) {
  const cur = map.get(key) || { rounds: 0, costUSD: 0, unpriced: 0 };
  cur.rounds += add.rounds;
  for (const k of Object.keys(add)) {
    if (SUM.has(k)) {
      // 第一轮没报就落 null(还没有数),别落 0;之后真报了才变成数。
      if (typeof add[k] === 'number') cur[k] = (cur[k] || 0) + add[k];
      else if (!(k in cur)) cur[k] = null;
    } else if (SAMPLE.has(k) && cur[k] == null) {
      cur[k] = add[k] == null ? null : add[k];
    }
  }
  if (typeof add.costUSD === 'number') cur.costUSD += add.costUSD;
  if (add.unpriced) cur.unpriced += add.unpriced;
  map.set(key, cur);
}

// Object.assign 里累加值在前、要改字段在后;反过来未取整金额会盖掉取整值,出现 0.0004... 这种脏数。
function flatten(map, [key]) {
  return [...map.entries()]
    .map(([k, v]) => Object.assign({}, v, { [key]: k, costUSD: round6(v.costUSD) }))
    .sort((a, b) => b.rounds - a.rounds);
}

// 只在出信封时取一次:逐行取整再求和会凭空多出或少掉分位。
const round6 = n => Math.round(n * 1e6) / 1e6;

// 默认永久保留,没有自动清理;删的是用户勾的整月,不可逆动作必须由人发起。
function prune(months, now = new Date()) {
  const moved = [], missing = [], refused = [];
  ensureDir();
  for (const m of months || []) {
    const name = String(m) + '.jsonl';
    // 只认严格月份名:../config.json、config.json、trash 必须挡住,一次手滑可能把配置当月份删。
    if (!MONTH_RE.test(name)) { refused.push(String(m)); continue; }
    const full = path.join(DIR, name);
    let bytes = 0;
    try { bytes = fs.statSync(full).size; } catch { missing.push(String(m)); continue; }
    try {
      fs.mkdirSync(TRASH, { recursive: true, mode: 0o700 });
      // 加时间戳后缀:同一个月被移两次不该互相覆盖。
      fs.renameSync(full, path.join(TRASH, `${name}.${now.toISOString().replace(/[:.]/g, '-')}`));
      moved.push({ month: String(m), bytes });
    } catch (e) { refused.push(String(m) + '(' + e.message + ')'); }
  }
  // 先移再记:反过来删当月时这行会写进刚移走的文件,"账不见了"的唯一证据也一起进 trash;代价是当月冒出只有 prune 一行的文件,那是对的。
  if (moved.length) {
    append({
      v: V, t: now.toISOString(), kind: 'prune',
      months: moved.map(x => x.month), bytes: moved.reduce((a, x) => a + x.bytes, 0),
    });
  }
  return { moved, missing, refused };
}

// 放启动时而非定时器:多一个后台定时器就多一处"它还在跑吗";清的是已移走的,不替谁做决定。
function sweep(now = Date.now()) {
  const gone = [];
  for (const n of trashList()) {
    const full = path.join(TRASH, n);
    try {
      const st = fs.statSync(full);
      if ((now - st.mtimeMs) / 86400000 < TRASH_DAYS) continue;
      fs.unlinkSync(full);
      gone.push(n);
    } catch { /* 读不动/删不掉就留着,下次启动再试 */ }
  }
  if (gone.length) log.info(`账本 trash 里 ${gone.length} 个超过 ${TRASH_DAYS} 天的月份已真删(从账本目录移走的那些)`);
  return gone;
}

module.exports = { DIR, TRASH, FILE_RE: MONTH_RE, TRASH_DAYS, V, round, read, aggregate, prune, sweep };
