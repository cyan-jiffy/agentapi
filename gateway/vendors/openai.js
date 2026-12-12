// 出口商 OpenAI 兼容 /chat/completions:吃 DeepSeek/Moonshot/通义/GLM/Grok/火山/混元/Gemini/自建;只认 SSE,不缓存不留正文,日志只说形状。
const log = require('../guard/log');
const seam = require('../seam');

const TIMEOUT_MS = 300000;   // 5 分钟:长回答 + 慢模型的上限,不是重试周期
const MAX_ERR = 400;         // 上游报错最多回显这么多字,防刷屏

const IMG_OMIT = '[图片] 当前上游不接受图片,此处已省略';
const empty = c => (Array.isArray(c) ? c.length === 0 : !c);

function toImageUrl(b) {
  const s = b.source || {};
  const url = s.type === 'base64' ? `data:${s.media_type};base64,${s.data}` : (s.url || '');
  return { type: 'image_url', image_url: { url } };
}

// 只数不比、内容一个字不留:用于证伪"图没到上游",因为账本 token 数看不出图在不在。
function shapeOf(body, up) {
  const msgs = body.messages || [];
  let imgs = 0, omit = 0;
  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    imgs += m.content.filter(p => p && p.type === 'image_url').length;
    // 走了文字降级的图也要数,否则"图 0 张"分不清是入口丢的还是出口按能力降级。
    omit += m.content.filter(p => p && p.type === 'text' && p.text === IMG_OMIT).length;
  }
  return { msgs: msgs.length, chars: JSON.stringify(body).length, imgs, omit };
}

// 降级发生在这里:图省不省由出口商按上游 vision 能力定,入口面只负责原样带进缝。
function contentOf(bs, up) {
  if (!bs.some(b => b.type === 'image')) {
    // 没有图就保持纯字符串:与老形状逐字节一致,别让所有上游都去吃多段数组。
    return bs.filter(b => b.type === 'text').map(b => b.text).join('');
  }
  return bs.map(b => {
    if (b.type === 'text') return { type: 'text', text: b.text };
    if (b.type === 'image') return up.vision ? toImageUrl(b) : { type: 'text', text: IMG_OMIT };
    return null;   // 思维链等:不是正文
  }).filter(Boolean);
}

// 只说类型和长度、不吐 base64;图落在哪条消息会决定上游能否解析,以 /image/ 开头的 system 是兜底位置。
function shapeProbe(body) {
  return (body.messages || []).map((m, i) => {
    if (!Array.isArray(m.content)) return `${i}:${m.role}:text(${String(m.content).length})`;
    const parts = m.content.map(p => p.type === 'image_url'
      ? `image(${(p.image_url && p.image_url.url || '').length})` : p.type);
    return `${i}:${m.role}:${parts.join('+')}`;
  }).join(' | ');
}

function toMessages(sess, up) {
  const out = [];
  // 回传思维链只在带工具时做:别家 openai 兼容上游对 assistant 未承诺字段没有安全保证。
  const withTools = sess.tools.length > 0;
  const sys = seam.plain(sess.system);     // system 在缝里是块数组;空数组必须不发声,别发一条空 system
  if (sys) out.push({ role: 'system', content: sys });
  for (const m of sess.messages) {
    const content = contentOf(m.content, up);
    if (m.role === 'assistant') {
      const msg = { role: 'assistant', content };
      const calls = m.content.filter(b => b.type === 'tool_use');
      if (calls.length) {
        msg.tool_calls = calls.map(c => ({
          id: c.id, type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.input || {}) },
        }));
      }
      // DeepSeek 思考档带 tools 时,后续轮不传 reasoning_content 会直接 400;它是 assistant 消息字段而非 content 块,只认 thinking 块。
      if (withTools) {
        const think = m.content.filter(b => b.type === 'thinking').map(b => b.thinking).join('');
        if (think) msg.reasoning_content = think;
      }
      out.push(msg);
      continue;
    }
    // 工具结果必须紧跟带 tool_calls 的 assistant,所以先出 tool 消息再出用户文本。
    for (const r of m.content.filter(b => b.type === 'tool_result')) {
      out.push({
        role: 'tool', tool_call_id: r.id,
        // 工具结果里也可能夹图;压成纯文本用 plain:它认图,也认得思维链该丢。
        content: typeof r.content === 'string' ? r.content : seam.plain(seam.blocks(r.content)),
      });
    }
    if (!empty(content)) out.push({ role: 'user', content });
  }
  return out;
}

