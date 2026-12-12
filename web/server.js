const fs = require('fs');
const http = require('http');
const path = require('path');
require('./build');
const manager = require('./manager');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.AGENTAPI_WEB_PORT) || 20800;
const BINDS = ['127.0.0.1', '::1'];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function loopbackOnly(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const name = host.replace(/:\d+$/, '');
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(name)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === host; } catch { return false; }
}

function body(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 2 * 1024 * 1024) reject(new Error('body 太大')); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('body 不是 JSON')); } });
    req.on('error', reject);
  });
}

async function api(req, res, url) {
  if (!loopbackOnly(req)) return json(res, 403, { ok: false, error: '只接受回环地址' });
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/services') {
    return json(res, 200, { ok: true, services: [await manager.status()] });
  }
  const m = /^\/api\/services\/agent-api(?:\/(start|stop|restart|log|token))?$/.exec(p);
  if (!m) return json(res, 404, { ok: false, error: '未知接口' });
  const action = m[1] || '';
  if (!action && req.method === 'GET') return json(res, 200, { ok: true, service: await manager.status() });
  if (action === 'start' && req.method === 'POST') return json(res, 200, await manager.start());
  if (action === 'stop' && req.method === 'POST') return json(res, 200, await manager.stop());
  if (action === 'restart' && req.method === 'POST') return json(res, 200, await manager.restart());
  if (action === 'log' && req.method === 'GET') {
    return json(res, 200, { ok: true, lines: manager.logs(url.searchParams.get('tail')), st: await manager.status() });
  }
  if (action === 'token' && req.method === 'GET') {
    const token = manager.token();
    return token ? json(res, 200, { ok: true, token }) : json(res, 200, { ok: false, error: '网关还没生成口令，稍后再试' });
  }
  return json(res, 405, { ok: false, error: '不支持的方法' });
}

function staticFile(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/agentapi.html';
  const file = path.resolve(PUBLIC, '.' + rel);
  if (!file.startsWith(PUBLIC + path.sep) && file !== PUBLIC) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(file, (e, buf) => {
    if (e) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
}

function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch(e => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  staticFile(req, res, url);
}

const servers = BINDS.map(addr => {
  const s = http.createServer(handle);
  s.on('error', e => console.error(`[AgentAPI] ${addr}:${PORT} 监听失败: ${e.message}`));
  return s;
});
let said = false;
servers.forEach((s, i) => s.listen(PORT, BINDS[i], () => {
  if (said) return;
  said = true;
  console.log(`AgentAPI console → http://localhost:${PORT}`);
}));

manager.start().then(r => {
  if (!r.ok) console.error('[AgentAPI] 网关没起来: ' + (r.error || '未知'));
}).catch(e => console.error('[AgentAPI] 网关启动异常: ' + e.message));

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try { await manager.stop(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', e => console.error('[未处理的拒绝]', e && e.stack || e));
process.on('uncaughtException', e => console.error('[未捕获异常]', e && e.stack || e));
