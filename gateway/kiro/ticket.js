// 桥票:网关签发,启动器经控制面取票后交 preload 塞进改写请求的头,网关只在 kiro 路径认它;票只在内存,不进 argv/日志,进程一退即失效。
// 签发权归网关:票的寿命必须跟网关进程一致,若启动器能造票,重启后旧票仍被认,等于永不过期通行证。
// 不把 ctlToken 交给 Kiro:控制面能改 baseUrl 到任意地址,一并交出等于密钥外泄通道;票只在数据面认,ctl() 永远不认。
// 威胁模型只挡浏览器跨站与其他用户进程,同用户进程能读 ps -E 和 0600 文件;增益是票换不到控制面、KRS 完全不鉴权时至少能认出来源。
// 票带名(cli/crew)且伪造不了,归属挂在会过期的凭据上;不为分归属另开无凭据的口。
const crypto = require('crypto');

// 上限只防泄漏;超了丢最旧,旧票下次敲门吃 401,重启即可,比无限攒着强。
const MAX = 8;

// 取票方白名单,不认识的直接拒;静默折成默认值会让一次拼错变成永久的错归属,且账本上看起来与真的一样。
const FOR = ['cli', 'crew'];

// 票 → 是谁取的。
const live = new Map();

// 形参不能叫 for(保留字);读的时候仍是 ticket.for,返回形状照旧。
function issue(who) {
  const t = 'kt_' + crypto.randomBytes(24).toString('base64url');
  live.set(t, FOR.includes(who) ? who : 'cli');
  while (live.size > MAX) live.delete(live.keys().next().value);
  return t;
}

// 定时比较防时差侧信道;认不出返回 null 而非默认名,否则伪造票会变成一条有归属的进线。
function lookup(given) {
  const g = Buffer.from(String(given || ''));
  if (!g.length) return null;
  let hit = null;
  for (const [t, who] of live) {
    const T = Buffer.from(t);
    if (T.length === g.length && crypto.timingSafeEqual(T, g)) hit = who;
  }
  return hit === null ? null : { for: hit };
}

module.exports = { issue, lookup, FOR };
