// /v1/models 共用应答:两家信封字段都放进去,双方 SDK 都只读 data[].id,冲突因此消失而非被裁决。
const T0 = new Date(0).toISOString();

// 客户端可点名的模型名只有这一处定义:同时供 /v1/models 两种信封和 kiro 模型选择器,名字必须同一批。
function ids(cfg) {
  const out = [];
  const add = id => { if (id && !out.includes(id)) out.push(id); };

  add((cfg.upstream && cfg.upstream.model) || '');   // 默认那个排最前
  for (const k of ((cfg.upstream && cfg.upstream.models) || [])) add(k);   // 这套上游目录里可点名的模型
  for (const k of Object.keys(cfg.models || {})) add(k);   // 旧映射表:页面历史上配过的名字
  if (!out.length) add('unknown');
  return out;
}

function list(cfg) {
  const names = ids(cfg);

  return {
    object: 'list',                       // openai
    data: names.map(id => ({
      id,
      type: 'model',                      // anthropic
      object: 'model',                    // openai
      display_name: id,
      created_at: T0,                     // anthropic
      created: 0,                         // openai
      owned_by: 'agent-api',
    })),
    has_more: false,                      // anthropic
    first_id: names[0],
    last_id: names[names.length - 1],
  };
}

// 鉴权失败形状:两家都用 error.message,一份两边都认,不必为同一条 401 准备两种信封。
const error = (res, status, message, type) => {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: type || 'api_error', message } }));
};

module.exports = { ids, list, error };