function toTools(sess) {
  return sess.tools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.schema },
  }));
}

// seam 的中立说法 → openai 的说法。
function toToolChoice(c) {
  if (c === 'any') return 'required';
  if (typeof c === 'object' && c.name) return { type: 'function', function: { name: c.name } };
  return c;   // 'auto' / 'none' 两边同名
}

// 读 sess.reasoning(我们定的档位)而非 sess.thinking(客户端自带、属 Anthropic 语义):读后者会让默认值悄悄改变行为。
const TH_TYPES = new Set(['enabled', 'disabled']);
const EFFORTS = new Set(['low', 'high', 'max']);

function thinkingOf(sess) {
  const r = sess.reasoning;
  if (!r || !TH_TYPES.has(r.thinking && r.thinking.type)) return null;
  // off 要求显式 disabled 且不再发 effort,强度只在 enabled 时带;不靠 decision 保证,在这里再钉一次。
  const on = r.thinking.type === 'enabled';
  return { type: r.thinking.type, effort: on && EFFORTS.has(r.effort) ? r.effort : null };
}

// 唯一知道 DeepSeek 拼写的地方,所以留在出口商;??null 区分"没报"与"报了 0";cached_tokens 不读,它没有文档承诺。
function usageOf(u) {
  const det = (u && u.completion_tokens_details) || {};
  return {
    in: u && u.prompt_tokens != null ? u.prompt_tokens : null,
    out: u && u.completion_tokens != null ? u.completion_tokens : null,
    cacheRead: u && u.prompt_cache_hit_tokens != null ? u.prompt_cache_hit_tokens : null,
    cacheMiss: u && u.prompt_cache_miss_tokens != null ? u.prompt_cache_miss_tokens : null,
    cacheWrite: null,
    reasoning: det.reasoning_tokens != null ? det.reasoning_tokens : null,
  };
}

// 带外计量:meter 可选,不传时与从前逐字节相同;命中/未命中与思考 token 是记账细节,扩缝会污染中立形状。
function record(meter, u) {
  if (meter && u) meter.usage(usageOf(u));
}

function toBody(sess, up, stream) {
  const body = {
    model: up.model,
    messages: toMessages(sess, up),
    max_tokens: sess.maxTokens,
    stream,
  };
  if (sess.tools.length) body.tools = toTools(sess);
  const th = thinkingOf(sess);
  if (th) {
    body.thinking = { type: th.type };
    // 强度必须顶层平铺;嵌进 thinking 里上游不报错,只是当它不存在,账本 reasoning_tokens 恒 0。
    if (th.effort) body.reasoning_effort = th.effort;
  }
  if (sess.temperature != null) body.temperature = sess.temperature;
  if (sess.topP != null) body.top_p = sess.topP;
  // 有的上游(grok-4.7 实测)直接 400 拒收 stop;被拒过一次就对本进程别发,不然客户端每条都挂。
  if (sess.stop && !NO_STOP.has(upKey(up))) body.stop = sess.stop;
  if (sess.toolChoice) body.tool_choice = toToolChoice(sess.toolChoice);
  if (stream) body.stream_options = { include_usage: true };
  return body;
}

/* finish_reason → seam 停止原因 */
function reasonOf(r, sawTool) {
  if (r === 'tool_calls' || r === 'function_call') return 'tool_use';
  if (r === 'length') return 'max_tokens';
  if (r === 'content_filter') return 'stop_sequence';
  if (r === 'stop') return 'end_turn';
  return sawTool ? 'tool_use' : 'end_turn';
}

