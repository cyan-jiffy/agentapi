// IDE 面兜底:CLI 的请求由 preload 只挑清单里的,IDE 是整台引擎每个请求都到门口,所以必须能答表外请求。
// 表外答空结构体 {} 是实测形状(nexus 在 KRS 上 amzTarget 不匹配就回 200 {}),不是偷懒。
// 空答会把"认出来"与"没认出来"抹平,所以加嗅探,生效时留痕必须带 sniffed:true。
// 嗅探判据是 conversationState;兜底排在精确规则(路径 + x-amz-target)之后,它生效只说明那张表该补一条。
'use strict';

const routes = require('./routes');
const egress = require('./egress');
const log = require('../guard/log');
const { readBody } = require('../body');

// nexus 收到 x-amz-target 时用的就是 application/x-amz-json-1.0,不是 application/json。
const AMZ_JSON = 'application/x-amz-json-1.0';

// 不按"看着像 JSON"判:否则遥测/配置也会掉进推理管道,症状是拿非对话去问模型,报错还发生在很远的地方。
const CHAT_MARK = 'conversationState';

function sniff(buf) {
  if (!buf || !buf.length) return false;
  return buf.toString('utf8').includes(CHAT_MARK);
}

const typeOf = headers => (routes.target(headers) ? AMZ_JSON : 'application/json');

// 空应答不记 body/header;host 留空串:两个区在 krsEndpoints 里指向同一口,填猜的区会让留痕在没观测到的事实上撒谎。
// host 必须用空串而非 undefined,否则去重键会拼出两个键,同一请求留两行。
function empty(res, headers) {
  if (res.headersSent) return;
  const s = '{}';
  res.writeHead(200, { 'content-type': typeOf(headers), 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

// 返回 {body,sniffed} 表示走缝,sniffed 一路带到 server.js 留痕;返回 null 表示已答完;fail 由 server.js 注入,避免 kiro/ 反向依赖 faces/。
async function serve(req, res, ctx, fail) {
  // 已答完显式返回 null,不靠 empty() 的 undefined,否则调用方写 got===null 判不出来。
  const done = () => { empty(res, req.headers); return null; };

  let buf;
  try {
    // 上限复用读体的 32MB,不另设小上限:否则大文件那一轮会变空回复,小轮正常。
    buf = await readBody(req);
  } catch (e) {
    egress.note(Object.assign({ act: 'bypass', face: 'ide', err: e.message }, ctx));
    return fail(res, 400, `agent-api: 请求体读不出来 —— ${e.message}`, 'InvalidRequestException');
  }

  if (!sniff(buf)) {
    egress.note(Object.assign({ act: 'bypass', face: 'ide' }, ctx));
    return done();
  }

  let body;
  try {
    body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
  } catch (e) {
    // 有 conversationState 但不是 JSON,说明嗅错了,按表外处理:不能拿看不懂的东西去问模型。
    log.warn(`IDE 面嗅到了 ${CHAT_MARK} 但体不是 JSON,按表外处理`);
    egress.note(Object.assign({ act: 'bypass', face: 'ide', sniffed: true, err: 'not-json' }, ctx));
    return done();
  }

  // 按"谁结束请求谁记账"分:兜底自己答完的三档在这里记,交回缝的只传 sniffed 由 server.js 唯一落盘。
  // 不能拿 egress 去重当"别记两次":去重放开会同请求两行且第二行不带 sniffed,收紧则聊天整体隐身。
  // 这样一条请求恰好一行且由结构保证;精确命中没有 sniffed,兜底救回来的有。
  return { body, sniffed: true };
}

module.exports = { sniff, empty, typeOf, serve, CHAT_MARK, AMZ_JSON };
