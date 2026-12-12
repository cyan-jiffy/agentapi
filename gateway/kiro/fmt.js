// 终端报告对齐:两个 --status 共用列宽与宽字符计算;中文占两列而 padEnd 数的是字符数,直接用它必然错位。
'use strict';

/* 标签列宽。两处共用,所以它只写一遍。 */
const WIDTH = 14;

const wide = c => c >= 0x1100 && (
  c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
  (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) ||
  (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ||
  (c >= 0x20000 && c <= 0x3fffd)
);

const cols = s => [...String(s)].reduce((n, c) => n + (wide(c.codePointAt(0)) ? 2 : 1), 0);

/* 至少留两格空 —— 标签比列宽还长时(比如一个长路径)不该和值粘在一起。 */
const line = (k, v) => console.log(`  ${k}${' '.repeat(Math.max(2, WIDTH - cols(k)))}${v}`);

module.exports = { WIDTH, wide, cols, line };
