#!/usr/bin/env node
/**
 * 生成 `plugin-src/client/rail-pinyin-table.js`（汉字 → 拼音首字母的紧凑表）。
 *
 * 数据源：mozillazg/pinyin-data 的 `pinyin.txt`（MIT）
 *   https://github.com/mozillazg/pinyin-data
 * 每个码点取**第一条读音**的首字母（去声调）。`长` 的第一条是 zhǎng ⇒ z，
 * `弹` 的第一条是 dàn ⇒ d；多音字只归一个组，属已知限制。
 *
 * 用法：node tools/gen-rail-pinyin-table.mjs <pinyin.txt 路径>
 * 数据源升级后重跑本脚本，把生成物一并提交（测试里有代表性读音断言）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'plugin-src/client/rail-pinyin-table.js');
const SOURCE = process.argv[2];
if (!SOURCE) {
  console.error('用法：node tools/gen-rail-pinyin-table.mjs <pinyin.txt 路径>');
  process.exit(2);
}

// 与 rail-pinyin-table.js / provider-toggle.js 的 railInitial 共用同一套字母表。
// 没有 i / u / v：拼音音节不会以它们开头。
const LETTERS = 'abcdefghjklmnopqrstwxyz';
const UNKNOWN = 31; // 5 bit 能表示 0..31；字母只用 0..22
const RANGES = [[0x3400, 0x4dbf], [0x4e00, 0x9fff]];

const readings = new Map();
for (const line of readFileSync(SOURCE, 'utf8').split(/\r?\n/)) {
  const m = /^U\+([0-9A-Fa-f]+):\s*([^#]+)/.exec(line);
  if (!m) continue;
  const cp = parseInt(m[1], 16);
  const first = m[2].trim().split(',')[0].trim();
  // 去声调（组合附加符）后取首字母。ü 开头的音节标准写法是 yu/yu(n)/yue，不会以 ü 打头。
  const base = first.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const letter = base[0];
  if (LETTERS.includes(letter)) readings.set(cp, letter);
}

const values = [];
let known = 0;
for (const [lo, hi] of RANGES) {
  for (let cp = lo; cp <= hi; cp++) {
    const letter = readings.get(cp);
    values.push(letter ? LETTERS.indexOf(letter) : UNKNOWN);
    if (letter) known += 1;
  }
}

// 每码点 5 bit，按码点升序、大端位流打包；总位数 27584 × 5 = 137920 恰好整字节。
const bytes = Buffer.alloc(Math.ceil((values.length * 5) / 8));
let bit = 0;
for (const value of values) {
  for (let k = 4; k >= 0; k--) {
    if ((value >> k) & 1) bytes[bit >> 3] |= 0x80 >> (bit & 7);
    bit += 1;
  }
}
const base64 = bytes.toString('base64');
const chunks = [];
for (let i = 0; i < base64.length; i += 120) chunks.push(base64.slice(i, i + 120));

const lines = [
  '/**',
  ' * 汉字 → 拼音首字母的紧凑表（**自动生成，勿手改**）。',
  ' *',
  ' * 生成器：`tools/gen-rail-pinyin-table.mjs`（用法见文件头）。',
  ' * 数据源：mozillazg/pinyin-data v0.16.2 的 `pinyin.txt`（MIT）',
  ' *   https://github.com/mozillazg/pinyin-data',
  ' * 每个字取**第一条读音**的首字母；多音字只归一个组（长→z、弹→d……）。',
  ' * 覆盖 CJK 扩展 A（U+3400–U+4DBF）与 CJK 基本区（U+4E00–U+9FFF）；',
  ' * 表内没有读音的码点编码为 31（未知），由调用方回退（不再用排序器猜边界）。',
  ' *',
  ' * 编码：两个区间的码点按升序拼成一列，每码点 5 bit（大端位流），再 base64。',
  ' * 解码只在首次查询时做一次（交给 Intl.Collator 之外的一张静态表，避免',
  ' * ICU 同音字的次级排序把首字母边界判错）。',
  ' */',
  '',
  `export const RAIL_PINYIN_LETTERS = '${LETTERS}';`,
  `export const RAIL_PINYIN_UNKNOWN = ${UNKNOWN};`,
  `export const RAIL_PINYIN_RANGES = Object.freeze(${JSON.stringify(RANGES)});`,
  '',
  '// 每码点 5 bit 打包后的 base64（每行 120 字符，仅为便于 diff）。',
  'export const RAIL_PINYIN_PACKED_BASE64 = [',
  ...chunks.map((chunk) => `  '${chunk}',`),
  "].join('');",
  '',
  'const RAIL_PINYIN_TOTAL = RAIL_PINYIN_RANGES.reduce((sum, [lo, hi]) => sum + (hi - lo + 1), 0);',
  'const RAIL_PINYIN_EXT_A_SIZE = RAIL_PINYIN_RANGES[0][1] - RAIL_PINYIN_RANGES[0][0] + 1;',
  '',
  '/** @type {Uint8Array | null} */',
  'let decodedRailPinyinTable = null;',
  '',
  'function railPinyinTable() {',
  '  if (decodedRailPinyinTable !== null) return decodedRailPinyinTable;',
  '  const binary = atob(RAIL_PINYIN_PACKED_BASE64);',
  '  const table = new Uint8Array(RAIL_PINYIN_TOTAL);',
  '  let bit = 0;',
  '  for (let index = 0; index < table.length; index += 1) {',
  '    let value = 0;',
  '    for (let k = 0; k < 5; k += 1) {',
  "      value = (value << 1) | ((binary.charCodeAt(bit >> 3) >> (7 - (bit & 7))) & 1);",
  '      bit += 1;',
  '    }',
  '    // 0 = 未知（回退到首字本身）；其余存的是字母的 charCode。',
  '    table[index] = value === RAIL_PINYIN_UNKNOWN ? 0 : RAIL_PINYIN_LETTERS.charCodeAt(value);',
  '  }',
  '  decodedRailPinyinTable = table;',
  '  return table;',
  '}',
  '',
  '/**',
  ' * 汉字（或它的码点）的拼音首字母；不知道就返回空串（调用方自行回退）。',
  ' * @param {string | number} char',
  ' * @returns {string}',
  ' */',
  'export function railPinyinInitialOf(char) {',
  "  const cp = typeof char === 'number' ? char : String(char ?? '').codePointAt(0);",
  '  if (!Number.isInteger(cp)) return \'\';',
  '  let index = -1;',
  '  if (cp >= RAIL_PINYIN_RANGES[0][0] && cp <= RAIL_PINYIN_RANGES[0][1]) index = cp - RAIL_PINYIN_RANGES[0][0];',
  '  else if (cp >= RAIL_PINYIN_RANGES[1][0] && cp <= RAIL_PINYIN_RANGES[1][1]) index = RAIL_PINYIN_EXT_A_SIZE + (cp - RAIL_PINYIN_RANGES[1][0]);',
  '  if (index < 0) return \'\';',
  '  const code = railPinyinTable()[index];',
  '  return code ? String.fromCharCode(code) : \'\';',
  '}',
];

writeFileSync(OUT, `${lines.join('\n')}\n`);
console.log(`wrote ${OUT}: ${values.length} code points, ${known} with readings, ${bytes.length} bytes -> ${base64.length} base64 chars`);
