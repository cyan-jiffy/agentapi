// 入口面 OpenAI Responses(/v1/responses),给 codex 这类只认 wire_api="responses" 的客户端;请求翻成缝、缝事件翻回 SSE。
// 这是条目生命周期协议而非 delta 协议:output_item.added 必须先发,否则后续 output_text.delta 会全部静默丢弃,最后是空回复。
// 事件顺序固定:created → in_progress → output_item.added → content_part.added → output_text.delta* → done 各层 → completed。
// output_item.done 里的 item 必须带完整累积内容,codex 主要从那儿读;工具配对认 call_id(call_)不认 id(fc_)。
// 实测 codex 0.153.4:previous_response_id 恒 undefined、store:false、input 每轮全量转写,所以不用维护响应缓存。
const crypto = require('crypto');
const log = require('../guard/log');
const seam = require('../seam');
const sse = require('../sse');

const errBody = (message, type) => ({ error: { message, type: type || 'api_error', code: null, param: null } });
const jparse = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
const rid = p => p + crypto.randomBytes(12).toString('hex');

// data:image/png;base64,AAAA → 缝的 image 块。
function toSource(u) {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(u || '');
  if (m) return { type: 'base64', media_type: m[1], data: m[2] };
  return u ? { type: 'url', url: u } : null;
}

/* content 的零件:input_text(进)/ output_text(assistant 出)/ input_image */
function blocksOf(content) {
  if (typeof content === 'string') return content ? [seam.text(content)] : [];
  const out = [];
  for (const p of Array.isArray(content) ? content : []) {
    if (!p || typeof p !== 'object') continue;
    if ((p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') && p.text != null) {
      out.push(seam.text(p.text));
    } else if (p.type === 'input_image') {
      const src = toSource(p.image_url || p.url);
      if (src) out.push(seam.image(src));
    }
  }
  return out;
}

const flat = content => blocksOf(content).filter(b => b.type === 'text').map(b => b.text).join('');

// Responses 的 input 是平铺条目:function_call 挂进前一条 assistant,function_call_output 攒成一条 user,否则上游会看到交替错位。
function toMessages(items) {
  const out = [];
  let pending = null;   // 攒着的 function_call_output,等下一条非它时并成一条 user 消息
  const flush = () => { if (pending) { out.push({ role: 'user', content: pending }); pending = null; } };
  /* tool_use 必须落在 assistant 消息里;连着几个 function_call 就都并进同一条 */
  const addAssistant = bs => {
    const last = out[out.length - 1];
    if (last && last.role === 'assistant') last.content.push(...bs);
    else out.push({ role: 'assistant', content: bs });
  };

  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== 'object') continue;
    switch (it.type) {
      case 'message': {
        flush();
        const bs = blocksOf(it.content);
        if (!bs.length) break;
        /* developer 是 openai 给 system 起的新名字,缝里没有这个概念 */
        if (it.role === 'developer' || it.role === 'system') out.push({ role: 'system', content: bs });
        else if (it.role === 'assistant') out.push({ role: 'assistant', content: bs });
        else out.push({ role: 'user', content: bs });
        break;
      }
      case 'function_call':
        flush();
        addAssistant([seam.toolUse(it.call_id || it.id, it.name, jparse(it.arguments))]);
        break;
      case 'function_call_output':
        (pending || (pending = [])).push(
          seam.toolResult(it.call_id || it.id, typeof it.output === 'string' ? it.output : flat(it.output)));
        break;
      // reasoning/web_search_call 等我们产不出来,出现就丢掉不猜:猜出来的块发进上游比丢掉更危险。
      default: break;
    }
  }
  flush();
  return out;
}

// tools 是扁平结构;namespace(嵌套子工具)与 web_search(托管工具)发不出去,丢掉并在下面记日志。
function toTools(body) {
  const out = [], dropped = [];
  for (const t of body.tools || []) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' && t.name) {
      out.push({ name: t.name, description: t.description, schema: t.parameters });
    } else if (t.type) dropped.push(t.type);
  }
  return { tools: out, dropped };
}

/* 和 openai 那条 face 同一处改名:两边一个说 required,缝说 any */
function toChoice(tc) {
  if (typeof tc === 'string') {
    if (tc === 'required') return 'any';
    if (tc === 'auto' || tc === 'none') return tc;
    return null;
  }
  const n = tc && tc.type === 'function' && tc.name;
  return n ? { name: n } : null;
}

// 这些字段认识但有意不实现,列出来让"不是漏了,是取舍"一眼可见。
const IGNORED = ['store', 'previous_response_id', 'include', 'service_tier',
  'client_metadata', 'access_programs', 'codex_output_schema', 'prompt_cache_key',
  'reasoning', 'parallel_tool_calls'];

function parse(body) {
  const msgs = toMessages(typeof body.input === 'string'
    ? [{ type: 'message', role: 'user', content: body.input }]
    : body.input || []);
  /* instructions 是顶层的一整段系统提示,比 developer 消息还靠前,先拼进去 */
  const sys = [body.instructions || '', ...msgs.filter(m => m.role === 'system').map(m => seam.plain(m.content))]
    .filter(Boolean).join('\n\n');
  const { tools, dropped } = toTools(body);

  const seen = IGNORED.filter(k =>
    Object.prototype.hasOwnProperty.call(body, k) && body[k] != null && body[k] !== false);
  if (seen.length || dropped.length) {
    log.info(`responses 入口:忽略 ${[...seen, ...new Set(dropped)].join('/')}`);
  }

  return seam.session({
    model: body.model || '',
    system: sys,
    messages: msgs.filter(m => m.role !== 'system'),
    tools,
    maxTokens: body.max_output_tokens,
    temperature: body.temperature,
    topP: body.top_p,
    toolChoice: toChoice(body.tool_choice),
    /* `/v1/responses` 是函数调用占位名,整条顺序由 face 自己定 */
    stream: body.stream !== false,
  });
}

