// 缝(唯一规范形状):入口面把各家请求翻成 session,出口商翻成上游协议并回吐流事件,两边互不认识,加面或加商都不用动对面。
// session: { model, system[块], messages[], tools[], maxTokens, temperature, topP, stop, toolChoice, thinking, topK, stream }。
// reasoning 不进 session():由 server.js 在会话建好后带外挂上,客户端不能自己选档位;system 必须是块数组,因为 cache_control 只能挂块上。
// 流事件顺序:{start, thinking_start, thinking, thinking_signature, text, tool_start, tool_args, block_stop, usage, stop, error}。
// 思维链走 thinking* 绝不混进 text,漏处理应"少显示"而不是当答案;cacheControl 只有 vendors/anthropic.js 消费,openai 兼容上游不看。
// 纯形状与搬运:不碰 IO、不碰网络、不知道任何厂家。

// cache_control 在缝里统一叫 cacheControl;传入的是标记本身(Anthropic 为 {type:'ephemeral'}),规整由 ccOf 负责。
const withCC = (b, c) => (c ? Object.assign(b, { cacheControl: c }) : b);
const ccOf = o => (o && (o.cacheControl || o.cache_control)) || null;

const text = (t, c) => withCC({ type: 'text', text: String(t ?? '') }, c);
const image = (source, c) => withCC({ type: 'image', source }, c);
const thinking = (t, sig, c) => withCC({ type: 'thinking', thinking: String(t ?? ''), signature: sig || undefined }, c);
const redactedThinking = (data, c) => withCC({ type: 'redacted_thinking', data }, c);
const toolUse = (id, name, input, c) => withCC({ type: 'tool_use', id, name, input: input || {} }, c);
const toolResult = (id, content, isError, c) =>
  withCC({ type: 'tool_result', id, content, isError: !!isError }, c);

/* 收口的写法都允许:字符串、单个块、块数组 */
function blocks(content) {
  if (content == null) return [];
  if (typeof content === 'string') return content ? [text(content)] : [];
  const arr = Array.isArray(content) ? content : [content];
  const out = [];
  for (const b of arr) {
    if (typeof b === 'string') { if (b) out.push(text(b)); continue; }
    if (!b || typeof b !== 'object') continue;
    const c = ccOf(b);
    switch (b.type) {
      case 'text': out.push(text(b.text, c)); break;
      case 'image': out.push(image(b.source, c)); break;
      case 'thinking': out.push(thinking(b.thinking, b.signature, c)); break;
      case 'redacted_thinking': out.push(redactedThinking(b.data, c)); break;
      case 'tool_use': out.push(toolUse(b.id, b.name, b.input, c)); break;
      case 'tool_result': out.push(toolResult(b.tool_use_id || b.id, b.content, b.isError ?? b.is_error, c)); break;
      // 不认识的块丢掉不猜:以前兜底成 text(JSON.stringify),会把 thinking/document 序列化进正文,不报错却静默变差。
    }
  }
  return out;
}

const message = (role, content) => ({ role, content: blocks(content) });

function session(o) {
  const s = {
    model: o.model || '',
    // system 存块数组(cache_control 只能挂块上);字符串写法照样收,拼成一块。
    system: o.system == null ? []
      : typeof o.system === 'string' ? (o.system ? [text(o.system)] : [])
      : blocks(o.system),
    messages: (o.messages || []).map(m => message(m.role === 'assistant' ? 'assistant' : 'user', m.content)),
    tools: (o.tools || []).map(t => withCC({
      name: t.name,
      description: t.description || '',
      schema: t.input_schema || t.schema || t.parameters || { type: 'object', properties: {} },
    }, ccOf(t))),
    maxTokens: Number(o.maxTokens) || 4096,
    temperature: o.temperature == null ? null : Number(o.temperature),
    topP: o.topP == null ? null : Number(o.topP),
    topK: o.topK == null ? null : Number(o.topK),
    stop: o.stop || null,                 // 字符串或字符串数组
    toolChoice: o.toolChoice || null,     // 'auto' | 'any' | 'none' | { name }
    thinking: o.thinking || null,         // 请求级:{ type:'enabled', budget_tokens }
    stream: o.stream !== false,
  };
  if (!s.messages.length) throw new Error('会话至少需要一条消息');
  return s;
}

