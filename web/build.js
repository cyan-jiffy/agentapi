const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TPL = path.join(__dirname, 'templates');
const OUT = path.join(__dirname, 'public');
const SHARED_RE = /__SHARED:([a-z0-9-]+)__/g;

function read(name) { return fs.readFileSync(path.join(TPL, name), 'utf8'); }
function shared(name) { return read(`_${name}.html`).replace(/\n+$/, ''); }
function jsonForScript(v) { const LS = String.fromCharCode(0x2028), PS = String.fromCharCode(0x2029); return JSON.stringify(v).replace(/</g, '\\u003c').split(LS).join('\\u2028').split(PS).join('\\u2029'); }

function render(tplName, data) {
  let tpl = read(tplName);
  tpl = tpl.replace(SHARED_RE, (_, name) => shared(name));
  if (tpl.includes('__SHARED:')) throw new Error(`${tplName}: 还有没认出来的 __SHARED__`);
  const base = read('_base.html');
  return tpl.replace('__BASE__', base).replace('__DATA__', jsonForScript(data));
}

function stamp(names) {
  const h = crypto.createHash('sha1');
  for (const n of names.slice().sort()) h.update(fs.readFileSync(path.join(TPL, n)));
  return h.digest('hex').slice(0, 8);
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const config = require(path.join(ROOT, 'gateway', 'config'));
  const thinking = require(path.join(ROOT, 'gateway', 'thinking'));
  const presets = config.PRESETS;
  const levels = { values: thinking.VALUES, labels: thinking.LABELS, default: thinking.DEFAULT };
  const names = fs.readdirSync(TPL).filter(n => n.endsWith('.html'));
  const build = stamp(names);

  const pages = [
    ['agentapi.html', { lib: 'agentapi', view: 'gw', build, platform: process.platform, presets, levels }],
    ['agentapi-usage.html', { lib: 'agentapi', view: 'usage', build, platform: process.platform }],
  ];
  for (const [name, data] of pages) {
    const html = render(name, data);
    if (/__BASE__|__DATA__|__SHARED:/.test(html)) throw new Error(`${name}: 还有未展开的占位符`);
    fs.writeFileSync(path.join(OUT, name), html);
    console.log(`生成 web/public/${name}  (build ${build})`);
  }
}

main();
