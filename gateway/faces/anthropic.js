// 入口面 Anthropic Messages:把 /v1/messages 请求翻成缝、把缝事件翻回 Anthropic SSE,不认识任何厂家。
const crypto = require('crypto');
const seam = require('../seam');
const sse = require('../sse');

const errBody = (message, type) => ({ type: 'error', error: { type: type || 'api_error', message } });

function flat(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(b => (b && b.type === 'text' ? b.text : typeof b === 'string' ? b : '')).join('');
  }
  return '';
}

// 块类型收编统一交给 seam.blocks:这里不再自己认一遍,否则会把出口商的能力问题(如吃图)编码进入口面。

function toChoice(tc) {
  if (!tc || !tc.type) return null;
  if (tc.type === 'auto') return 'auto';
  if (tc.type === 'any') return 'any';
  if (tc.type === 'none') return 'none';
  if (tc.type === 'tool' && tc.name) return { name: tc.name };
  return null;
}

function parse(body) {
  return seam.session({
    model: body.model || '',
    // system 原样交给缝以保住 cache_control(唯一能挂缓存标记的地方),拆成字符串就丢了;旧客户端的纯字符串也照样收。
    system: body.system,
    messages: (body.messages || []).map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
    tools: (body.tools || []).map(t => ({
      name: t.name, description: t.description,
      schema: t.input_schema, cache_control: t.cache_control,
    })),
    maxTokens: body.max_tokens,
    temperature: body.temperature,
    topP: body.top_p,
    topK: body.top_k,
    stop: body.stop_sequences,
    toolChoice: toChoice(body.tool_choice),
    thinking: body.thinking,
    // Anthropic 的 stream 缺省是 false:写成 !== false 会让无 stream 的请求收到 SSE,客户端解析失败并 fail-closed 禁用工具。
    stream: body.stream === true,
  });
}

function open(res, sess) {
  const stream = sess.stream;
  const id = 'msg_' + crypto.randomBytes(12).toString('hex');
  const blocks = [];                         // 非流式:攒齐了再回
  let cur = null, index = -1, head = false, over = false;
  let usage = { input_tokens: 0, output_tokens: 0 };
  let reason = 'end_turn';

  const send = s => res.write(sse.frame(s.event, s.data));
  const ensureHead = () => {
    if (head || !stream) return;
    head = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    send({ event: 'message_start', data: { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: sess.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } } });
  };
  // 流式边收边发、非流式只攒,两条路共用同一个"当前块",免得同一套映射写两遍后各自漂移。
  const closeBlock = () => {
    if (!cur) return;
    // redacted 无 delta,整块密文在 content_block_start 一次给完,所以 start 必须等收全再发。
    if (cur.kind === 'redact') {
      if (stream) {
        send({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'redacted_thinking', data: cur.data } } });
        send({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
      }
      blocks.push({ type: 'redacted_thinking', data: cur.data });
      cur = null;
      return;
    }
    if (stream) send({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
    if (cur.kind === 'text') blocks.push({ type: 'text', text: cur.text });
    else if (cur.kind === 'think') blocks.push({ type: 'thinking', thinking: cur.text, signature: cur.sig });
    else blocks.push({ type: 'tool_use', id: cur.id, name: cur.name, input: jparse(cur.json) });
    cur = null;
  };
  /* 首字之前出错还能回正常 HTTP 错误;之后只能塞进流里 */
  const fail = message => {
    if (over) return;
    over = true;
    if (!stream || !head) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(errBody(message)));
    }
    send({ event: 'error', data: { type: 'error', error: { type: 'api_error', message } } });
    res.end();
  };

  return {
    emit(e) {
      if (over) return;
      switch (e.type) {
        case 'start': return;
        // 思维链走自己的块,混进 text 等于把思维链当答案发给客户端。
        case 'thinking_start':
          closeBlock(); index += 1; ensureHead();
          /* 密文块不在这儿发 start,攒着(见 closeBlock) */
          if (e.redacted) { cur = { kind: 'redact', data: '' }; return; }
          cur = { kind: 'think', text: '', sig: '' };
          if (stream) send({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } } });
          return;
        case 'thinking':
          if (cur && cur.kind === 'think') {
            cur.text += e.text;
            if (stream) send({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: e.text } } });
          }
          return;
        // 签名是思维链回传的前提:缺了它下一轮把 thinking 块送回真 Anthropic 会 400。
        case 'thinking_signature':
          // 密文块收进 data 且不发 delta:redacted 从来没有 delta。
          if (cur && cur.kind === 'redact') { cur.data += e.signature; return; }
          if (cur && cur.kind === 'think') {
            cur.sig += e.signature;
            if (stream) send({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: e.signature } } });
          }
          return;
        case 'text':
          if (!cur || cur.kind !== 'text') {
            closeBlock(); index += 1; cur = { kind: 'text', text: '' }; ensureHead();
            if (stream) send({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } });
          }
          cur.text += e.text;
          if (stream) send({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: e.text } } });
          return;
        case 'tool_start':
          closeBlock(); index += 1; cur = { kind: 'tool', id: e.id, name: e.name, json: '' }; ensureHead();
          if (stream) send({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: e.id, name: e.name, input: {} } } });
          return;
        case 'tool_args':
          if (cur && cur.kind === 'tool') {
            cur.json += e.delta;
            if (stream) send({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: e.delta } } });
          }
          return;
        case 'block_stop': closeBlock(); return;
        case 'usage':
          usage = { input_tokens: e.inputTokens || 0, output_tokens: e.outputTokens || 0 };
          // 缓存命中/写入的 token 数原来全丢,claude cli 会显示它们。
          if (e.cacheReadTokens) usage.cache_read_input_tokens = e.cacheReadTokens;
          if (e.cacheWriteTokens) usage.cache_creation_input_tokens = e.cacheWriteTokens;
          return;
        case 'stop': reason = e.reason || 'end_turn'; return;
        case 'error': fail(e.message);
      }
    },
    end() {
      if (over) return;
      over = true;
      closeBlock();
      if (!stream) {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          id, type: 'message', role: 'assistant', model: sess.model,
          content: blocks, stop_reason: reason, stop_sequence: null, usage,
        }));
      }
      ensureHead();
      send({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: deltaUsage(usage) } });
      send({ event: 'message_stop', data: { type: 'message_stop' } });
      res.end();
    },
    fail,
  };
}