// 一个 response 外壳;created/in_progress 阶段 usage 是 null,真 OpenAI 也这样。
const shell = (id, status, model, output, usage) => ({
  id, object: 'response', created_at: Math.floor(Date.now() / 1000),
  status, model, output: output || [],
  parallel_tool_calls: true, tool_choice: 'auto', tools: [],
  usage: usage || null,
  error: null, incomplete_details: null,
});

function open(res, sess) {
  const stream = sess.stream;
  const id = rid('resp_');
  const items = [];              // 已定稿的条目,最后整份塞进 response.completed
  let text = '', box = null;     // box = 当前正在写的文字条目
  let call = null;               // 当前正在写的工具调用
  let usage = null, reason = null;
  let idx = 0, head = false, over = false;

  const write = (type, data) => res.write(sse.frame(type, data));
  const ensureHead = () => {
    if (head || !stream) return;
    head = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    write('response.created', { type: 'response.created', response: shell(id, 'in_progress', sess.model) });
    write('response.in_progress', { type: 'response.in_progress', response: shell(id, 'in_progress', sess.model) });
  };
  // 每一发都先 ensureHead:漏了会让响应头变成默认的,content-type 不是 SSE,客户端当场不认。
  const send = (type, data) => { ensureHead(); write(type, data); };

  // 思考类条目必须丢掉:codex 要 OpenAI 自己加密的 encrypted_content,非 OpenAI 上游变不出来,硬凑会废掉下一轮。

  const openText = () => {
    if (box) return;
    box = { type: 'message', id: rid('msg_'), role: 'assistant', status: 'in_progress', content: [] };
    send('response.output_item.added', { type: 'response.output_item.added', output_index: idx, item: box });
    send('response.content_part.added', {
      type: 'response.content_part.added', item_id: box.id, output_index: idx, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  };
  const closeText = () => {
    if (!box) return;
    const part = { type: 'output_text', text, annotations: [] };
    send('response.output_text.done', { type: 'response.output_text.done', item_id: box.id, output_index: idx, content_index: 0, text });
    send('response.content_part.done', { type: 'response.content_part.done', item_id: box.id, output_index: idx, content_index: 0, part });
    const item = { ...box, status: 'completed', content: [part] };
    send('response.output_item.done', { type: 'response.output_item.done', output_index: idx, item });
    items.push(item);
    box = null; text = ''; idx += 1;
  };
  const openCall = (cid, name) => {
    call = { type: 'function_call', id: rid('fc_'), call_id: cid, name, arguments: '', status: 'in_progress' };
    send('response.output_item.added', { type: 'response.output_item.added', output_index: idx, item: call });
  };
  const closeCall = () => {
    if (!call) return;
    const args = call.arguments || '{}';
    send('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: call.id, output_index: idx, arguments: args });
    const item = { ...call, arguments: args, status: 'completed' };
    send('response.output_item.done', { type: 'response.output_item.done', output_index: idx, item });
    items.push(item);
    call = null; idx += 1;
  };

  /* 首字之前出错还能回正常 HTTP 错误;之后只能发 response.failed 塞进流里 */
  const fail = message => {
    if (over) return;
    over = true;
    if (!stream || !head) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(errBody(message)));
    }
    const r = shell(id, 'failed', sess.model, items);
    r.error = { code: 'api_error', message };
    send('response.failed', { type: 'response.failed', response: r });
    res.end();
  };

  return {
    emit(e) {
      if (over) return;
      switch (e.type) {
        case 'start': return;
        case 'thinking_start':
        case 'thinking':
        case 'thinking_signature': return;   // 见上面:这一面产不出合法的 reasoning 条目
        case 'text':
          openText();
          text += e.text;
          if (stream) send('response.output_text.delta', { type: 'response.output_text.delta', item_id: box.id, output_index: idx, content_index: 0, delta: e.text });
          return;
        case 'tool_start':
          closeText();
          ensureHead();
          openCall(e.id, e.name);
          return;
        case 'tool_args':
          if (call) {
            call.arguments += e.delta;
            if (stream) send('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: call.id, output_index: idx, delta: e.delta });
          }
          return;
        case 'block_stop':
          closeText(); closeCall();
          return;
        case 'usage':
          usage = {
            input_tokens: e.inputTokens || 0,
            output_tokens: e.outputTokens || 0,
            total_tokens: (e.inputTokens || 0) + (e.outputTokens || 0),
            input_tokens_details: { cached_tokens: e.cacheReadTokens || 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          };
          return;
        case 'stop': reason = e.reason || 'end_turn'; return;
        case 'error': fail(e.message);
      }
    },
    end() {
      if (over) return;
      over = true;
      closeText(); closeCall();
      const done = reason === 'max_tokens';
      const r = shell(id, done ? 'incomplete' : 'completed', sess.model, items, usage);
      if (done) r.incomplete_details = { reason: 'max_output_tokens' };
      if (!stream) {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(r));
      }
      ensureHead();
      // 没有 [DONE]:Responses 的收尾判据就是 response.completed,多补哨兵会让严格解析器翻脸。
      send('response.completed', { type: 'response.completed', response: r });
      res.end();
    },
    fail,
  };
}

function match(method, pathname) {
  if (method === 'POST' && (pathname === '/v1/responses' || pathname === '/v1/responses/')) return 'chat';
  return null;
}

function error(res, status, message, type) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(errBody(message, type)));
}

module.exports = { name: 'responses', match, parse, open, error };
