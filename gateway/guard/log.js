// 日志:stdout 与 recent() 两条出口都先脱敏,运行期登记的密钥值做字面替换。
const CAP = 400;
const RING = [];
const SECRETS = [];   // 运行期登记的真实密钥值(用于字面兜底替换)

// 每条的第一个捕获组是要保留的前缀(含分隔符),只把后面的值换成 «key»。
// 倒数第二条要排除 Bearer/Basic 这类方案名,否则 "Authorization: Bearer xxx" 里的 Bearer 会被吃掉。
const PATTERNS = [
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(sk-)[A-Za-z0-9_-]{8,}/g,
  /\b(kgw_)[A-Za-z0-9_-]{8,}/g,
  /(\b(?:api[-_]?key|x-api-key|authorization|token|secret|password)"?\s*[:=]\s*"?)(?!Bearer\b|Basic\b|Token\b)[^\s",}]{6,}/gi,

  // AWS SigV4:上一条只吃掉方案名,访问密钥 ID 与 Signature 会整段残留,这条专门补吃,必须排在其后。
  // 保留 Credential=/Signature= 前缀以便看出签名哪一段;SignedHeaders 只是头名清单,不抹。
  /((?:Credential|Signature)=)[^\s,]+/g,
];

function registerSecret(v) {
  if (typeof v === 'string' && v.length >= 8 && !SECRETS.includes(v)) SECRETS.push(v);
}

function redact(s) {
  let out = String(s ?? '');
  for (const v of SECRETS) out = out.split(v).join('«key»');
  for (const re of PATTERNS) out = out.replace(re, (m, p1) => (p1 || '') + '«key»');
  return out;
}

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function push(level, msg) {
  const line = redact(`[${stamp()}] ${level} ${msg}`);
  RING.push(line);
  if (RING.length > CAP) RING.splice(0, RING.length - CAP);
  (level === 'ERR' ? process.stderr : process.stdout).write(line + '\n');
  return line;
}

const info = m => push('   ', m);
const warn = m => push('WRN', m);
const err = m => push('ERR', m);

function recent(n = 200) {
  return RING.slice(-Math.min(n, CAP));
}

module.exports = { info, warn, err, redact, registerSecret, recent };
