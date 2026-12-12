// Kiro 工具 schema 规整:多一层 json 包装、本地 $ref、{"not":{}} 恒假分支,三处都会让严格上游 400;不规整就是工具静默失效。

// 展开深度上限防自引用成环把进程转死;12 层远够真实工具描述。
const MAX_DEPTH = 12;

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);

// 只在确实只有 json 一个键时才剥;否则会把 extra 一起吞掉,那种错不报也不显。
function unwrap(raw) {
  if (!isObj(raw)) return {};
  const keys = Object.keys(raw);
  if (keys.length === 1 && keys[0] === 'json' && isObj(raw.json)) return raw.json;
  return raw;
}

/* JSON Pointer:`#/properties/tasks/items` → ['properties','tasks','items'] */
function pointer(ref, root) {
  if (typeof ref !== 'string' || ref[0] !== '#') return undefined;
  let cur = root;
  for (const raw of ref.slice(1).split('/')) {
    if (raw === '') continue;
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(cur) && !Array.isArray(cur)) return undefined;
    cur = cur[key];
    if (cur === undefined) return undefined;
  }
  return cur;
}

// 解不开的本地 $ref 换 {} 放行:原样留着等于把刚治好的 400 又送给上游。
function deref(node, root, depth) {
  if (depth > MAX_DEPTH) return {};
  if (Array.isArray(node)) return node.map(x => deref(x, root, depth + 1));
  if (!isObj(node)) return node;

  const ref = node.$ref;
  if (typeof ref === 'string') {
    if (ref[0] !== '#') return {};                 // 外部引用:上游拿不到,给个放行的空 schema
    const target = pointer(ref, root);
    if (target === undefined) return {};
    // $ref 的兄弟键本应被忽略但上游实现不一,展开后带上更接近作者本意。
    const { $ref, ...rest } = node;
    return Object.assign(deref(target, root, depth + 1), deref(rest, root, depth + 1));
  }

  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = deref(v, root, depth + 1);
  return out;
}

// {"not":{}} 恒假,只在 anyOf/oneOf/allOf 数组里删;别的位置另有含义,删了会改语义。
const never = x => isObj(x) && isObj(x.not) && Object.keys(x.not).length === 0;

function prune(node) {
  if (Array.isArray(node)) return node.map(prune);
  if (!isObj(node)) return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if ((k === 'anyOf' || k === 'oneOf' || k === 'allOf') && Array.isArray(v)) {
      const kept = v.filter(x => !never(x)).map(prune);
      // 全删光时留一个空 schema;anyOf:[] 是合法的"永不匹配",会把工具整个废掉。
      out[k] = kept.length ? kept : [{}];
      continue;
    }
    out[k] = prune(v);
  }
  return out;
}

// 顺序不能换:pointer 要在剥完包装的树上解析,#/properties/... 才从 schema 根数起。
function normalize(raw) {
  const root = unwrap(raw);
  return prune(deref(root, root, 0));
}

// 实测形状:{toolSpecification:{name,description,inputSchema:{json:…}}}。
function tools(list) {
  const out = [];
  for (const t of list || []) {
    const s = (t && t.toolSpecification) || t || {};
    if (!s.name) continue;
    out.push({ name: s.name, description: s.description || '', schema: normalize(s.inputSchema) });
  }
  return out;
}

module.exports = { normalize, tools, MAX_DEPTH };
