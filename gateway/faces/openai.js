// 入口面 OpenAI 兼容 /chat/completions:请求翻成缝、缝事件翻回 OpenAI SSE chunk;与 vendors/openai.js(出口)方向相反,别合并。
const crypto = require('crypto');
const seam = require('../seam');
const sse = require('../sse');

const errBody = (message, type) => ({ error: { message, type: type || 'api_error', code: null, param: null } });
const jparse = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };

// data:image/png;base64,AAAA → 缝的 image 块;非 data 的远端 URL 也留着。
function toSource(u) {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(u || '');
  if (m) return { type: 'base64', media_type: m[1], data: m[2] };
  return u ? { type: 'url', url: u } : null;
}

/* openai 的 content 可以是字符串,也可以是分段数组(vision) */
function blocksOf(content) {
  if (typeof content === 'string') return content ? [seam.text(content)] : [];
  const out = [];
  for (const p of Array.isArray(content) ? content : []) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && p.text != null) out.push(seam.text(p.text));
    else if (p.type === 'image_url') {
      const src = toSource(p.image_url && p.image_url.url);
      if (src) out.push(seam.image(src));
    }
  }
  return out;
}

function flat(content) {
  if (typeof content === 'string') return content;
  return blocksOf(content).filter(b => b.type === 'text').map(b => b.text).join('');
}

// 连续的 role:'tool' 消息要先攒着再并成一条 user 消息(缝里工具结果是 user 消息中的块),否则与上游"工具结果紧跟 assistant"对不上。
function toMessages(body) {
  const out = [];
  let pending = null;
  const flush = () => { if (pending) { out.push({ role: 'user', content: pending }); pending = null; } };

  for (const m of body.messages || []) {
    /* 'developer' 是 openai 给 system 起的新名字,缝里没有这个概念 */
    const role = m.role === 'developer' ? 'system' : m.role;
    if (role === 'system') { flush(); if (m.content) out.push({ role: 'system', content: blocksOf(m.content) }); continue; }
    if (role === 'tool') {
      (pending || (pending = [])).push(seam.toolResult(m.tool_call_id, flat(m.content)));
      continue;
    }
    flush();
    if (role === 'assistant') {
      const bs = [];
      const t = flat(m.content);
      if (t) bs.push(seam.text(t));
      for (const tc of m.tool_calls || []) {
        const fn = tc.function || {};
        bs.push(seam.toolUse(tc.id, fn.name, jparse(fn.arguments)));
      }
      if (bs.length) out.push({ role: 'assistant', content: bs });
      continue;
    }
    const bs = blocksOf(m.content);
    if (bs.length) out.push({ role: 'user', content: bs });
  }
  flush();
  return out;
}

function toTools(body) {
  return (body.tools || [])
    .filter(t => t && t.type === 'function' && t.function && t.function.name)
    .map(t => ({ name: t.function.name, description: t.function.description, schema: t.function.parameters }));
}

/* openai 说 'required',缝说 'any' —— 这一处两边不同名,其余的照搬 */
function toChoice(tc) {
  if (tc === 'required') return 'any';
  if (tc === 'auto' || tc === 'none') return tc;
  const n = tc && tc.type === 'function' && tc.function && tc.function.name;
  return n ? { name: n } : null;
}

function parse(body) {
  const msgs = toMessages(body);
  const sys = msgs.filter(m => m.role === 'system')
    .map(m => seam.plain(m.content)).filter(Boolean).join('\n\n');
  return seam.session({
    model: body.model || '',
    system: sys,
    messages: msgs.filter(m => m.role !== 'system'),
    tools: toTools(body),
    /* 新客户端发 max_completion_tokens,老的发 max_tokens —— 两个都收 */
    maxTokens: body.max_tokens ?? body.max_completion_tokens,
    temperature: body.temperature,
    topP: body.top_p,
    stop: body.stop,
    toolChoice: toChoice(body.tool_choice),
    stream: body.stream !== false,
  });
}

