// 入口面 Kiro:请求是 conversationState、响应是 AWS 二进制事件流;只做翻译,不认识上游厂家也不管请求怎么拐进来。
// 请求形状、帧类型与字段名取自 KAS 的 Smithy 模型与消费端代码,不是猜的。
// 静默失败红线:帧 payload 要按事件名包一层(eventstream.js);metadataEvent 与 contextUsageEvent 少一帧 Kiro 就转圈不停。
// toolUseEvent.input 必须是字符串、stop 必须恒为 true;发成对象会让工具没被调用而模型以为调过了。
const seam = require('../seam');
const es = require('../kiro/eventstream');
const schema = require('../kiro/schema');
const limits = require('../kiro/limits');
const routes = require('../kiro/routes');
const log = require('../guard/log');

const textOf = parts => (parts || []).map(p => (p && p.text) || '').join('');

// 图片两种形状都要认:ACP {data,mimeType} 与 KAS {format,source.bytes};只认 KAS 会让 ACP 的图静默丢失。
function imageOf(img) {
  if (!img) return null;
  // ACP:mimeType 带 image/ 前缀,直接当 media_type 用。
  if (typeof img.data === 'string' && img.data) {
    const mime = typeof img.mimeType === 'string' ? img.mimeType : '';
    if (!mime.startsWith('image/')) return null;
    return { type: 'base64', media_type: mime, data: img.data };
  }
  // KAS:只有 format,没有前缀。
  const data = img.source && img.source.bytes;
  if (!img.format || typeof data !== 'string' || !data) return null;
  return { type: 'base64', media_type: 'image/' + img.format, data };
}

function images(list) {
  const out = [];
  for (const img of list || []) {
    const src = imageOf(img);
    if (src) out.push(seam.image(src));
    else lastTrace.lost.push(shapeOfImg(img));
  }
  return out;
}

// 只取形状不取内容:日志里绝不能出现 base64。
function shapeOfImg(img) {
  if (!img || typeof img !== 'object') return { type: typeof img };
  return {
    keys: Object.keys(img).sort(),
    data: typeof img.data === 'string' ? `string(${img.data.length})` : typeof img.data,
    mimeType: img.mimeType || null,
    format: img.format || null,
    source: img.source ? Object.keys(img.source).sort() : null,
  };
}

// parse() 期间的留痕用模块级变量:返回值是缝会话,加字段会漏到出口商。
const lastTrace = { raw: 0, peek: 0, lost: [] };

// 实测 {toolUseId, content:[{text}], status};status 为 'error' 才算失败,成功值是 'success' 不是 true。
function toolResults(list) {
  const out = [];
  for (const r of list || []) {
    if (!r || !r.toolUseId) continue;
    out.push(seam.toolResult(r.toolUseId, textOf(r.content), r.status === 'error'));
  }
  return out;
}

// tool_result 必须排在正文前面,这是 Anthropic 的硬规矩,顺序反了上游直接 400。
function userBlocks(u) {
  const ctx = u.userInputMessageContext || {};
  // 图必须排在正文后面:上游把图当文字附件解析,图在前会收下却不认,症状是模型说看不到图片。
  return [
    ...toolResults(ctx.toolResults),
    ...(u.content ? [seam.text(u.content)] : []),
    ...images(u.images),
  ];
}

// 顺序照 Anthropic 惯例:思维→正文→工具;没有签名的思维块必须整块丢掉,否则真 Anthropic 会 400 拒掉整条会话。
function assistantBlocks(a) {
  const out = [];
  const rc = a.reasoningContent;
  if (rc && rc.reasoningText && rc.reasoningText.signature) {
    out.push(seam.thinking(rc.reasoningText.text, rc.reasoningText.signature));
  }
  // 密文块在 JSON 里是 base64 字符串;别的一律不认,猜错格式比丢掉更糟。
  if (rc && typeof rc.redactedContent === 'string' && rc.redactedContent) {
    out.push(seam.redactedThinking(rc.redactedContent));
  }
  if (a.content) out.push(seam.text(a.content));
  for (const u of a.toolUses || []) out.push(seam.toolUse(u.toolUseId, u.name, u.input));
  return out;
}

// Kiro 用"哪个字段在"区分角色,没有 role 字段。
function entry(m) {
  if (!m || typeof m !== 'object') return null;
  if (m.userInputMessage) return { role: 'user', content: userBlocks(m.userInputMessage) };
  if (m.assistantResponseMessage) return { role: 'assistant', content: assistantBlocks(m.assistantResponseMessage) };
  return null;
}

