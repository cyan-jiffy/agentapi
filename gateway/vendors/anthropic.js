// 出口商 Anthropic 原生 /messages:吃 api.anthropic.com 及照抄它的 Kimi/GLM;与 vendors/openai.js 三处根本不同,别照抄。
// usage 劈成两个事件:input 只在 message_start 出现,message_delta 只重复 output;中途吐 input 恒 0 且不报错。
// 工具参数只给 index 不给 id,得自己按 index 认人;收尾判据是 message_stop,没有 [DONE]/finish_reason。
const log = require('../guard/log');
const seam = require('../seam');
const sse = require('../sse');

const TIMEOUT_MS = 300000;   // 5 分钟:长回答 + 慢模型的上限,不是重试周期
const MAX_ERR = 400;
const VERSION = '2023-06-01';   // anthropic-version 头是必填,缺了真 Anthropic 直接 400

const cc = (o, b) => (b.cacheControl ? Object.assign(o, { cache_control: b.cacheControl }) : o);

function toBlocks(content) {
  const out = [];
  for (const b of content || []) {
    switch (b.type) {
      case 'text': out.push(cc({ type: 'text', text: b.text }, b)); break;
      case 'image': out.push(cc({ type: 'image', source: b.source }, b)); break;
      // 没有签名的 thinking 块不能回传,真 Anthropic 会 400 拒掉整条会话;这类多半来自没有签名的别家上游。
      case 'thinking':
        if (b.signature) out.push({ type: 'thinking', thinking: b.thinking || '', signature: b.signature });
        break;
      case 'redacted_thinking':
        if (b.data) out.push({ type: 'redacted_thinking', data: b.data });
        break;
      case 'tool_use': out.push(cc({ type: 'tool_use', id: b.id, name: b.name, input: b.input || {} }, b)); break;
      // 缝里叫 id,出去叫 tool_use_id,名字在这一层换回来。
      case 'tool_result':
        out.push(cc({
          type: 'tool_result', tool_use_id: b.id,
          content: typeof b.content === 'string' ? b.content : toBlocks(b.content),
          is_error: !!b.isError,
        }, b));
        break;
    }
  }
  return out;
}

const toTools = sess => sess.tools.map(t =>
  cc({ name: t.name, description: t.description, input_schema: t.schema }, t));   // input_schema,不是 parameters

function toChoice(c) {
  if (c === 'auto') return { type: 'auto' };
  if (c === 'any') return { type: 'any' };
  if (c === 'none') return { type: 'none' };
  if (c && c.name) return { type: 'tool', name: c.name };
  return null;
}

function toBody(sess, up, stream) {
  const body = {
    model: up.model,
    max_tokens: sess.maxTokens,   // Anthropic 必填;seam 默认 4096,所以恒有值
    messages: sess.messages.map(m => ({ role: m.role, content: toBlocks(m.content) }))
      .filter(m => m.content.length),   // 整条塌成空的(比如只剩无签名的 thinking)就别发,发了上游不认
    stream,
  };
  const sys = toBlocks(sess.system);
  if (sys.length) body.system = sys;
  if (sess.tools.length) body.tools = toTools(sess);
  if (sess.temperature != null) body.temperature = sess.temperature;
  if (sess.topP != null) body.top_p = sess.topP;
  if (sess.topK != null) body.top_k = sess.topK;
  if (sess.stop) body.stop_sequences = Array.isArray(sess.stop) ? sess.stop : [sess.stop];
  const tc = toChoice(sess.toolChoice);
  if (tc) body.tool_choice = tc;
  // sess.thinking 原样转发,这里没有 effort 要剥:页面档位在 sess.reasoning,apiType 非 openai 时恒为 auto,两者不能合成一格。
  if (sess.thinking) body.thinking = sess.thinking;
  return body;
}