// 缝的停止原因 → openai 的 finish_reason。
const reasonOf = r =>
  r === 'tool_use' ? 'tool_calls'
    : r === 'max_tokens' ? 'length'
    : r === 'stop_sequence' ? 'stop'
    : 'stop';

// body 是面自己的请求细节(stream_options 等),不塞进缝:是否在流末尾带 usage 纯粹是 openai 的规矩。
function open(res, sess, body) {
  const stream = sess.stream;
  const id = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  const wantUsage = !!(body && body.stream_options && body.stream_options.include_usage);

  const calls = [];              // 攒着的工具调用(非流式要整份,流式要 index)
  let text = '', reason = null, usage = null, cur = null, head = false, over = false;

  const send = o => res.write(sse.frame(null, o));
  const chunk = (delta, finish) => ({
    id, object: 'chat.completion.chunk', created, model: sess.model,
    choices: [{ index: 0, delta, finish_reason: finish || null }],
  });
  const ensureHead = () => {
    if (head || !stream) return;
    head = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    /* 第一帧按惯例先报角色,正文从下一帧开始 */
    send(chunk({ role: 'assistant', content: '' }, null));
  };

  /* 首字之前出错还能回正常 HTTP 错误;之后只能塞进流里 */
  const fail = message => {
    if (over) return;
    over = true;
    if (!stream || !head) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(errBody(message)));
    }
    send({ error: { message, type: 'api_error', code: null, param: null } });
    res.write('data: [DONE]' + sse.LINE);
    res.end();
  };

  return {
    emit(e) {
      if (over) return;
      switch (e.type) {
        case 'start': return;
        // openai 没有思维链概念,必须丢掉且绝不混进 content,否则等于把思维链当答案且无人报错。
        case 'thinking_start':
        case 'thinking':
        case 'thinking_signature': return;
        case 'text':
          text += e.text;
          ensureHead();
          if (stream) send(chunk({ content: e.text }, null));
          return;
        case 'tool_start': {
          cur = { index: calls.length, id: e.id, name: e.name, args: '' };
          calls.push(cur);
          ensureHead();
          /* 首帧要带 id / type / name,后续增量只带 index + arguments */
          if (stream) send(chunk({ tool_calls: [{ index: cur.index, id: cur.id, type: 'function', function: { name: cur.name, arguments: '' } }] }, null));
          return;
        }
        case 'tool_args':
          if (cur) {
            cur.args += e.delta;
            if (stream) send(chunk({ tool_calls: [{ index: cur.index, function: { arguments: e.delta } }] }, null));
          }
          return;
        case 'block_stop': cur = null; return;
        case 'usage':
          usage = {
            prompt_tokens: e.inputTokens || 0,
            completion_tokens: e.outputTokens || 0,
            total_tokens: (e.inputTokens || 0) + (e.outputTokens || 0),
          };
          return;
        case 'stop': reason = e.reason || 'end_turn'; return;
        case 'error': fail(e.message);
      }
    },
    end() {
      if (over) return;
      over = true;
      const fr = reasonOf(reason);
      if (!stream) {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json' });
        const message = { role: 'assistant', content: text || null };
        if (calls.length) {
          message.tool_calls = calls.map(c => ({
            id: c.id, type: 'function',
            function: { name: c.name, arguments: c.args || '{}' },
          }));
        }
        return res.end(JSON.stringify({
          id, object: 'chat.completion', created, model: sess.model,
          choices: [{ index: 0, message, finish_reason: fr }],
          usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }));
      }
      ensureHead();
      send(chunk({}, fr));
      // 只有客户点名 include_usage 才发;平白多一帧会让严格的解析器翻脸。
      if (wantUsage && usage) {
        send({ id, object: 'chat.completion.chunk', created, model: sess.model, choices: [], usage });
      }
      res.write('data: [DONE]' + sse.LINE);
      res.end();
    },
    fail,
  };
}

function match(method, pathname) {
  if (method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/v1/chat/completions/')) return 'chat';
  return null;
}

function error(res, status, message, type) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(errBody(message, type)));
}

module.exports = { name: 'openai', match, parse, open, error };
