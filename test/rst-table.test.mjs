/**
 * 規則匯入的表格與代號清理 —— 不連網路，用仿原始檔寫法的小例子。
 */

// ⚠️ 一定要是第一個 import：ygo-rules 一載入就開資料庫。
import 'data:text/javascript,process.env.YGO_RULES_DB = ":memory:";';

import test from 'node:test';
import assert from 'node:assert/strict';
import { flatten_rst, grid_cells, render_grid } from '../ygo-rst-table.mjs';
import { parse_rst } from '../ygo-rules.mjs';

// 第三欄的 |s| 跨過兩個組
const GRID = [
	'+------+------+------+',
	'| |h1| | |h2| | |h3| |',
	'+======+======+======+',
	'|      | |a|  |      |',
	'| |n1| +------+      |',
	'|      | |b|  | |s|  |',
	'+------+------+      |',
	'| |n2| | |c|  |      |',
	'+------+------+------+',
];

const SOURCE = [
	'伤害步骤',
	'========',
	'',
	'.. tabularcolumns:: |\\Y{0.1}|\\Y{0.2}|',
	'.. table:: 示例简表',
	'   :class: longtable',
	'',
	...GRID.map(l => `   ${l}`),
	'',
	'.. |h1| replace:: 名称',
	'.. |h2| replace:: 文本',
	'.. |h3| replace:: 其他',
	'.. |n1| replace:: 开始时',
	'.. |n2| replace:: 结束时',
	'.. |a| replace:: 甲效果',
	'.. |b| replace:: - 乙效果',
	'.. |c| replace:: 「`丙之卡`_」的效果',
	'.. |s| replace:: 各步都能发动',
	'',
	'| 表格以外的行照旧，没定义过的 |x| 原样留着。',
	'这一节要超过四十个字才会被收进语料，所以这里多写一些内容凑够长度。',
].join('\n');

test('格線表：跨列的格子算一格', () => {
	const cells = grid_cells(GRID);
	assert.equal(cells.length, 9);
	const s = cells.find(c => c.text === '|s|');
	assert.deepEqual([s.top, s.bottom], [2, 8]);
});

test('格線表：按第一欄分組、帶欄名，跨組的值每組都列', () => {
	assert.deepEqual(render_grid(GRID), [
		'【|h1|：|n1|】', '|h2|：|a|', '|h2|：|b|', '|h3|：|s|', '',
		'【|h1|：|n2|】', '|h2|：|c|', '|h3|：|s|', '',
	]);
});

test('整份前處理：代號換回文字，框線、定義和排版指令不留下', () => {
	const out = flatten_rst(SOURCE);
	assert.match(out, /示例简表\n\n【名称：开始时】\n文本：甲效果\n文本：- 乙效果\n其他：各步都能发动/);
	assert.match(out, /【名称：结束时】\n文本：「`丙之卡`_」的效果\n其他：各步都能发动/);
	assert.doesNotMatch(out, /\+---|replace::|tabularcolumns|longtable|\|(h\d|n\d|[abcs])\|/);
	assert.match(out, /\| 表格以外的行照旧，没定义过的 \|x\| 原样留着。/);
});

test('認不出格子的表格原樣保留', () => {
	const broken = '+------+\n| 沒有下邊線\n\n後面的內容';
	assert.equal(flatten_rst(broken), broken);
});

test('行內連結只拿掉網址，裁定日期和前後文字留著', () => {
	const faq = 'https://www.db.yugioh-card.com/yugiohdb/faq_search.action?ope=5&fid=1&request_locale=ja';
	const [section] = parse_rst([
		'某一节',
		'======',
		'',
		`| 「\`同路人\`_」\\ \`17/1/26 <${faq}>\`__ 的裁定内容写在这里。`,
		`| 另见 \`说明页 <${faq}>\`_ ，这一行补一些字让这一节超过四十个字的收录门槛。`,
	].join('\n'), 'c03/x.rst');
	assert.doesNotMatch(section.body, /http|request_locale|>_|<|__/);
	assert.match(section.body, /同路人」17\/1\/26 的裁定内容写在这里。\n另见 说明页 ，/);
});

test('反斜線跳脫：連同後面的空格拿掉，行尾的不會併行', () => {
	const [section] = parse_rst([
		'某一节',
		'======',
		'',
		'| 以下\\ **加粗**\\ 的部分和 \\「引号」 都照原文，这一行结尾有反斜线。\\',
		'| 第二行仍然是独立的一行，补一些字让这一节超过四十个字的收录门槛。',
	].join('\n'), 'c03/x.rst');
	assert.equal(section.body, '以下加粗的部分和 「引号」 都照原文，这一行结尾有反斜线。\n第二行仍然是独立的一行，补一些字让这一节超过四十个字的收录门槛。');
});

test('匯入解析出來的章節是清理過的', () => {
	const [section] = parse_rst(SOURCE, 'c03/x.rst');
	assert.match(section.body, /文本：「丙之卡」的效果/);
	assert.doesNotMatch(section.body, /\+---|replace::/);
	assert.equal(section.chars, section.body.length);
});
