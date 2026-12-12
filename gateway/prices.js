// 价目表:全项目金额数字唯一出处;改任何单价必须同时改 SNAPSHOT,没有 as-of 日期的钱会静默过期。
// 未知模型返回 null(unpriced),绝不给 0,否则面板读起来像"不花钱";与 PRESETS[x].vision 默认 false 同口径。
// 峰谷按 UTC 判而人看本机钟,面板必须换算成本机时间;中国法定节假日没有年历可用,会被算成高峰,方向保守。
// 单位 USD / 1,000,000 token,只存美元一列,避免两套价与换算率各自漂移。

/* 改任何一个单价,必须同时改这一行。 */
const SNAPSHOT = '2026-09-29';

// 只作为字符串展示来源,运行期绝不 fetch:看账本不该依赖外网,更新只能是人工改日期。
const SOURCE = 'https://api-docs.deepseek.com/quick_start/pricing';

// 高峰时段 [起, 止) 半开,仅周一至周五;周末与节假日见 isPeak 与头注。
const PEAK_UTC = [[1, 4], [6, 10]];

// Flash 三键共用同一对象:官方声明旧名仍可调用并按 Flash 计费;冻结使"只改一条键"当场失败而不是冒出三个价。
const FLASH = Object.freeze({
  currency: 'USD',
  peak: Object.freeze({ hit: 0.006, miss: 0.30, out: 1.20 }),
  off: Object.freeze({ hit: 0.003, miss: 0.15, out: 0.60 }),
});

const PRO = Object.freeze({
  currency: 'USD',
  peak: Object.freeze({ hit: 0.044, miss: 1.32, out: 3.96 }),
  off: Object.freeze({ hit: 0.022, miss: 0.66, out: 1.98 }),
});

// 键只用官方页写着的 model 名,查不到的自然落进 unpriced;命中要求完全一致,不做大小写折叠或 trim,否则等于替上游猜模型名。
const MODELS = {
  'deepseek-flash': FLASH,
  'deepseek-v4-flash': FLASH,             // 旧名,官方声明按 Flash 价计费
  'deepseek-v4-flash-vision-exp': FLASH,  // 同上
  'deepseek-v4-pro': PRO,
};

// NaN/Infinity 不算:它们会让整条算式变 NaN,JSON 出去成 null,与"没数"混淆。
function isNum(v) {
  return Number.isFinite(v);
}

/* 算式里 null 当 0 —— 但"哪个都不能缺"的情况已经在 cost() 第一条挡掉了。 */
function zero(v) {
  return isNum(v) ? v : 0;
}

// 读不懂一律 false 不抛:它在逐行聚合循环里,抛一次整个面板就没了,最多少算这一行。
function isPeak(isoUtc) {
  const t = Date.parse(isoUtc);
  if (!Number.isFinite(t)) return false;
  const d = new Date(t);
  const day = d.getUTCDay();              // 0 = 周日
  if (day < 1 || day > 5) return false;   // 周末全天空闲
  const h = d.getUTCHours();
  return PEAK_UTC.some(([from, to]) => h >= from && h < to);
}

// peak 指这一时刻落在哪一档,不是模型是否分档;查不到返回 null,调用方自己处理,不兜 0。
function priceFor(model, isoUtc) {
  // 必须 hasOwnProperty:model 是客户端可控字符串,'constructor' 等原型键会命中原型函数。
  if (!Object.prototype.hasOwnProperty.call(MODELS, model)) return null;
  const row = MODELS[model];
  const peak = isPeak(isoUtc);
  const band = peak ? row.peak : row.off;
  return { hit: band.hit, miss: band.miss, out: band.out, currency: row.currency, peak };
}

// 四种 basis:两用量都无→no-usage;查不到价→unpriced(usd=null 不是 0);cr 与 miss 都有→exact;其余→assumed-miss(偏高保守)。
// reasoning 与 cw 不进算式:reasoning 是 out 的子集,再加会重复计费,cw 官方不计费;取整只在展示层,先精确求和。
function cost(row) {
  const r = row || {};
  if (!isNum(r.in) && !isNum(r.out)) return { usd: null, basis: 'no-usage' };

  const price = priceFor(r.model, r.t);
  if (!price) return { usd: null, basis: 'unpriced' };

  const out = zero(r.out);
  if (isNum(r.cr) && isNum(r.miss)) {
    const usd = (zero(r.cr) * price.hit + zero(r.miss) * price.miss + out * price.out) / 1e6;
    return { usd, basis: 'exact' };
  }
  const usd = (zero(r.in) * price.miss + out * price.out) / 1e6;
  return { usd, basis: 'assumed-miss' };
}

module.exports = { SNAPSHOT, SOURCE, PEAK_UTC, MODELS, isPeak, priceFor, cost };