function jparse(s) {
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

// message_delta 补发 input_tokens:真 Anthropic 只重复 output,而我们的 message_start 在知道用量前就发了,不补则 claude 上下文计数恒为 0。
const deltaUsage = u => Object.assign(
  { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0 }, cacheBits(u));

/* 缓存相关的两个数只在非零时才出现在帧里 —— Anthropic 自己也是这么发的 */
function cacheBits(u) {
  const o = {};
  if (u.cache_read_input_tokens) o.cache_read_input_tokens = u.cache_read_input_tokens;
  if (u.cache_creation_input_tokens) o.cache_creation_input_tokens = u.cache_creation_input_tokens;
  return o;
}

function countTokens(body) {
  // 估算:上游不提供分词器,按 ~3.5 字符/token 猜;claude 只拿它估上下文,不参与计费。
  let chars = 0;
  // system 现在是块数组;原来只认字符串导致数组算 0,上下文估短会让 claude 提前压缩,且不报错。
  const sys = typeof body.system === 'string' ? body.system
    : Array.isArray(body.system) ? seam.plain(seam.blocks(body.system)) : '';
  chars += sys.length;
  for (const m of body.messages || []) chars += flat(m.content).length + JSON.stringify(m.content || '').length;
  for (const t of body.tools || []) chars += (t.name || '').length + (t.description || '').length + JSON.stringify(t.input_schema || {}).length;
  return { input_tokens: Math.ceil(chars / 3.5) + (body.messages || []).length * 4 };
}

// /v1/models 故意不在这里:它被 Anthropic 与 OpenAI 共用,归属会随 FACES 顺序静默改变,改由 server.js 同时给两种信封。
function match(method, pathname) {
  if (method === 'POST' && (pathname === '/v1/messages' || pathname === '/v1/messages/')) return 'chat';
  if (method === 'POST' && pathname === '/v1/messages/count_tokens') return 'count';
  return null;
}

function error(res, status, message, type) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(errBody(message, type)));
}

module.exports = { name: 'anthropic', match, parse, open, countTokens, error };
