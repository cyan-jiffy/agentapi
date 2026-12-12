// 切换历史:append-only 的 history.jsonl(0600),一行一个事件;回滚靠行里内联的前一状态快照,不另开目录。
// 只留最近 SNAP_MAX 份快照:更早的行仍在(审计要全),但 snap 被摘掉,回滚窗口就是这 20 份。
const fs = require('fs');
const path = require('path');

const config = require('./config');

const FILE = path.join(config.DIR, 'history.jsonl');
const SNAP_MAX = 20;
const TAIL_MAX = 200;

function ensure() {
  config.ensureDir();
  try { fs.writeFileSync(FILE, '', { mode: 0o600, flag: 'a' }); } catch { /* 下面 append 会再失败一次 */ }
  try { fs.chmodSync(FILE, 0o600); } catch { /* 不是我们建的,改不动就不改 */ }
}

function readAll() {
  let text = '';
  try { text = fs.readFileSync(FILE, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { out.push({ raw: line.slice(0, 200) }); }
  }
  return out;
}

// 快照只留配置本身:运行期标记(_migrated)与函数不该进历史文件。
function snapshot(cfg) {
  return JSON.parse(JSON.stringify(config.normalize(cfg), (k, v) => (k.startsWith('_') ? undefined : v)));
}

function append(ev) {
  ensure();
  const rows = readAll().filter(r => r && r.raw === undefined);
  const kept = rows.filter(r => r.snap).length;
  const row = {
    ts: new Date().toISOString(),
    action: ev.action,
    from: ev.from || null,
    to: ev.to || null,
    by: ev.by || 'user',
  };
  // 超过窗口的新行不再带快照:回滚只承诺最近 20 次,更早的只留"发生过"这件事。
  if (ev.snap && kept < SNAP_MAX) row.snap = snapshot(ev.snap);
  fs.appendFileSync(FILE, JSON.stringify(row) + '\n');
  return row;
}

function tail(n) {
  const rows = readAll().filter(r => r && r.raw === undefined);
  return rows.slice(-Math.min(n || 50, TAIL_MAX)).reverse()
    .map(({ snap, ...rest }) => Object.assign(rest, { canRollback: !!snap }));
}

// 回滚 = 把那一行记的前一状态写回,并记一条新事件;不改历史行本身,append-only 才回得去。
function rollback(ts) {
  const rows = readAll();
  const hit = rows.find(r => r && r.ts === ts && r.snap);
  if (!hit) return { ok: false, error: '这一行没有可回滚的快照(超出最近 20 次,或时间对不上)' };
  const cur = config.read();
  config.replace(hit.snap);
  append({ action: 'rollback', from: cur.activeUpstreamId, to: hit.snap.activeUpstreamId, by: 'user', snap: cur });
  return { ok: true, config: config.read() };
}

module.exports = { FILE, SNAP_MAX, append, tail, rollback, readAll };
