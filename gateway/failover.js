// 失败自动切换:同一上游先换下一把没标失效的钥匙,再换下一套上游;单请求最多跳 HOP_MAX 跳,同一目标 COOL_MS 内不重复试。
// 纯决策,不碰网络也不碰钥匙串:server.js 拿 verdict 决定试不试,试完把结果喂 record。400 不切——那是请求本身的错,换目标也一样错。
const HOP_MAX = 2;
const COOL_MS = 60 * 1000;
const FAILOVER_STATUS = new Set([401, 403, 429]);

// 连接失败与超时没有状态码,靠出口商那句固定措辞认;别的措辞(上游流中断、返回非 JSON)不切,切了也治不好。
const FAILOVER_TEXT = [/上游超时/, /上游不可达/, /ECONNREFUSED/, /ENOTFOUND/, /ETIMEDOUT/, /ECONNRESET/, /fetch failed/];

const cooled = new Map();   // targetKey → 冷却到什么时候

function targetKey(upId, keyId) { return upId + '/' + keyId; }

function cooling(upId, keyId, now) {
  const until = cooled.get(targetKey(upId, keyId)) || 0;
  return until > now;
}

function remember(upId, keyId, now) {
  cooled.set(targetKey(upId, keyId), now + COOL_MS);
}

// 只给测试用:冷却是进程内状态,不重置的话用例之间会互相污染。
function reset() { cooled.clear(); }

function failoverable(status, message) {
  if (FAILOVER_STATUS.has(status)) return true;
  const m = String(message || '');
  return FAILOVER_TEXT.some(re => re.test(m));
}

// 当前上游里,从正在用的那把往后找下一把没标失效、且没在冷却的。
function nextKey(up, curKeyId, now) {
  const keys = up.keys || [];
  const start = Math.max(0, keys.findIndex(k => k.id === curKeyId));
  for (let i = 1; i <= keys.length; i++) {
    const k = keys[(start + i) % keys.length];
    if (!k || k.invalid || k.id === curKeyId) continue;
    if (cooling(up.id, k.id, now)) continue;
    return { upstreamId: up.id, keyId: k.id, kind: 'key' };
  }
  return null;
}

// 从当前上游的下一个开始转一圈;整套上游的钥匙都失效或在冷却,就跳过它。
function nextUpstream(cfg, curId, now) {
  const list = cfg.upstreams || [];
  const start = Math.max(0, list.findIndex(u => u.id === curId));
  for (let i = 1; i <= list.length; i++) {
    const u = list[(start + i) % list.length];
    if (!u || u.id === curId) continue;
    const k = (u.keys || []).find(x => !x.invalid && !cooling(u.id, x.id, now));
    if (k) return { upstreamId: u.id, keyId: k.id, kind: 'switch' };
  }
  return null;
}

// hops 是这一请求已经跳过的次数;返回 null 表示不再跳,调用方照原错误回复。
function pick({ cfg, upstreamId, keyId, status, message, hops }, now = Date.now()) {
  if (!cfg || cfg.failover === false) return null;
  if (hops >= HOP_MAX) return null;
  if (!failoverable(status, message)) return null;
  const up = (cfg.upstreams || []).find(u => u.id === upstreamId);
  if (!up) return null;
  remember(upstreamId, keyId, now);
  return nextKey(up, keyId, now) || nextUpstream(cfg, upstreamId, now);
}

module.exports = { HOP_MAX, COOL_MS, FAILOVER_STATUS, failoverable, pick, remember, cooling, reset };
