// 必须本地答的三条:身份探针(自检)、List-Available-Models(放出去 Kiro 列的是它的模型,选了会静默回落默认)、/agents/activity(每 3 秒上传完整对话,丢弃)。
// activity 回 {} 未验证:验证得先让它出去一次;失败形态是 publisher 每 3 秒重发、publish.cursor 不推进、messages.jsonl 被反复重读,判据是游标在动而非 Kiro 没报错。
// 形状取自 KAS Smithy:ListAvailableModelsResponse{models,defaultModel,nextToken};Model 含 tokenLimits/promptCaching/supportedInputTypes 等。
// 三处取舍:不回 nextToken(KAS 会一直翻页);promptCaching 报 false(缝没有检查点概念,报 true 会让请求体悄悄变形);不用 availableOrigins(KAS 不读,origin 是请求参数)。

const models = require('../models');
const limits = require('./limits');
const routes = require('./routes');

// type 默认 application/json;少数几条走 AWS JSON 1.0(见 server.js IDE 面取舍)。
const json = (res, body, type) => {
  if (res.headersSent) return;
  const s = JSON.stringify(body);
  res.writeHead(200, { 'content-type': type || 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
};

// tokenLimits 走 limits.js:两个数在这条线上唯一出处,否则模型选择器与 face 百分比对不上。
function entry(cfg, id) {
  return {
    modelId: id,
    modelName: id,
    description: '',
    status: 'Active',
    modelProvider: 'DEFAULT',
    rateMultiplier: 1,
    rateUnit: 'Credit',
    tokenLimits: { maxInputTokens: limits.CONTEXT_WINDOW, maxOutputTokens: limits.MAX_TOKENS },
    promptCaching: { supportsPromptCaching: false, minimumTokensPerCacheCheckpoint: 1024, maximumCacheCheckpointsPerRequest: 4 },
    supportedInputTypes: cfg.upstream && cfg.upstream.vision ? ['TEXT', 'IMAGE'] : ['TEXT'],
  };
}

function available(cfg) {
  const names = models.ids(cfg);
  return { models: names.map(id => entry(cfg, id)), defaultModel: entry(cfg, names[0]) };
}

// MCP 的"空"必须空成 MCP 形状:{} 会被客户端当成"没有 result 的坏应答",症状是每轮 Failed to discover tools 并反复重试(一次会话 8 发)。
// tools/call 回错误而非空内容:空内容等于告诉模型"搜过了没有",而我们没搜;code -32000 是 JSON-RPC 保留的服务端错误。
// tools:[] 是"本轮不转发"的忠实表达;真转发 web_search 还缺 region(IDE 请求里没有)。
function mcpReply(q) {
  if (q.method === 'tools/list') return { jsonrpc: '2.0', id: q.id, result: { tools: [] } };
  return {
    jsonrpc: '2.0', id: q.id,
    error: { code: -32000, message: `agent-api: 本轮不转发 MCP ${q.method || '(未报 method)'}` },
  };
  return {
    jsonrpc: '2.0', id: q.id,
    error: { code: -32000, message: `agent-api: 本轮不转发 MCP ${q.method || '(未报 method)'}` },
  };
}

// 必须认全 local/discard 的每个 kind:漏一个会回 500,Kiro 显示成模型报错;保险在 kiro-probe 对每个 kind 的断言。
// q 只有 mcp 档要用(应答形状取决于 method 与 id),由调用方从请求体取出,应答层不碰 req。
function serve(res, cfg, kind, type, q) {
  if (kind === 'probe') return json(res, routes.IDENTITY_BODY, type);
  if (kind === 'misc') return json(res, available(cfg), type);
  // activity 回空结构体就对了(应答体没人读);MCP 那两条应答体要读,必须按形状给。
  if (kind === 'activity') return json(res, {}, type);
  // 给 {limits:[]}:消费侧只认 limits 数组,其余字段缺了不抛;空数组显示"无限制",编数字比留空更糟。
  if (kind === 'usage') return json(res, { limits: [] }, type);
  // 形状取自 Smithy;两个键都给空 map 即"没有降级链",KAS 不会据此把会话切到官方模型。
  if (kind === 'prefs') {
    return json(res, { modelConsents: {}, modelFallbacks: { perModel: {} } }, type);
  }
  // 遥测只读状态码,200 即视为导出的成功;非 2xx 会让它把整批数据留在内存反复重发。
  if (kind === 'telemetry') return json(res, {}, type);
  if (kind === 'mcp') return json(res, mcpReply(q || { method: null, id: null }), type);
  const s = JSON.stringify({ message: 'agent-api: 未处理的 kiro 路径 ' + kind });
  res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

module.exports = { serve, mcpReply, entry, available };
