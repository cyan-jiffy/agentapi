// 深度思考档位:页面档位→上游字段的纯翻译,以及不能发时如何降级并给出可见理由。
// 带外而不扩缝:reasoning_effort/budget_tokens/enable_thinking 都是厂家拼写,塞进中立形状会污染四个入口面。
// 只暴露三档(low/high/max);collapse 仅用于归一化客户端别名,折叠表由 EFFORTS 断言钉死。
// 降级优先于 400:agent 循环里一次 400 等于会话死,且用户无从选择客户端;降级必须在账本 note、页面、日志三处可见。
// 矩阵:auto 原样;档位≠off 且无 tools 照发;有 tools 仅 anthropic 照发(能回传思维链);其余三面降到 off + note。
// 纯函数,不碰 IO/网络/环境;PRESETS 直接 require 以免注入契约静默漂移。

'use strict';

const { PRESETS } = require('./config');

const EFFORTS = ['low', 'high', 'max'];          // 真实只有三档,别摆成六档
const VALUES = ['auto', 'off', ...EFFORTS];      // 页面上可选的全部值
const DEFAULT = 'auto';                          // 什么都不加 = 与今天逐字节相同

// 短输出上限:分类器判决压在 64 token,reasoning 会先烧光导致正文为空、fail-closed 拒绝所有 bash/联网工具;256 只保护这一档。
const TINY_MAX_TOKENS = 256;

// 标签放这里而非页面:auto 不等于关,页面自写会在判据漂移时替不存在的行为作证。
const LABELS = {
  auto: 'auto · 跟随上游默认(DeepSeek 今天 = 开 + high)',
  off: 'off · 明确关掉(显式发 disabled,不再发 effort)',
  low: 'low · 低',
  high: 'high · 高',
  max: 'max · 最高',
};

// 官方折叠表只用于别名归一化;用 Object.create(null) 防止 constructor/toString 命中原型,否则"认不出→null"会静默失效。
const COLLAPSE = Object.assign(Object.create(null), {
  minimal: 'low', low: 'low',
  medium: 'high', high: 'high', xhigh: 'high',
  max: 'max', ultra: 'max',
});

function collapse(v) {
  if (typeof v !== 'string') return null;
  const k = v.trim().toLowerCase();
  return COLLAPSE[k] || null;
}

// 硬要求:任何降级都必须让 note 非空。
const NOTE_DEGRADED = '这一面拿不回 reasoning_content,带工具时上游会 400,已自动降到关';
const NOTE_UNVERIFIED = '该厂家的思考参数未经验证';

// 只有 anthropic 面能原样交回 reasoning_content:其余面拿不回,而 DeepSeek 带 tools 时不回传思维链会 400。
const REASONING_RETURN_FACES = ['anthropic'];

// 只认标了 reasoning:true 的预设;表直接 require 而非由 cfg 注入,否则调用方漏挂会让每轮多记"未经验证"噪音。
function presetOk(cfg) {
  const p = PRESETS[((cfg && cfg.upstream) || {}).preset];
  return !!(p && p.reasoning === true);
}

/* 'auto' = 一个字段都不加。出口商照旧走它自己原来的路。 */
function auto() {
  return { mode: 'auto', thinking: null, effort: null, label: 'auto', note: null };
}

// cfg: 配置;faceName: 面名(anthropic/openai/responses/kiro);sess: seam 会话;返回 { mode, thinking, effort, label, note }。
function decision(cfg, faceName, sess) {
  const up = (cfg && cfg.upstream) || {};

  // 规则 1:上游是 anthropic 原生协议时整套参数不适用;note 留空,以免每轮账本都带噪音。
  if (up.apiType !== 'openai') return auto();

  const raw = up.reasoning == null ? DEFAULT : String(up.reasoning);
  // 认不出的配置值退回 auto(唯一安全方向);不拿 collapse 兜底,避免把坏配置猜成某一档发出去。
  const want = VALUES.includes(raw) ? raw : DEFAULT;

  // 规则 2:短输出请求连 auto 也要显式 disabled(上游默认同样开),否则 64 token 会被烧光,这是 auto 的唯一例外。
  const maxTokens = Number((sess && sess.maxTokens) || 0);
  if (want !== 'off' && maxTokens > 0 && maxTokens <= TINY_MAX_TOKENS) {
    return {
      mode: 'set',
      thinking: { type: 'disabled' },
      effort: null,
      label: 'off',
      note: `max_tokens ≤ ${TINY_MAX_TOKENS},思考会吃光输出预算,已自动降到关`,
    };
  }

  // 规则 3:auto,出口商什么都不加。
  if (want === 'auto') return auto();

  // 规则 4:off 必须显式 disabled 且不再发 effort,所以 effort 恒为 null。
  if (want === 'off') {
    return { mode: 'set', thinking: { type: 'disabled' }, effort: null, label: 'off', note: null };
  }

  // 规则 5/6/7:want 是 low/high/max,要发 enabled + 强度。
  const tools = (sess && Array.isArray(sess.tools)) ? sess.tools : [];
  const hasTools = tools.length > 0;

  // 规则 6:有 tools 且这一面拿不回思维链时上游会 400,必须降级。
  const degraded = hasTools && !REASONING_RETURN_FACES.includes(faceName);

  // 规则 7:预设未验证照发但不静默;与降级句可能同时成立,两句都留。
  const notes = [];
  if (degraded) notes.push(NOTE_DEGRADED);
  if (!presetOk(cfg)) notes.push(NOTE_UNVERIFIED);

  if (degraded) {
    return {
      mode: 'set',
      thinking: { type: 'disabled' },
      effort: null,
      label: 'off',
      note: notes.join('; '),
    };
  }

  // 只发文档化字段:thinking:{type:'enabled'} + 顶层 reasoning_effort;绝不发 budget_tokens/enable_thinking/chat_template_kwargs。
  return {
    mode: 'set',
    thinking: { type: 'enabled' },
    effort: want,
    label: want,
    note: notes.length ? notes.join('; ') : null,
  };
}

// presetOk 也导出,页面与账本共用同一判据,避免一边说已验证一边每轮记未验证。
module.exports = { EFFORTS, VALUES, DEFAULT, LABELS, collapse, decision, presetOk };