// 工具集取最后一条带 tools 的 user 消息而非并集:并集会把已撤掉的工具继续喂给上游,模型会调不存在的工具且两边不报错。
function toolsOf(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const u = rows[i] && rows[i].userInputMessage;
    const list = u && u.userInputMessageContext && u.userInputMessageContext.tools;
    if (list && list.length) return schema.tools(list);
  }
  return [];
}

function parse(body, cfg) {
  const cs = (body && body.conversationState) || {};
  lastTrace.lost = [];
  // 原始体里的图先于 imageOf 计量,与进缝数相减即可知道是否丢在入口面。
  lastTrace.raw = [...(cs.history || []), cs.currentMessage]
    .map(m => m && m.userInputMessage && m.userInputMessage.images)
    .filter(Array.isArray)
    .reduce((n, l) => n + l.length, 0);
  // 兜底计量整个体的 "type":"image" 次数,不依赖 images[] 层级,用于发现形状漂移。
  lastTrace.peek = (JSON.stringify(body || {}).match(/"type"\s*:\s*"image"/g) || []).length;
  // currentMessage 就是最后那条 user 消息(不是待发内容),所以历史 = history + currentMessage。
  const rows = [...(cs.history || []), cs.currentMessage].filter(Boolean);
  const messages = rows.map(entry).filter(Boolean);
  const cur = (cs.currentMessage && cs.currentMessage.userInputMessage) || {};

  const kept = messages.reduce(
    (n, m) => n + (Array.isArray(m.content) ? m.content.filter(p => p.type === 'image').length : 0), 0);
  if (lastTrace.raw || kept || lastTrace.lost.length || lastTrace.peek > lastTrace.raw) {
    // 一行:体 raw / 进缝 kept / 丢 lost;体里有 image 而 raw 为 0 说明 images[] 挂错了层级。
    const lost = lastTrace.lost.map(x => JSON.stringify(x)).join(' ');
    const drift = lastTrace.peek > lastTrace.raw ? ` · 疑似漂移(体里 ${lastTrace.peek} 处 image)` : '';
    log.info(`← kiro 入口 · 体 ${lastTrace.raw} 张 · 进缝 ${kept} 张` + (lost ? ` · 丢 ${lost}` : '') + drift);
  }

  return seam.session({
    model: cur.modelId || '',
    messages,
    tools: toolsOf(rows),
    // Kiro 只给 effort 不给 max_tokens,这个数由我们替上游挑(默认见 limits.js,kiro.maxTokens 可覆盖);推理模型会烧光预算,症状是空回复 + MAX_TOKENS。
    maxTokens: Number(cfg && cfg.kiro && cfg.kiro.maxTokens) || limits.MAX_TOKENS,
    stream: true,
  });
}

// Kiro 没有参数增量协议,一帧就是整份 input:攒到 block_stop 再发,攒不出合法 JSON 就发 {},空参数比整帧作废强。
function inputOf(s) {
  const t = String(s || '').trim();
  if (!t) return '{}';
  try { JSON.parse(t); return t; } catch { return '{}'; }
}