// outer 是调用方取消信号:客户端提前收尾时掐掉上游,否则 SSE 会挂到 5 分钟超时才松手。
async function call(up, body, outer) {
  const ac = new AbortController();
  if (outer) outer.addEventListener('abort', () => ac.abort(), { once: true });
  // up.timeout 来自配置;不接它等于给下一个 vendor 立"死字段可以照抄"的坏榜样。
  const ms = Number(up.timeout) > 0 ? Number(up.timeout) : TIMEOUT_MS;
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(up.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + up.key,
        accept: body.stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } finally {
    clearTimeout(timer);   // 流式:超时只覆盖"建连 + 首包",之后的读取不受它管
  }
}

// 上游不认 stop 时的自愈:只在 400 正文点名 stop 时记下该 baseUrl+model,去掉参数重发一次;别把未知 400 也重试。
const NO_STOP = new Set();
const upKey = up => String(up.baseUrl || '') + '|' + String(up.model || '');
const STOP400 = /does not support parameter stop\b/i;

async function request(up, sess, isStream, signal) {
  let res = await call(up, toBody(sess, up, isStream), signal);
  if (res.ok || !sess.stop || NO_STOP.has(upKey(up))) return { res, text: null };
  const text = await res.text().catch(() => '');
  if (res.status !== 400 || !STOP400.test(text)) return { res, text };
  NO_STOP.add(upKey(up));
  log.info(`上游 ${up.model} 不认 stop,本进程内不再发该参数`);
  res = await call(up, toBody(sess, up, isStream), signal);
  return res.ok ? { res, text: null } : { res, text: await res.text().catch(() => '') };
}

function failText(k, res, text) {
  const detail = (text || '').slice(0, MAX_ERR);
  k.fail(`上游 ${res.status}${detail ? ': ' + detail : ''}`);
}

async function failFrom(res, k) {
  let detail = '';
  try { detail = (await res.text()).slice(0, MAX_ERR); } catch { /* 上游没回正文 */ }
  k.fail(`上游 ${res.status}${detail ? ': ' + detail : ''}`);
}

// reasoning_content 原来整个丢掉,后果是客户端一直转圈且下轮少一段上下文;块必须开了再写、写完关上,否则后面的事件会并进来。
function thinker(k) {
  let open = false;
  return {
    push: t => { if (!t) return; if (!open) { open = true; k.thinkingStart(); } k.thinking(t); },
    // 推理到这儿为止(正文或工具调用要起来了);没开过块就什么也不做。
    close: () => { if (!open) return; open = false; k.blockStop(); },
  };
}

async function stream(sess, up, k, meter) {
  const ac = new AbortController();
  const { res, text } = await request(up, sess, true, ac.signal);
  if (!res.ok) return text != null ? failText(k, res, text) : failFrom(res, k);
  if (!res.body) return k.fail('上游未返回流');

  const dec = new TextDecoder();
  const think = thinker(k);
  const sh = shapeOf(toBody(sess, up, true), up);
  log.info(`→ ${up.model} · ${sh.msgs} 条 · ${sh.chars} 字符 · 图 ${sh.imgs} 张`
    + (sh.imgs ? ` · 位置 ${shapeProbe(toBody(sess, up, true))}` : '')
    + (sh.omit ? ` · 降级 ${sh.omit} 张(vision=false)` : ''));
  const calls = new Map();     // index → {id, name, open}
  let buf = '', closed = false, reason = null, sawTool = false;

  const flush = line => {
    const s = line.trim();
    if (!s || s.startsWith(':') || !s.startsWith('data:')) return;
    const data = s.slice(5).trim();
    if (data === '[DONE]') { closed = true; return; }
    let j;
    try { j = JSON.parse(data); } catch { return; }   // 半包/心跳,跳过不报错
    if (j.error) { k.fail(j.error.message || JSON.stringify(j.error).slice(0, MAX_ERR)); return; }
    if (j.usage) { k.usage(j.usage.prompt_tokens, j.usage.completion_tokens); record(meter, j.usage); }
    const ch = (j.choices || [])[0];
    if (!ch) return;
    const d = ch.delta || {};
    // 推理与正文可能同 chunk,先收推理再收正文,否则 block_stop 会跑到思维块前面。
    think.push(d.reasoning_content);
    if (d.content) { think.close(); k.text(d.content); }
    // 工具调用一起来推理就结束:先关块,再让 tool_start 顶掉它。
    if (d.tool_calls) think.close();
    for (const tc of d.tool_calls || []) {
      const idx = tc.index == null ? 0 : tc.index;
      let c = calls.get(idx);
      if (!c) { c = { id: tc.id || `call_${idx}`, name: '', open: false }; calls.set(idx, c); }
      if (tc.id) c.id = tc.id;
      if (!c.open && tc.function && tc.function.name) {
        c.open = true; c.name = tc.function.name; sawTool = true;
        k.toolStart(c.id, c.name);
      }
      if (tc.function && tc.function.arguments) k.toolArgs(c.id, tc.function.arguments);
    }
    if (ch.finish_reason) reason = ch.finish_reason;
  };

  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { flush(buf.slice(0, i)); buf = buf.slice(i + 1); }
    // 收尾后不再读并 abort 上游;只 break 会让这条 SSE 挂到 TIMEOUT_MS 才被回收。
    if (k.closed) { ac.abort(); break; }
  }
  flush(buf);

  if (k.closed) return;
  for (const c of calls.values()) if (c.open) k.toolStop(c.id);
  // 既没 [DONE] 也没 finish_reason = 中途断了;宁可报错也不交半截答案。
  if (!closed && !reason) return k.fail('上游流意外中断');
  // 推理模型偶尔只出推理、没正文也没工具就收尾。
  think.close();
  k.finish(reasonOf(reason, sawTool));
}