/* 给日志用的一行摘要:只说形状,不吐正文 */
function digest(s) {
  const n = t => t.reduce((a, m) => a + m.content.length, 0);
  return `${s.messages.length} 条消息/${n(s.messages)} 块 · ${s.tools.length} 个工具 · model=${s.model || '(默认)'} · max=${s.maxTokens}`;
}

// 纯文本出口:openai 兼容上游没有块的概念,只能压成一段话;工具块用占位,不编造内容。
function part(b) {
  switch (b.type) {
    case 'text': return b.text;
    case 'tool_use': return `[调用 ${b.name}]`;
    case 'tool_result': return `[工具结果 ${b.id}]`;
    /* 图片:这里只是占位。真图收不收由出口商按上游能力定(见 vendors/openai.js 的 vision) */
    case 'image': return '[图片]';
    // 思维链必须显式吃掉:落到兜底会渲染成「[工具结果 undefined]」,不报错却往对话塞假话。
    case 'thinking':
    case 'redacted_thinking': return '';
    default: return '';
  }
}

function plain(bs) {
  return bs.map(part).filter(Boolean).join('\n');
}

const ev = {
  start: model => ({ type: 'start', model }),
  // redacted 是整块密文无增量,入口面必须缓冲到收全再发 content_block_start。
  thinkingStart: redacted => (redacted ? { type: 'thinking_start', redacted: true } : { type: 'thinking_start' }),
  thinking: text => ({ type: 'thinking', text }),
  thinkingSignature: signature => ({ type: 'thinking_signature', signature }),
  text: text => ({ type: 'text', text }),
  toolStart: (id, name) => ({ type: 'tool_start', id, name }),
  toolArgs: (id, delta) => ({ type: 'tool_args', id, delta }),
  // 块结束事件:相邻同类块之间没有它会粘成一块;tool_stop 是旧名。
  blockStop: id => (id == null ? { type: 'block_stop' } : { type: 'block_stop', id }),
  usage: (inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens) => ({
    type: 'usage',
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheReadTokens || 0,
    cacheWriteTokens: cacheWriteTokens || 0,
  }),
  stop: (reason, toolUse) => ({ type: 'stop', reason: reason || 'end_turn', toolUse: !!toolUse }),
  error: message => ({ type: 'error', message }),
};

/* 出口商只管吐事件,顺序/收尾由这里兜:保证 start 打头、stop 或 error 收尾,且之后不再有事件 */
function sink(emit) {
  let started = false, done = false, sawTool = false;
  const send = e => {
    if (done) return;
    if (!started && e.type !== 'start') { started = true; emit(ev.start('')); }
    if (e.type === 'start') started = true;
    if (e.type === 'tool_start') sawTool = true;
    if (e.type === 'stop' || e.type === 'error') done = true;
    emit(e);
  };
  return {
    start: m => send(ev.start(m)),
    thinkingStart: r => send(ev.thinkingStart(r)),
    thinking: t => { if (t) send(ev.thinking(t)); },
    thinkingSignature: s => { if (s) send(ev.thinkingSignature(s)); },
    text: t => { if (t) send(ev.text(t)); },
    toolStart: (id, name) => send(ev.toolStart(id, name)),
    toolArgs: (id, d) => { if (d) send(ev.toolArgs(id, d)); },
    /* toolStop 是 blockStop 的旧名:出口商按老写法调它,线上只有 block_stop 一种事件 */
    toolStop: id => send(ev.blockStop(id)),
    blockStop: id => send(ev.blockStop(id)),
    usage: (i, o, cr, cw) => send(ev.usage(i, o, cr, cw)),
    /* 出口商说完了:没收过 stop 就补一个(是否 tool_use 看有没有开过工具) */
    finish: (reason) => send(ev.stop(reason || (sawTool ? 'tool_use' : 'end_turn'), sawTool)),
    fail: msg => send(ev.error(msg)),
    get closed() { return done; },
  };
}

module.exports = {
  text, image, thinking, redactedThinking, toolUse, toolResult,
  blocks, message, session, digest, plain, ev, sink,
};
