/* ============ KAS 的替身 ============
   Kiro 的原生进程(kiro-cli-chat)要 spawn 一个 Node 进程去跑 KAS
   ——`@kiro/agent/dist/server/acp-server.js`。它认 `KIRO_KAS_SERVER_PATH` 这个环境变量,
   我们把这份 wrapper 填进去,于是真正被 spawn 的是它。

   顺序不能反:先装改写,再 import 真的 acp-server。
   改写是 monkey-patch http/https/fetch;真 acp-server 一旦先被求值,它可能在模块顶层
   就把连接池建好、或把 request 存进了局部变量,那之后再 patch 就来不及了。
   而那种失败的形态是"改写明明装上了,某些请求却还是直连"——最难查的一类。

   (源材料生成的 wrapper 里还带一段自己找 KAS 资产的代码。这里不用:路径由启动器
   找好、经 KIRO_API_REAL_KAS_SERVER 递进来。找资产是启动器的事,替身只管转发。)
*/
'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

require(path.join(__dirname, 'preload.cjs'));

const real = String(process.env.KIRO_API_REAL_KAS_SERVER || '').trim();

(async () => {
  if (!real) {
    process.stderr.write('[agent-api] 没拿到 KIRO_API_REAL_KAS_SERVER,拒绝启动\n');
    process.exitCode = 2;
    return;
  }
  /* 我们是替 acp-server.js 站在这儿的,argv[1] 也得是它 —— KAS 里有些代码
     拿 argv[1] 定位自己的资源目录。不设的话它会在 wrapper 的目录里找,找不到。 */
  process.argv[1] = real;
  await import(pathToFileURL(real).href);
})().catch(e => {
  try { process.stderr.write('[agent-api] KAS 替身失败: ' + ((e && e.stack) || e) + '\n'); } catch { /* 已经没救了 */ }
  process.exitCode = 1;
});
