// Kiro 线上所有数字的唯一出处:模型选择器与收尾帧共用,各写一份不会报错,只会显示对不上的百分比。
// 上游说了算的数字不在这里(用量来自缝的 usage 事件,我们只是搬运)。

// Kiro 不给 max_tokens,这是我们替上游挑的保守值:调大可能 400,调小只回答短一点。
const MAX_TOKENS = 8192;

// 上下文窗口取 200k 默认,只影响环显示百分比、不影响请求;偏小会让环早早变红,以为要爆上下文。
const CONTEXT_WINDOW = 200000;

// 枚举来自 Kiro 的 Smithy 模型,七个里没有 REFUSAL(原按 Anthropic 想当然填的);认不出的值会让 Kiro 转圈不停。
const STOP_REASONS = {
  max_tokens: 'MAX_TOKENS',
  tool_use: 'TOOL_USE',
  refusal: 'CONTENT_FILTERED',              // 拒答在 Kiro 那边的名字是这个
  model_context_window_exceeded: 'MODEL_CONTEXT_WINDOW_EXCEEDED',
  end_turn: 'END_TURN',
  stop: 'END_TURN',
  stop_sequence: 'END_TURN',
};

// 认不出的退到 END_TURN 而非原样透传:透传 Kiro 不认,症状是转圈不停。
function stopReason(reason, toolUse) {
  if (toolUse) return 'TOOL_USE';          // 开过工具就是工具调用,这个判据比字符串硬
  return STOP_REASONS[String(reason || '').toLowerCase()] || 'END_TURN';
}

// 缓存读写也算进去(确实占窗口);缝对两家约定保证不重复:anthropic input 不含缓存,openai 缓存字段恒 0。
// 单独拎出来是因为百分比与 metadataEvent 的 totalTokens 都要它,算两遍迟早改漏一处。
function usedTokens(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens) {
  return (inputTokens || 0) + (outputTokens || 0) + (cacheReadTokens || 0) + (cacheWriteTokens || 0);
}

// Kiro 的 schema 要整数;回小数它只判 typeof==='number' 会照收,再在看不见的地方截断,所以这里取整。
function usagePercent(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens) {
  const pct = (usedTokens(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens) / CONTEXT_WINDOW) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

module.exports = { MAX_TOKENS, CONTEXT_WINDOW, stopReason, usedTokens, usagePercent };