async function once(sess, up, k, meter) {
  const { res, text } = await request(up, sess, false);
  if (!res.ok) return text != null ? failText(k, res, text) : failFrom(res, k);
  let j;
  try { j = await res.json(); } catch { return k.fail('上游返回非 JSON'); }
  if (j.error) return k.fail(j.error.message || '上游报错');
  const ch = (j.choices || [])[0];
  if (!ch) return k.fail('上游没有返回候选');
  const msg = ch.message || {};
  // 非流式同样不能丢推理:一次给全,thinkingStart→thinking→blockStop 紧挨着发完。
  if (msg.reasoning_content) { k.thinkingStart(); k.thinking(msg.reasoning_content); k.blockStop(); }
  if (msg.content) k.text(msg.content);
  let sawTool = false;
  for (const tc of msg.tool_calls || []) {
    const fn = tc.function || {};
    sawTool = true;
    k.toolStart(tc.id || 'call_0', fn.name);
    if (fn.arguments) k.toolArgs(tc.id || 'call_0', fn.arguments);
    k.toolStop(tc.id || 'call_0');
  }
  if (j.usage) k.usage(j.usage.prompt_tokens, j.usage.completion_tokens);
  k.finish(reasonOf(ch.finish_reason, sawTool));
}

// meter 可选且只在上游真报用量时调用;出口商不估数不填 0,否则账本靠两个信号互相校验会失效。
async function run(sess, up, k, meter) {
  if (!up || !up.key) return k.fail('未配置上游密钥');
  if (!up.baseUrl) return k.fail('未配置上游地址');
  log.info(`→ ${up.model} · ${seam.digest(sess)}`);
  try {
    await (sess.stream ? stream(sess, up, k, meter) : once(sess, up, k, meter));
  } catch (e) {
    k.fail(e.name === 'AbortError' ? '上游超时' : `上游不可达: ${e.message}`);
  }
}


// 只数不比,凭证用一次就丢;无密钥/地址时静默返回 null,诊断不该把正常请求变成失败。
async function probeImage(baseUrl, key, model, imgPath) {
  const b64 = require('fs').readFileSync(imgPath).toString('base64');
  const body = {
    model,
    max_tokens: 64,
    stream: false,
    messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
      { type: 'text', text: '这张图是什么颜色 只回答颜色' },
    ] }],
  };
  const r = await fetch(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
  return { status: r.status, answer: msg.content || null, usage: j.usage || null, error: j.error || null };
}

module.exports = { apiType: 'openai', run, toBody, toMessages, usageOf, probeImage };
