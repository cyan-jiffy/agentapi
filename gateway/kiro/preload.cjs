/* ============ Kiro 进程内的改写点 ============
   这个文件**跑在 Kiro 的 Node 进程里**,不在网关里。它只做一件事:把 Kiro 要发往
   `*.kiro.dev` 的、清单上那几条请求,改写到回环上的网关(清单与处置都在 routes.js)。

   源材料是生成一份 .cjs 出来(把端口拼进字符串)。我们不生成 —— 生成物有两个麻烦:
   转义容易错,而且它不在 `node --check` 的覆盖里。这里改成**静态文件 + 环境变量**,
   同一个文件既是被 require 的,也是能被检查的。

   **按 host + path 改写,不是按 host 整体改写。** 这是和源材料最大的分歧:
   它一看见 runtime.*.kiro.dev 就整段夺过来,于是必须再自己实现一遍反向代理,
   把遥测/特性配置/活动上报原样送回 AWS。我们只摘走清单里那几条,
   其余请求**根本不经过网关** —— 少写一个反向代理,也少一条真凭据经过我们进程的路径。

   严格模式:主机名命中 Kiro 但这条不在清单里,记一行日志**再放行**。
   那一行是"Kiro 换了协议、我们开始漏请求"的唯一信号 —— 漏掉的请求会照常发给 AWS
   并成功,从用户视角看不出任何区别。观察面比拦截面宽一档(遥测/身份那两个家族
   我们拦不到、但必须看得见),理由在下面 OBSERVED 那段。

   改写时要多带一个头:原主机名(routes.ORIGIN_HEADER)。清单上的 `forward` 那几档
   要在网关那边**再发回给 AWS**,而 host 头在这儿被删了(留给 Node 按新地址自己算),
   不捎过去网关就不知道要发回哪儿。
*/
'use strict';