// 两家口径相反:Anthropic input_tokens 不含缓存,openai prompt_tokens 含;这家不报 cacheMiss/reasoning,恒 null 不是 0。
function usageOf(u) {
  const g = k => (u && u[k] != null ? u[k] : null);
  return {
    in: g('input_tokens'),
    out: g('output_tokens'),
    cacheRead: g('cache_read_input_tokens'),
    cacheWrite: g('cache_creation_input_tokens'),
    cacheMiss: null,
    reasoning: null,
  };
}

/* 带外计量,同 vendors/openai.js。`meter` 可选:不传时行为与从前逐字节相同。 */
function record(meter, u) {
  if (meter && u) meter.usage(usageOf(u));
}

/* stop_reason → seam 的停止原因。认不出来的回 null,让 sink 按"有没有开过工具"兜底 */
const reasonOf = r =>
  (r === 'max_tokens' || r === 'stop_sequence' || r === 'tool_use') ? r : null;

async function call(up, body, outer) {
  const ac = new AbortController();
  if (outer) outer.addEventListener('abort', () => ac.abort(), { once: true });
  const ms = Number(up.timeout) > 0 ? Number(up.timeout) : TIMEOUT_MS;
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(up.baseUrl.replace(/\/+$/, '') + '/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': up.key,                 // 不是 authorization: Bearer
        'anthropic-version': VERSION,
        accept: body.stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// Anthropic 错误信封是 {type:'error',error:{type,message}},比 openai 多一层,别照抄。
async function failFrom(res, k) {
  let detail = '';
  try {
    const j = await res.json();
    detail = (j && j.error && j.error.message) || JSON.stringify(j).slice(0, MAX_ERR);
  } catch { /* 上游没回 JSON */ }
  k.fail(`上游 ${res.status}${detail ? ': ' + detail : ''}`);
}

// 流式与非流式共用这一份块映射;手写两套迟早漂移,而漂移的方向没人知道。
function emitBlock(b, k) {
  if (!b || !b.type) return;
  if (b.type === 'text') k.text(b.text);
  else if (b.type === 'thinking') {
    k.thinkingStart(); k.thinking(b.thinking);
    if (b.signature) k.thinkingSignature(b.signature);
    k.blockStop();
  } else if (b.type === 'redacted_thinking') {
    k.thinkingStart(true); k.thinkingSignature(b.data || ''); k.blockStop();
  } else if (b.type === 'tool_use') {
    k.toolStart(b.id, b.name);
    const a = JSON.stringify(b.input || {});
    if (a && a !== '{}') k.toolArgs(b.id, a);
    k.blockStop();
  }
}

async function stream(sess, up, k, meter) {
  const ac = new AbortController();
  const res = await call(up, toBody(sess, up, true), ac.signal);
  if (!res.ok) return failFrom(res, k);
  if (!res.body) return k.fail('上游未返回流');

  const byIndex = new Map();     // index → { kind, id }:input_json_delta 只给 index,得自己认人
  // 初值 null 不是 0:"没报字段"与"报了 0"是两件事,账本靠此区分;发缝时再 ||0 保持旧行为。
  let input = null, output = null, cacheR = null, cacheW = null;
  let reason = null, stopped = false;

  try {
    for await (const ev of sse.parse(res.body)) {
      if (k.closed) { ac.abort(); break; }   // 客户端提前收尾:顺手把上游掐掉,别挂着读到超时
      let j;
      try { j = JSON.parse(ev.data); } catch { continue; }   // 半包/心跳,跳过不报错
      const t = ev.event || j.type;

      switch (t) {
        case 'message_start': {
          const u = (j.message && j.message.usage) || {};
          // input 只在这里拿得到,message_delta 只重复 output;先存着,收尾一次性吐。
          input = u.input_tokens || 0;
          cacheR = u.cache_read_input_tokens || 0;
          cacheW = u.cache_creation_input_tokens || 0;
          k.start((j.message && j.message.model) || up.model);
          break;
        }
        case 'content_block_start': {
          const b = j.content_block || {};
          const i = j.index == null ? 0 : j.index;
          if (b.type === 'tool_use') {
            byIndex.set(i, { kind: 'tool', id: b.id });
            k.toolStart(b.id, b.name);
          } else if (b.type === 'thinking') {
            byIndex.set(i, { kind: 'think' });
            k.thinkingStart();
          } else if (b.type === 'redacted_thinking') {
            byIndex.set(i, { kind: 'redact' });
            k.thinkingStart(true);
            if (b.data) k.thinkingSignature(b.data);
          } else {
            byIndex.set(i, { kind: 'text' });   // 文字块这里不发事件,等 delta
          }
          break;
        }
        case 'content_block_delta': {
          const d = j.delta || {};
          const c = byIndex.get(j.index == null ? 0 : j.index);
          if (d.type === 'text_delta') k.text(d.text);
          else if (d.type === 'thinking_delta') k.thinking(d.thinking);
          else if (d.type === 'signature_delta') k.thinkingSignature(d.signature);
          else if (d.type === 'input_json_delta' && c) k.toolArgs(c.id, d.partial_json);
          /* citations_delta 等:丢掉 */
          break;
        }
        case 'content_block_stop': k.blockStop(); break;
        case 'message_delta': {
          const d = j.delta || {};
          if (d.stop_reason) reason = d.stop_reason;
          const u = j.usage || {};
          if (u.output_tokens != null) output = u.output_tokens;
          // 只收非零值:照抄的网关会重发整个 usage,里面的 0 会把 message_start 真值冲成 0,症状是上下文计数永远 0。
          if (u.input_tokens) input = u.input_tokens;
          if (u.cache_read_input_tokens) cacheR = u.cache_read_input_tokens;
          if (u.cache_creation_input_tokens) cacheW = u.cache_creation_input_tokens;
          break;
        }
        case 'message_stop': stopped = true; break;
        // 心跳绝不是错误,当成错误会把一条正常的流判死。
        case 'ping': break;
        case 'error':
          stopped = true;
          k.fail((j.error && j.error.message) || '上游报错');
          break;
        // 不认识的事件跳过:上游加新事件不该把我们弄挂。
      }
    }
  } catch (e) {
    // 已有 2xx 后抛是"流断了"而非"连不上",必须分开报,否则会把人送去查 DNS/端口;细节只进日志。
    if (!k.closed) { log.warn(`上游流中断: ${e.message}`); k.fail('上游流意外中断'); }
    return;
  }

  if (k.closed) return;
  // input 只在 message_start 出现过,必须一次吐完;||0 是缝的旧行为,账本走下面那一行的原始值。
  k.usage(input || 0, output || 0, cacheR || 0, cacheW || 0);
  record(meter, { input_tokens: input, output_tokens: output,
    cache_read_input_tokens: cacheR, cache_creation_input_tokens: cacheW });
  if (!stopped && !reason) return k.fail('上游流意外中断');
  k.finish(reasonOf(reason));
}

async function once(sess, up, k, meter) {
  const res = await call(up, toBody(sess, up, false));
  if (!res.ok) return failFrom(res, k);
  let j;
  try { j = await res.json(); } catch { return k.fail('上游返回非 JSON'); }
  if (j.type === 'error') return k.fail((j.error && j.error.message) || '上游报错');
  k.start(j.model || up.model);
  for (const b of j.content || []) emitBlock(b, k);
  const u = j.usage || {};
  k.usage(u.input_tokens || 0, u.output_tokens || 0,
    u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0);
  record(meter, j.usage);
  k.finish(reasonOf(j.stop_reason));
}

async function run(sess, up, k, meter) {
  if (!up || !up.key) return k.fail('未配置上游密钥');
  if (!up.baseUrl) return k.fail('未配置上游地址');
  log.info(`→ ${up.model}(anthropic) · ${seam.digest(sess)}`);
  try {
    await (sess.stream ? stream(sess, up, k, meter) : once(sess, up, k, meter));
  } catch (e) {
    k.fail(e.name === 'AbortError' ? '上游超时' : `上游不可达: ${e.message}`);
  }
}

module.exports = { apiType: 'anthropic', run, toBody, toMessages: toBlocks, usageOf };
