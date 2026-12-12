// SSE 传输层:只做 frame 写与 parse 读,不认厂家字段;支持 event: 行、data: 多行续接和 CRLF。

/* 写一帧。event 为空就只发 data(OpenAI 的写法) */
const frame = (event, data) =>
  (event ? `event: ${event}\n` : '') + `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

/* 一帧的终止符:调用方要手写"就这一行"时用(比如 data: [DONE]) */
const LINE = '\n\n';

async function* parse(body) {
  const dec = new TextDecoder();
  const out = [];
  let buf = '', ev = null, data = [];

  /* 吃一行。空行 = 一帧结束;`:` 开头是注释/心跳,照规范丢掉 */
  const line = l => {
    if (!l) {
      if (data.length) { out.push({ event: ev, data: data.join('\n') }); }
      ev = null; data = [];
      return;
    }
    if (l.startsWith(':')) return;
    const c = l.indexOf(':');
    const k = c < 0 ? l : l.slice(0, c);
    // 冒号后只去掉一个空格(规范如此),不能用 trim:data 里可能有意义的空白。
    const v = c < 0 ? '' : l.slice(c + 1).replace(/^ /, '');
    if (k === 'event') ev = v;
    else if (k === 'data') data.push(v);
  };

  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      line(buf.slice(0, i).replace(/\r$/, ''));
      buf = buf.slice(i + 1);
    }
    while (out.length) yield out.shift();
  }

  /* 上游没给收尾空行就断了:把攒着的最后一帧交出去,别吞掉 */
  buf += dec.decode();
  if (buf) line(buf.replace(/\r$/, ''));
  line('');
  while (out.length) yield out.shift();
}

module.exports = { frame, parse, LINE };