function open(res, sess, body) {
  const conv = (body && body.conversationState) || {};
  const conversationId = conv.conversationId || '';

  let head = false, over = false;
  let redacted = false;                 // 当前这个思维块是密文块吗(见 case 'thinking_signature')
  let usage = { input: 0, output: 0, read: 0, write: 0 };
  let reason = 'end_turn', usedTool = false;
  let tool = null, seq = 0;

  const send = (type, payload) => { if (!res.writableEnded) res.write(es.event(type, payload)); };

  // 头懒发:发出去就承诺 200,留到第一个内容事件再发,首字前失败还能回正常 HTTP 错误。
  const ensureHead = () => {
    if (head) return;
    head = true;
    res.writeHead(200, {
      'content-type': es.CONTENT_TYPE,
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    send('messageMetadataEvent', { conversationId });
  };

  const closeTool = () => {
    if (!tool) return;
    ensureHead();
    send('toolUseEvent', {
      // Kiro 不给 id 时会自己编 toolUse_<n>;我们也编一个,免得空 id 让结果对不上。
      toolUseId: tool.id || `toolUse_${++seq}`,
      name: tool.name,
      input: inputOf(tool.json),
      stop: true,
    });
    tool = null;
  };

  // 首字前出错还能回 HTTP 错误,之后只能塞一帧;错误信封用 AWS 形状(__type + message),不是 Anthropic/OpenAI 那两种。
  const fail = message => {
    if (over) return;
    over = true;
    if (!head) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json', 'x-amzn-errortype': 'InternalServerException' });
      }
      return res.end(JSON.stringify({ __type: 'InternalServerException', message }));
    }
    res.write(es.exception('InternalServerException', { message }));
    res.end();
  };

  return {
    emit(e) {
      if (over) return;
      switch (e.type) {
        case 'start': return;
        // Kiro 没有"思维开始"帧,reasoningContentEvent 自带 text/signature;redacted 只能靠这一帧区分。
        case 'thinking_start': redacted = !!e.redacted; return;
        case 'thinking': ensureHead(); return send('reasoningContentEvent', { text: e.text });
        // thinking_signature 有两种含义(普通真签名 / 密文整块):混发会让下一轮因 reasoningText 与 signature 不齐而整块被丢,两边都不报错。
        case 'thinking_signature':
          ensureHead();
          return redacted
            ? send('reasoningContentEvent', { redactedContent: e.signature })
            : send('reasoningContentEvent', { signature: e.signature });
        // modelId 用 sess.model(客户端报的名字):用上游真名会把 Kiro 会话记错,下一轮模型与预算全乱且无报错。
        case 'text': ensureHead(); return send('assistantResponseEvent', { content: e.text, modelId: sess.model });
        case 'tool_start':
          closeTool();                       // 上一个没收尾就先发掉,不然这一帧会把它顶掉
          usedTool = true;
          tool = { id: e.id, name: e.name, json: '' };
          return;
        case 'tool_args':
          if (tool) tool.json += e.delta;
          return;
        case 'block_stop':
          redacted = false;
          return closeTool();
        case 'usage':
          usage = { input: e.inputTokens || 0, output: e.outputTokens || 0, read: e.cacheReadTokens || 0, write: e.cacheWriteTokens || 0 };
          return;
        case 'stop':
          reason = e.reason || 'end_turn';
          usedTool = usedTool || !!e.toolUse;
          return;
        case 'error': return fail(e.message);
      }
    },
    end() {
      if (over) return;
      over = true;
      closeTool();
      ensureHead();

      const pct = limits.usagePercent(usage.input, usage.output, usage.read, usage.write);
      send('metadataEvent', {
        tokenUsage: {
          // 原样透传 input 不做减法:缝对 anthropic 商约定 inputTokens 不含缓存,减了会少算;openai 商 cacheRead 恒 0,不做是恒等。
          uncachedInputTokens: usage.input,
          outputTokens: usage.output,
          totalTokens: limits.usedTokens(usage.input, usage.output, usage.read, usage.write),
          cacheReadInputTokens: usage.read,
          cacheWriteInputTokens: usage.write,
          contextUsagePercentage: pct,
        },
        stopReason: limits.stopReason(reason, usedTool),
      });
      // 这一帧与 metadataEvent 缺一不可,少任何一帧 Kiro 就转圈不停,不报错、不超时。
      send('contextUsageEvent', { contextUsagePercentage: pct });
      res.end();
    },
    fail,
  };
}

// 路径表只在 kiro/routes.js:它同时管进线与 preload 出线改写,两边各写会改一边漏另一边,Kiro 显示成模型报错。
// 返回 routes.js 给的 kind 原样而非"是不是 chat":否则 probe/misc 路径不被认领,网关回 404,自检误判成改写没生效。
// 必须传 x-amz-target:这一版 KAS 走 AWS JSON,所有操作都是 POST /,操作名只在这个头里。
function match(method, pathname, headers) {
  return routes.kind(method, pathname, routes.target(headers));
}

// 错误信封用 AWS 形状 {__type,message} + x-amzn-errortype;否则 Kiro 只看到 unknown error,真实原因全丢。
function error(res, status, message, type) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'x-amzn-errortype': type || 'InternalServerException' });
  res.end(JSON.stringify({ __type: type || 'InternalServerException', message }));
}

// 这一格面不认控制口令,认启动器签的桥票;server.js 靠 bridge 决定用哪套鉴权。
const bridge = true;

module.exports = { name: 'kiro', bridge, match, parse, open, error };