if (!globalThis.__agentApiKiroBridge) {
  globalThis.__agentApiKiroBridge = true;

  const http = require('node:http');
  const https = require('node:https');
  const fs = require('node:fs');
  const routes = require('./routes');

  const PORT = Number(process.env.AGENT_API_KIRO_PORT) || 0;
  /* 票从环境变量来,**不落进任何文件**:它是这份改写唯一能证明"我是被启动器派来的"的东西。 */
  const TICKET = process.env.AGENT_API_KIRO_TICKET || '';
  const UNMATCHED = process.env.AGENT_API_KIRO_UNMATCHED || '';
  const HEADER = routes.TICKET_HEADER;
  const ORIGIN = routes.ORIGIN_HEADER;   // 原主机名,见文件头那条

  /* 留痕。同一条路径只记一次 —— Kiro 会高频轮询某些端点,不设闸就是刷屏。

     打开 `AGENT_API_KIRO_TRACE=1` 会把认得的也记上,逐条标 HIT / PASS / MISS / OTHER。
     默认那份"只记漏拦的"有它治不了的病:你只看得到漏了什么,
     看不到我们**认成了什么** —— 而最常见的那种漂移(真实路径和我们以为的不一样)
     恰恰要靠两边的对照才看得出来。去重照旧:这里要的是"有哪些路径",不是计数。

     顺带记 `x-amz-target`:AWS 的 JSON 协议把操作名放在这个头里,**路径可能只是个 `/`**
     (本机实测就撞上了:推理请求发的是 `POST runtime.<区>.kiro.dev /`)。
     它不是凭据,是"KiroRuntimeService.GenerateAssistantResponse"这样的服务名.操作名。 */
  const TRACE = process.env.AGENT_API_KIRO_TRACE === '1';
  const seen = new Set();

  /* 这份留痕是 0600,**由写它的人自己保证**。`appendFileSync` 不带 mode,
     文件就按 umask 落在 0644(实测撞上了:开 TRACE 那次它把 Kiro 进程连过的
     **每一个主机名**都记了下来,而同目录的 `egress.log` 是 0600)。

     两件事都得做,只做前一件治不了今天这个文件:`flag: 'a'` 对**已存在**的文件
     不生效,mode 会被静默忽略 —— 于是"建的时候给 0600"对一份已经躺在盘上的
     0644 毫无办法。`chmodSync` 才是把不变量**断言成真**的那一步。 */
  if (UNMATCHED) {
    try {
      fs.writeFileSync(UNMATCHED, '', { mode: 0o600, flag: 'a' });
      fs.chmodSync(UNMATCHED, 0o600);
    } catch { /* 只读盘/无权限 → note() 里的 append 会再失败一次,同样吞掉 */ }
  }

  /* 取操作名走 routes.target() —— 三种头形状(Headers 实例 / 普通对象 / 没有)
     都由它一个人认。这里原来自己写了一份取法(`X-Amz-Target` 的大写变体就是这么来的),
     和网关那份是两处独立的实现:改了一边忘了另一边,症状是**一边认得、一边认不出**,
     而认不出的那一边表现为"请求隐身"。别名清单只该有一个出处。 */
  const targetOf = h => routes.target(h);

  /* `a` 是 routes.act() 给的处置(null = 不认识)。
     默认只记 **kiro 域名 + 不认识** 这一种 —— 那是真漏拦。
     故意放行的(`a === 'pass'`)不记:它和漏拦在日志里长得一模一样,混在一起会让人
     去修一个根本不存在的洞,而真正漂移的那条就藏在中间。 */
  function note(method, host, path, a, target, other) {
    if (!UNMATCHED) return;
    if (!TRACE && (other || a !== null)) return;
    /* 去重键**必须带上 x-amz-target**。AWS JSON 下所有操作都是 `POST <host> /`,
       光按 method+host+path 去重,会把同一个端点上的第二个操作**当成重复吃掉** ——
       实测就撞上了:InvokeMCP 记了一条,紧跟其后的 GenerateAssistantResponse
       被吞掉,于是留痕里"看不到推理请求",看起来像"它压根不走这条路",
       而真相只是"日志少记了一行"。查这种错会一路查到 TCP 层。 */
    const key = `${method} ${host} ${path}${target ? ' ' + target : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    const tag = !TRACE ? '' : other ? 'OTHER' : a === null ? 'MISS ' : a === 'pass' ? 'PASS ' : 'HIT  ';
    const t = target ? `  [${target}]` : '';
    try {
      fs.appendFileSync(UNMATCHED, `${new Date().toISOString()} ${tag}${tag ? ' ' : ''}${method} ${host} ${path}${t}\n`);
    } catch { /* 记不上就算了:这是诊断,不该影响 Kiro 的正常请求 */ }
  }

  const hostOf = o => String(o || '').replace(/^\[|\]$/g, '').split(':')[0].toLowerCase();
  const pathOf = p => String(p || '/').split('?')[0];

  /* **观察面**。比拦截面宽是故意的,而且必须宽 —— 否则有一条最要命的假象:

     上一版只观察 routes.HOST 那两个域名(`runtime|management`),而遥测发在
     `prod.us-east-1.telemetry.desktop.kiro.dev`、身份链路发在
     `prod.us-east-1.auth.desktop.kiro.dev`(域名是从 KAS bundle 的
     `pun="https://prod.us-east-1.telemetry.desktop.kiro.dev"` 那条读出来的)。
     它们**不在**拦截面里,于是在主机名那一关就被滤掉、留痕里一条都没有。
     而"留痕里没有遥测"只有两种读法:①它没发 ②我们没在看 —— 从留痕本身
     **分不出是哪一种**,当时读成了①(还据此决定"遥测没有证据,先不写规则")。

     所以:拦截面只管"我们碰哪几条",观察面管"我们看得见什么",两者不是一回事。
     凡是 Kiro 的域名一律记一笔(拦不到的记 MISS),这样"它到底发到哪儿"
     是留痕自己长出来的,不用先知道它叫什么。

     锚定不许松:`kiro.dev.evil.com` 这种后缀不能算 Kiro(域名锚 `$`)。
     `evil.com.kiro.dev` 那种**算** —— 它是 kiro.dev 的子域,解析权在 Kiro 手里。 */
  const OBSERVED = /^(?:[a-z0-9-]+\.)*kiro\.(?:dev|aws\.dev)$/i;

  /* 只有这几件事要认:主机名、动词、路径(以及 AWS JSON 下的 x-amz-target)。

     四种标记的含义(TRACE 档才写标记,默认档只记"该记的那几种"):
       HIT   认得、且真的拦下了
       PASS  认得、但故意放行(见 routes.js 的处置表)
       MISS  **是 Kiro 的域名,却不在清单里** —— 这是漏拦,默认档唯一记的东西
       OTHER 连 Kiro 的域名都不是,只是路过(trace 档才记)

     默认档的条件是"`a === null` 且是 Kiro 域名":MISS 与 PASS 因此被分开 ——
     上一版两者混在一起,于是一条**故意放行**的请求和一条**协议漂移漏掉的**请求
     长得一模一样,人就会去修一个不存在的洞,而真正漂移的那条混在中间。

     另一种漏拦的形态是"压根不走这个域名"(比如遥测)。它在默认档里**一条都不会有**,
     因为它在主机名那一关就被滤掉了 —— 这正是上面 OBSERVED 那段要解决的问题。 */
  function wanted(host, method, path, headers) {
    const kiro = OBSERVED.test(host);
    const target = targetOf(headers);
    /* 处置只在拦截面里问:域名不在拦截面时,它压根没有"处置"这回事,是 MISS。 */
    const a = routes.HOST.test(host) ? routes.act(method, pathOf(path), target) : null;
    note(method, host, pathOf(path), a, target, !kiro);
    return a !== null && a !== 'pass';
  }

  /* http/https/fetch 三种入口的参数形状都不一样,先归一成 {opts, cb}。
     `https.request(url, opts, cb)` 与 `https.request(opts, cb)` 都要认。 */
  function split(args) {
    const a = Array.prototype.slice.call(args);
    const cb = typeof a[a.length - 1] === 'function' ? a.pop() : undefined;
    let opts;
    if (typeof a[0] === 'string' || a[0] instanceof URL) {
      const u = new URL(String(a[0]));
      opts = Object.assign({ hostname: u.hostname, port: u.port, path: u.pathname + u.search }, a[1] || {});
    } else {
      opts = Object.assign({}, a[0] || {});
      if (!opts.hostname && opts.host) opts.hostname = hostOf(opts.host);
    }
    return { opts, cb };
  }

  /* 改写:换成回环 + 明文 http + 带上票 + **捎上原主机名**。
     必须清掉的几个字段都有具体理由,不是顺手:
       host / headers.host  —— 留给 Node 按新地址自己算,否则 Host 头还是 kiro.dev
       agent               —— 原样留着会把 https 的 keep-alive 池错用在 http 上
       createConnection / servername —— 前者绕过地址解析,后者是 TLS 的 SNI,http 上用不着 */
  function rewrite(opts, path, host) {
    const headers = Object.assign({}, opts.headers || {});
    delete headers.host;
    delete headers.Host;
    headers[HEADER] = TICKET;
    headers[ORIGIN] = host;
    return Object.assign({}, opts, {
      protocol: 'http:',
      hostname: '127.0.0.1',
      host: '127.0.0.1',
      port: PORT,
      path,
      headers,
      agent: undefined,
      createConnection: undefined,
      servername: undefined,
    });
  }

  const origHttpRequest = http.request.bind(http);
  const origHttpsRequest = https.request.bind(https);

  http.request = function (...args) {
    try {
      const { opts, cb } = split(args);
      const method = String(opts.method || 'GET').toUpperCase();
      const path = opts.path || '/';
      const host = hostOf(opts.hostname || opts.host);
      if (wanted(host, method, path, opts.headers)) {
        const o = rewrite(opts, path, host);
        return cb ? origHttpRequest(o, cb) : origHttpRequest(o);
      }
    } catch { /* 认不出来就原样走,别让我们的判断影响 Kiro 的正常请求 */ }
    return origHttpRequest(...args);
  };
  http.get = function (...args) { const r = http.request(...args); r.end(); return r; };

  https.request = function (...args) {
    try {
      const { opts, cb } = split(args);
      const method = String(opts.method || 'GET').toUpperCase();
      const path = opts.path || '/';
      const host = hostOf(opts.hostname || opts.host);
      if (wanted(host, method, path, opts.headers)) {
        const o = rewrite(opts, path, host);
        return cb ? origHttpRequest(o, cb) : origHttpRequest(o);
      }
    } catch { /* 同上 */ }
    return origHttpsRequest(...args);
  };
  https.get = function (...args) { const r = https.request(...args); r.end(); return r; };

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = function (input, init) {
      try {
        const raw = typeof input === 'string' || input instanceof URL ? String(input) : (input && input.url);
        if (raw) {
          const u = new URL(raw);
          const init0 = init || {};
          const method = String(init0.method || (input && input.method) || 'GET').toUpperCase();
          const host = hostOf(u.hostname);
          if (wanted(host, method, u.pathname, init0.headers || (input && input.headers))) {
            const headers = new Headers(init0.headers || (input && input.headers) || undefined);
            headers.set(HEADER, TICKET);
            headers.set(ORIGIN, host);
            return origFetch('http://127.0.0.1:' + PORT + u.pathname + u.search, Object.assign({}, init0, { headers }));
          }
        }
      } catch { /* 同上 */ }
      return origFetch(input, init);
    };
  }
}
