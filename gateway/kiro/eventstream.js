// AWS EventStream 帧编码:给 header+payload 就编码;回错一个字节 Kiro 不说帧坏了,只会一直转圈。
// 解帧器故意放在 tools/kiro-probe.js 独立实现:编解码分开才能互相验证,共用一份只会一起错。
// 布局(大端):总长|header 长|prelude CRC|header 段|payload|整条 CRC;header type 只用 7(string),多项式 0xEDB88320。

const CONTENT_TYPE = 'application/vnd.amazon.eventstream';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

// header type 恒为 7(string);需要别的类型时再加,不预留。
function header(name, value) {
  const n = Buffer.from(name, 'utf8');
  const v = Buffer.from(String(value), 'utf8');
  const b = Buffer.alloc(1 + n.length + 1 + 2 + v.length);
  let o = 0;
  b.writeUInt8(n.length, o); o += 1;
  n.copy(b, o); o += n.length;
  b.writeUInt8(7, o); o += 1;
  b.writeUInt16BE(v.length, o); o += 2;
  v.copy(b, o);
  return b;
}

// headers 是对象;:xxx 开头的键是 AWS 元数据约定,顺序按插入序。
function encode(headers, payload) {
  const hs = Object.entries(headers).map(([k, v]) => header(k, v));
  const hlen = hs.reduce((a, b) => a + b.length, 0);
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload == null ? '' : String(payload), 'utf8');
  const total = 12 + hlen + body.length + 4;

  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(hlen, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);

  const msg = Buffer.concat([prelude, ...hs, body]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(msg), 0);
  return Buffer.concat([msg, tail]);
}

const JSON_CT = 'application/json';

// payload 不包:body 就是 payload 本身,按事件名包一层是 KAS 自己干的。
// 曾在这里加包装,导致每帧多一层、ZQi 取 .content 恒 undefined,所有帧静默判空,totalEvents 照样 +1,Kiro 只报 returned no response 后重试放弃。
// 异常帧同理必须裸发:KAS 走 m.message,包了就成了空错。
function frame(messageType, type, payload) {
  const headers = { ':message-type': messageType, ':content-type': JSON_CT };
  headers[messageType === 'event' ? ':event-type' : ':exception-type'] = type;
  return encode(headers, JSON.stringify(payload == null ? {} : payload));
}

// 正常事件;type 是 Kiro 认的名字(assistantResponseEvent 之类)。
const event = (type, payload) => frame('event', type, payload);

// 流已开始时的报错正道;还没开流应直接回 HTTP 错误(见 faces/kiro.js 的 fail)。
const exception = (type, payload) => frame('exception', type, payload);

module.exports = { CONTENT_TYPE, crc32, encode, event, exception };
