// 读请求体:32MB 上限跟函数绑定,两个调用方共用,避免各自上限漂移成"某个面收不了大请求"。
const MAX_BODY = 32 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > MAX_BODY) { reject(new Error('请求体超过 32MB')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('请求体不是 JSON'); }
}

module.exports = { MAX_BODY, readBody, readJson };
