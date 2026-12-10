/**
 * /ask 的單元測試 —— 不連模型、不連網路。
 *
 *   docker compose -f docker-compose.dev.yml run --rm --no-deps --user root bot node --test test/
 *
 * ⚠️ 這些測的是「擋人的那一層」：模型編造、引錯條、宣稱有依據卻沒引用。
 *    改 verify_cites／mention_gaps／check_relevance／answer_question 之後要先跑
 *    這個，再去花模型額度跑評測。
 *
 * 檔尾的整條流程測試用假模型（opts.gen_fn）和假的規則語料，但需要卡表（db/，
 * 載入時自己下載）。
 * ⚠️ 匯入卡表會重寫 db/query.cdb，而 node --test 是各檔案平行跑 —— 會載入卡表的
 *    測試都放這個檔案，另開一個會有兩個行程同時寫、把資料庫弄壞。
 *
 * 裁定快取、節流與規則語料開在記憶體（下面第一個 import），不碰本機資料。
 */

// ⚠️ 一定要是第一個 import：下面的模組一載入就開資料庫、讀設定了。
//    金鑰換成假的：指令測試走真正的呼叫路徑，開發機 .env 的設定不能漏進來。
import 'data:text/javascript,process.env.YGO_RULING_DB = ":memory:"; process.env.YGO_RULES_DB = ":memory:"; Object.assign(process.env, { GEMINI_API_KEY: "test-key", LLM_PROVIDER: "gemini", LLM_PROVIDER_SELECT: "", LLM_PROVIDER_ANSWER: "", ASK_PER_USER_PER_DAY: "3" });';

import test from 'node:test';
import assert from 'node:assert/strict';
import {
	split_sents, numbered, strip_marks, verify_cites, mention_gaps, check_relevance, REFUSAL_TEXT, pick_rulings,
} from '../ygo-answer.mjs';

// 兩條規則、一條裁定、一張卡。規則 21 與 22 都有「第 3 句」，
// 專門用來測編號會不會指到別條去。
const R21 = ['卡的发动的定义。', '魔法卡从手卡发动。', '灵摆卡放置到灵摆区域进行发动。', '第四句内容在此。'];
const R22 = ['另一条规则开头。', '它的第二句。', '它的第三句不相干。'];
const J900 = ['Q: 罠カードの発動について。', 'A: セットされた罠カードを表側にして発動する。'];
const C555 = ['①：这张卡发动。', '②：同纵列有魔法卡发动的场合可以发动。'];

const ctx = () => ({
	sent_map: {
		rule: new Map([[21, R21], [22, R22]]),
		ruling: new Map([[900, J900]]),
		card: new Map([[555, C555]]),
	},
	evidence: {
		rule: new Map([[21, R21.join('')], [22, R22.join('')]]),
		ruling: new Map([[900, J900.join('')]]),
		card: new Map([[555, C555.join('')]]),
	},
});
const verify = cites => verify_cites(cites, ctx());

/* ---------------------------------------------------------------- 切句與編號 */

test('split_sents：依句號與換行切，過短的殘片併回前一句', () => {
	assert.deepEqual(split_sents('甲乙丙丁戊己。庚辛壬癸子丑。'), ['甲乙丙丁戊己。', '庚辛壬癸子丑。']);
	assert.deepEqual(split_sents('第一行內容很長啊\n第二行內容也很長'), ['第一行內容很長啊', '第二行內容也很長']);
	assert.deepEqual(split_sents('這是第一個完整的句子。」'), ['這是第一個完整的句子。」']);
	assert.deepEqual(split_sents(''), []);
	assert.deepEqual(split_sents(null), []);
});

test('numbered：編號帶來源標籤，且每條依據各自從 1 起算', () => {
	const a = numbered('第一句比較長一點。第二句也比較長。', 'R21');
	assert.match(a.view, /^⟦R21-1⟧第一句/);
	assert.match(a.view, /\n⟦R21-2⟧第二句/);
	assert.equal(a.sents.length, 2);
});

test('strip_marks：編號包在括號裡或連成一串時，不留下空括號和逗號', () => {
	// 2026-11-30 實跑的回答是這個樣子，使用者看到的是「(, , )」
	assert.equal(strip_marks('效果會被無效 (⟦C1-2⟧, ⟦C1-3⟧, ⟦C1-4⟧)。伴隨一個效果的發動 (⟦R22-11⟧)。'), '效果會被無效。伴隨一個效果的發動。');
	assert.equal(strip_marks('可以（⟦R1-1⟧、⟦R1-2⟧）。'), '可以。');
	assert.equal(strip_marks('可以⟦R1-1⟧, ⟦R1-2⟧。'), '可以。');
	// 括號裡還有字的、本來就沒有編號的，原樣保留
	assert.equal(strip_marks('效果（代替破壞）⟦R1-1⟧（規則 ⟦R1-2⟧）'), '效果（代替破壞）（規則 ）');
	assert.equal(strip_marks('函式 () 沒有編號就不動'), '函式 () 沒有編號就不動');
});

test('strip_marks：去掉各種 ⟦…⟧ 編號', () => {
	assert.equal(strip_marks('依據規則⟦R21-3⟧與⟦J900-2⟧，可以。'), '依據規則與，可以。');
	assert.equal(strip_marks('沒有編號'), '沒有編號');
	assert.equal(strip_marks(undefined), '');
});

/* ---------------------------------------------------------------- verify_cites */

test('帶來源的編號：取回那一句原文，並記入對應的 id', () => {
	const r = verify([{ type: 'rule', id: 21, sents: ['R21-3'] }]);
	assert.deepEqual(r.rule_ids, [21]);
	assert.deepEqual(r.quotes, [{ type: 'rule', id: 21, quote: R21[2] }]);
	assert.deepEqual(r.bad_quotes, []);
});

test('編號可寫成 ⟦R21-3⟧、小寫、含空白', () => {
	for (const t of ['⟦R21-3⟧', 'r21-3', ' R21-3 '])
		assert.deepEqual(verify([{ type: 'rule', id: 21, sents: [t] }]).quotes[0].quote, R21[2], t);
});

test('多句：依句號排序後以換行相接', () => {
	const r = verify([{ type: 'rule', id: 21, sents: ['R21-3', 'R21-1'] }]);
	assert.equal(r.quotes[0].quote, `${R21[0]}\n${R21[2]}`);
});

test('裸數字沿用 cite 自己指的那一條', () => {
	const r = verify([{ type: 'rule', id: 22, sents: [3] }]);
	assert.deepEqual(r.quotes, [{ type: 'rule', id: 22, quote: R22[2] }]);
});

test('⚠️ 編號指到別條依據：引文取自它真正所在的那條，歸屬跟著走', () => {
	// 模型寫 rule 21，卻填了 R22-3 —— 句子是真的，但屬於規則 22
	const r = verify([{ type: 'rule', id: 21, sents: ['R22-3'] }]);
	assert.deepEqual(r.quotes, [{ type: 'rule', id: 22, quote: R22[2] }]);
	assert.deepEqual(r.rule_ids, [22]);
});

test('同一個 cite 橫跨規則與裁定：兩邊都記', () => {
	const r = verify([{ type: 'rule', id: 21, sents: ['R21-2', 'J900-2'] }]);
	assert.deepEqual(r.rule_ids, [21]);
	assert.deepEqual(r.ruling_fids, [900]);
	assert.equal(r.quotes.length, 2);
});

test('句號超出範圍、為 0、不是編號 → 作廢', () => {
	for (const bad of ['R21-9', 'R21-0', 'R99-1', 'X21-1', '第三句', 'R21-', '']) {
		const r = verify([{ type: 'rule', id: 21, sents: [bad] }]);
		assert.equal(r.bad_quotes.length, 1, `「${bad}」應該被擋`);
		assert.deepEqual(r.rule_ids, []);
	}
});

test('沒有 sents 的內容、或規則超過 5 句 → 作廢，但不算編造', () => {
	const empty = verify([{ type: 'rule', id: 21, sents: [] }]);
	assert.equal(empty.bad_quotes.length, 1);
	assert.deepEqual(empty.fabricated, []);
	const six = ['R21-1', 'R21-2', 'R21-3', 'R21-4', 'R22-1', 'R22-2'];
	const many = verify([{ type: 'rule', id: 21, sents: six }]);
	assert.match(many.bad_quotes[0], /超過 5 句/);
	assert.deepEqual([many.dropped.length, many.fabricated.length, many.quotes.length], [1, 0, 0]);
});

test('句數上限只管規則：卡片文字和裁定整條引完沒問題', () => {
	// 卡片 555 只有兩句，這裡另外用一張 8 句的卡
	const long_card = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 句卡片文字內容在這裡。`);
	const many = { sent_map: { ...ctx().sent_map, card: new Map([[777, long_card]]) }, evidence: ctx().evidence };
	const all_card = long_card.map((_, i) => `C777-${i + 1}`);
	const r = verify_cites([{ type: 'card', id: 777, sents: all_card }], many);
	assert.deepEqual([r.bad_quotes, r.card_ids, r.quotes[0].quote.split('\n').length], [[], [777], 8]);
	// 5 句規則加上整張卡：規則只有 5 句，過
	assert.deepEqual(verify_cites([{ type: 'rule', id: 21, sents: ['R21-1', 'R21-2', 'R21-3', 'R21-4', 'R22-1', ...all_card] }], many).bad_quotes.length, 0);
	// 6 句規則加上卡片：規則超過了，照樣作廢
	const six_rules = ['R21-1', 'R21-2', 'R21-3', 'R21-4', 'R22-1', 'R22-2', ...all_card];
	assert.match(verify_cites([{ type: 'rule', id: 21, sents: six_rules }], many).bad_quotes[0], /規則超過 5 句/);
	// 裁定也是整條引完沒問題，混著 5 句規則仍然過
	const long_ruling = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 句裁定內容在這裡。`);
	const with_ruling = { sent_map: { ...many.sent_map, ruling: new Map([[800, long_ruling]]) }, evidence: ctx().evidence };
	const all_ruling = long_ruling.map((_, i) => `J800-${i + 1}`);
	const q = verify_cites([{ type: 'ruling', id: 800, sents: [...all_ruling, 'R21-1', 'R21-2', 'R21-3', 'R21-4', 'R22-1'] }], with_ruling);
	assert.deepEqual([q.bad_quotes, q.ruling_fids, q.quotes[0].quote.split('\n').length], [[], [800], 8]);
});

test('指向沒送過的東西算編造；超過 5 句裡混了不存在的句號也算', () => {
	const bad = [
		{ type: 'rule', id: 999, sents: ['R21-1'] },
		{ type: 'rule', id: 21, sents: ['R21-9'] },
		{ type: 'rule', id: 21, sents: ['R21-1', 'R21-2', 'R21-3', 'R21-4', 'R22-1', 'R22-9'] },
		{ type: 'rule', id: 21, quote: '這句話原文裡根本沒有出現過' },
	];
	for (const c of bad)
		assert.equal(verify([c]).fabricated.length, 1, JSON.stringify(c));
	assert.deepEqual(verify([{ type: 'rule', id: 21, quote: '太短' }]).fabricated, []);
});

test('⚠️ 我們沒送過的 id 一律丟掉，不算引文錯誤也不進 ids', () => {
	const r = verify([{ type: 'rule', id: 999, sents: ['R21-1'] }, { type: 'ruling', id: 21, sents: ['J900-1'] }]);
	assert.equal(r.dropped.length, 2);
	assert.deepEqual([r.rule_ids, r.ruling_fids, r.quotes, r.bad_quotes], [[], [], [], []]);
});

test('裁定的編號欄位寫成 id 也認得（寬容欄位名、嚴格 id 集合）', () => {
	assert.deepEqual(verify([{ type: 'ruling', id: 900, sents: ['J900-2'] }]).ruling_fids, [900]);
	assert.deepEqual(verify([{ type: 'ruling', fid: 900, sents: ['J900-2'] }]).ruling_fids, [900]);
});

test('卡片效果引用', () => {
	const r = verify([{ type: 'card', id: 555, sents: ['C555-2'] }]);
	assert.deepEqual(r.card_ids, [555]);
	assert.equal(r.quotes[0].quote, C555[1]);
});

test('同一條重複引用只記一次 id', () => {
	const r = verify([{ type: 'rule', id: 21, sents: ['R21-1'] }, { type: 'rule', id: 21, sents: ['R21-2'] }]);
	assert.deepEqual(r.rule_ids, [21]);
	assert.equal(r.quotes.length, 2);
});

test('只要有一筆壞引用就會出現在 bad_quotes（主流程據此整個作廢）', () => {
	const r = verify([{ type: 'rule', id: 21, sents: ['R21-1'] }, { type: 'rule', id: 22, sents: ['R22-8'] }]);
	assert.equal(r.bad_quotes.length, 1);
	assert.deepEqual(r.rule_ids, [21]);
});

test('沒照格式、自己寫 quote：仍用原文比對', () => {
	assert.equal(verify([{ type: 'rule', id: 21, quote: '灵摆卡放置到灵摆区域进行发动' }]).bad_quotes.length, 0);
	assert.equal(verify([{ type: 'rule', id: 21, quote: '這句話原文裡根本沒有出現過' }]).bad_quotes.length, 1);
	assert.equal(verify([{ type: 'rule', id: 21, quote: '太短' }]).bad_quotes.length, 1);
	// 省略號：片段要依序出現
	assert.equal(verify([{ type: 'rule', id: 21, quote: '魔法卡从手卡发动…灵摆卡放置到灵摆区域' }]).bad_quotes.length, 0);
	assert.equal(verify([{ type: 'rule', id: 21, quote: '灵摆卡放置到灵摆区域…魔法卡从手卡发动' }]).bad_quotes.length, 1);
});

test('cites 內容不是物件也不會炸', () => {
	const r = verify([null, 'x', 42, {}]);
	assert.equal(r.dropped.length, 4);
});

/* ---------------------------------------------------------------- mention_gaps */

test('mention_gaps：提到規則／裁定卻沒有對應引用', () => {
	assert.deepEqual(mention_gaps('依據規則文件，可以。', [], []), ['規則']);
	assert.deepEqual(mention_gaps('依據 OCG Rule 與裁定。', [], []), ['規則', '裁定']);
	assert.deepEqual(mention_gaps('依據裁定 23176。', [21], []), ['裁定']);
});

test('mention_gaps：有對應引用、或根本沒提到 → 不報', () => {
	assert.deepEqual(mention_gaps('依據規則與裁定。', [21], [900]), []);
	assert.deepEqual(mention_gaps('這張卡的效果文字寫了條件。', [], []), []);
});

/* ---------------------------------------------------------------- check_relevance */

const Q = [{ type: 'rule', id: 21, quote: 'a' }, { type: 'ruling', id: 900, quote: 'b' }];
const fake = text => async () => (text instanceof Error ? { error: String(text) } : { text });
const judge = text => check_relevance('問題', '回答', Q, {}, fake(text));

test('審查：全部 direct=true → 通過', async () => {
	assert.deepEqual(await judge('{"results":[{"n":1,"direct":true},{"n":2,"direct":true}]}'), []);
});

test('審查：明確說 false 的才被標出來', async () => {
	assert.deepEqual(await judge('{"results":[{"n":1,"direct":true},{"n":2,"direct":false}]}'), ['ruling:900']);
});

test('審查：小模型漏回一筆不算判決', async () => {
	assert.deepEqual(await judge('{"results":[{"n":1,"direct":true}]}'), []);
	assert.deepEqual(await judge('{"results":[{"n":2,"direct":false}]}'), ['ruling:900']);
});

test('審查：fail-closed —— 呼叫失敗、不是 JSON、沒有 results 都算沒通過', async () => {
	assert.deepEqual(await judge(new Error('503')), ['審查失敗']);
	assert.deepEqual(await judge('不是 JSON'), ['審查失敗']);
	assert.deepEqual(await judge('{"foo":1}'), ['審查失敗']);
});

test('審查：送給審查員的回答已去掉 ⟦⟧ 編號', async () => {
	let seen = '';
	await check_relevance('問題', '依據⟦R21-3⟧可以。', Q, {}, async p => {
		seen = p;
		return { text: '{"results":[]}' };
	});
	assert.ok(!seen.includes('⟦R21-3⟧'));
	assert.ok(seen.includes('依據可以。'));
});

test('審查：提示詞依依據種類分開標準，且標出每段的種類與編號', async () => {
	let seen = '';
	const quotes = [
		{ type: 'rule', id: 31, quote: '規則通則' },
		{ type: 'ruling', id: 900, quote: '裁定內容' },
		{ type: 'card', id: 555, quote: '卡片效果' },
	];
	await check_relevance('問題', '回答', quotes, {}, async p => {
		seen = p;
		return { text: '{"results":[]}' };
	});
	// 三種依據各有自己的標準：規則是通則（例子換別張卡不算不相關）、卡片只確認效果文字、裁定最嚴格
	for (const w of ['通則', '即使它舉的例子用的是別張卡', '問題提到的那張卡', '針對特定卡、特定情境'])
		assert.ok(seen.includes(w), `提示詞應該包含「${w}」`);
	assert.ok(seen.includes('[rule 31]') && seen.includes('[ruling 900]') && seen.includes('[card 555]'));
	assert.ok(seen.includes('reason'), '要求審查員附上理由');
});

test('審查：被標出來的引文，審查員的理由會進日誌', async t => {
	const warn = t.mock.method(console, 'warn', () => {});
	const bad = await judge('{"results":[{"n":1,"direct":true,"reason":"通則"},{"n":2,"direct":false,"reason":"裁定講的是別張卡"}]}');
	assert.deepEqual(bad, ['ruling:900']);
	const logged = warn.mock.calls.map(c => c.arguments[0]).join('\n');
	assert.ok(logged.includes('ruling:900') && logged.includes('裁定講的是別張卡'));
	// 通過的不記理由
	assert.ok(!logged.includes('rule:21'));
});

test('審查：沒附理由也照常判讀，不會因為缺 reason 而炸', async t => {
	t.mock.method(console, 'warn', () => {});
	assert.deepEqual(await judge('{"results":[{"n":1,"direct":false}]}'), ['rule:21']);
});

/* ---- expand_stubs：空殼母章節帶上子章節 ---- */

import { expand_stubs } from '../ygo-rules.mjs';

const ROWS = [
	{ id: 17, path: '进行回合的优先权', chars: 201 },
	{ id: 18, path: '进行回合的优先权 › 特定阶段·步骤的优先权转移', chars: 608 },
	{ id: 19, path: '进行回合的优先权 › 其他', chars: 300 },
	{ id: 241, path: '同一时点发动多个诱发类效果', chars: 6849 },
	{ id: 242, path: '同一时点发动多个诱发类效果 › 子節', chars: 100 },
];

test('展開：選到空殼母章節就帶上它的子章節，原本的順序不變', () => {
	assert.deepEqual(expand_stubs([241, 17], ROWS), [241, 17, 18, 19]);
});

test('展開：大章節不展開（即使有子章節）', () => {
	assert.deepEqual(expand_stubs([241], ROWS), [241]);
});

test('展開：子章節已經在清單裡就不重複加', () => {
	assert.deepEqual(expand_stubs([17, 18], ROWS), [17, 18, 19]);
});

test('展開：總數不超過上限', () => {
	assert.deepEqual(expand_stubs([241, 17], ROWS, 400, 3), [241, 17, 18]);
});

test('展開：目錄裡找不到的編號原樣保留、不炸', () => {
	assert.deepEqual(expand_stubs([999], ROWS), [999]);
});

/* ---- 挑裁定 ---- */

const ruling = (fid, updated_at = '2026-01-01') => ({ fid, updated_at });
const fids = list => list.map(r => r.fid);

test('挑裁定：只有一張卡時就是它最前面的幾條', () => {
	assert.deepEqual(fids(pick_rulings([[ruling(9), ruling(8), ruling(7), ruling(6)]], 3)), [9, 8, 7]);
	assert.deepEqual(pick_rulings([], 3), []);
});

test('挑裁定：兩張卡共同的先收（即使比較舊），剩下的輪流分', () => {
	const common = ruling(1, '2020-01-01');
	const a = [ruling(19), ruling(18), ruling(17), common];
	assert.deepEqual(fids(pick_rulings([a, [ruling(29), common]], 4)), [1, 19, 29, 18]);
});

test('挑裁定：熱門卡之間剛好一起出現的，排在掛到專門卡的後面', () => {
	const noise = ruling(1, '2026-12-01');
	const [old_hit, new_hit] = [ruling(2, '2017-01-01'), ruling(3, '2025-01-01')];
	const rare = [new_hit, old_hit];
	const popular = [noise, new_hit, old_hit, ruling(11), ruling(12), ruling(13)];
	const other_popular = [noise, ruling(21), ruling(22), ruling(23)];
	assert.deepEqual(fids(pick_rulings([rare, popular, other_popular], 3)), [3, 2, 1]);
});

test('挑裁定：掛越多張卡分數越高，同分的新的先', () => {
	const [old_two, new_two, three] = [ruling(1, '2020-01-01'), ruling(2, '2025-01-01'), ruling(3, '2019-01-01')];
	assert.deepEqual(fids(pick_rulings([[new_two, old_two, three], [new_two, three], [old_two, three]], 6)), [3, 2, 1]);
});

test('挑裁定：一張卡的拿完了，名額給其他卡', () => {
	assert.deepEqual(fids(pick_rulings([[ruling(19)], [ruling(29), ruling(28), ruling(27)]], 3)), [19, 29, 28]);
});

/* ---- answer_question：整條流程，用假模型 ---- */

import { answer_question } from '../ygo-answer.mjs';
import { import_sections, toc_rows, get_section } from '../ygo-rules.mjs';
import { resolve_id, find_names } from '../ygo-alias.mjs';
import { LIST_TTL_MS } from '../ygo-ruling.mjs';
import { get_card } from '../ygo-query.mjs';
import { choice_table } from '../common_all.js';

// 假語料：一個內容完整的葉章節，一個只有引言的母章節帶一個子章節。
// 用假的才能在全新環境跑，結果也不會跟著來源改版而變。
const section = (path, sentences) => {
	const body = Array.from({ length: sentences }, (_, i) => `「${path}」的第 ${i + 1} 句測試內容。`).join('\n');
	return { file: 'test.rst', title: path.split(' › ').at(-1), path, level: path.split(' › ').length, body, chars: body.length };
};
import_sections([
	section('內容完整的章節', 40),
	section('只有引言的母章節', 2),
	section('只有引言的母章節 › 子章節', 40),
]);
// LEAF 不會被展開也一定切得出句子；STUB 夠短，選到它要自動帶上 CHILD
const [LEAF, STUB, CHILD] = toc_rows();
const CARD = { name: '拉的翼神龍-不死鳥', id: 10000090 };
const NO_CARD = '不存在的卡名甲';

const select = (sections = [LEAF.id], cards = []) => ({ sections, cards });
const reply = (extra = {}) => ({
	refused: false, answer: '可以。',
	cites: [{ type: 'rule', id: LEAF.id, sents: [`R${LEAF.id}-1`] }],
	...extra,
});

/** 用假模型跑一次。replies 依呼叫順序給；多呼叫一次就讓測試失敗。 */
async function ask(t, replies, { relevance = false, question = '測試問題', ...opts } = {}) {
	t.mock.method(console, 'warn', () => {});
	// 開發機的 .env 可能開著相關性檢查，測試自己決定開不開
	const saved = process.env.ASK_RELEVANCE_CHECK;
	t.after(() => {
		if (saved === undefined)
			delete process.env.ASK_RELEVANCE_CHECK;
		else
			process.env.ASK_RELEVANCE_CHECK = saved;
	});
	process.env.ASK_RELEVANCE_CHECK = relevance ? '1' : '';
	const calls = [];
	const gen_fn = async (prompt, gen) => {
		calls.push({ prompt, ...gen });
		assert.ok(calls.length <= replies.length, `模型被多呼叫了（第 ${calls.length} 次）`);
		const r = replies[calls.length - 1];
		return r.error ? r : { text: typeof r === 'string' ? r : JSON.stringify(r) };
	};
	const result = await answer_question(question, { allow_fetch: false, gen_fn, ...opts });
	return { r: result, calls };
}

test('流程：作答成功，引文由程式取原文，回答裡的句子編號被拿掉', async t => {
	const { r, calls } = await ask(t, [select(), reply({ answer: `可以⟦R${LEAF.id}-1⟧。` })]);
	assert.equal(r.refused, false);
	assert.equal(r.reason, undefined);
	assert.equal(r.answer, '可以。');
	assert.deepEqual(r.rule_ids, [LEAF.id]);
	assert.equal(r.quotes[0].quote, numbered(get_section(LEAF.id).body, 'R').sents[0]);
	assert.deepEqual(calls.map(c => c.stage), ['select', 'answer']);
	assert.ok(calls.every(c => c.temperature === 0 && c.prompt.includes('測試問題')));
});

test('流程：作答成功時也回傳解析不到的卡名', async t => {
	const { r } = await ask(t, [select([LEAF.id], [NO_CARD]), reply()]);
	assert.equal(r.refused, false);
	assert.deepEqual(r.unresolved, [NO_CARD]);
	assert.deepEqual(r.cards, []);
});

test('流程：解析得到的卡，卡文送進第二段而且可以引用', async t => {
	const cites = [{ type: 'card', id: CARD.id, sents: [`C${CARD.id}-1`] }];
	const { r, calls } = await ask(t, [select([], [CARD.name]), reply({ cites })]);
	assert.ok(calls[1].prompt.includes(`⟦C${CARD.id}-1⟧`));
	assert.deepEqual(r.card_ids, [CARD.id]);
	assert.deepEqual(r.unresolved, []);
});

// 沒有官方編號的卡（先行卡、剛發售還沒進編號表的卡）。是哪幾張會隨卡表變，現挑。
const NO_CID = [...choice_table.full].find(([name, id]) => {
	if (choice_table['zh-tw'].has(name))
		return false;
	const card = get_card(id);
	return card && !card.cid && card.text.description && resolve_id(name) === id;
});
const needs_no_cid = { skip: NO_CID ? false : '卡表裡沒有缺編號的卡' };

test('流程：沒有官方編號的卡，卡文照樣送進第二段，但不查裁定', needs_no_cid, async t => {
	const [name, id] = NO_CID;
	t.mock.method(globalThis, 'fetch', async () => assert.fail('沒有編號的卡不該發出請求'));
	const cites = [{ type: 'card', id, sents: [`C${id}-1`] }];
	const { r, calls } = await ask(t, [select([], [name]), reply({ cites })], { allow_fetch: true });
	assert.ok(calls[1].prompt.includes(`⟦C${id}-1⟧`));
	assert.deepEqual(r.card_ids, [id]);
	assert.equal(r.cards.length, 1);
	assert.deepEqual(r.ruling_fids, []);
	assert.deepEqual(r.unresolved, []);
});

test('流程：裁定快取過期時重抓，新裁定和改過的全文送進第二段', async t => {
	// 假的官方站：清單加明細。時鐘每個請求往前撥一點，免得節流真的去等。
	const site = { 201: '舊的回答內容在這裡。' };
	const real_now = Date.now;
	let skew = 0;
	t.mock.method(Date, 'now', () => real_now() + skew);
	t.mock.method(globalThis, 'fetch', async url => {
		const q = new URL(url).searchParams;
		skew += 2000;
		if (q.get('ope') === '5')
			return new Response(`<span>2026-01-01</span><div id="question_text">可以發動嗎？</div><div id="answer_text">${site[q.get('fid')]}</div>`);
		return new Response(`全${Object.keys(site).length}件` + Object.keys(site).map(fid =>
			`<div class="t_row"><span class="name">標題</span><span>更新日:</span> 2026-01-01 ope=5&fid=${fid}</div>`).join(''));
	});
	const run = () => ask(t, [select([LEAF.id], [CARD.name]), reply()], { allow_fetch: true });

	const first = await run();
	assert.ok(first.calls[1].prompt.includes('舊的回答內容在這裡'));

	site[201] = '改過的回答內容在這裡。';
	site[202] = '後來發布的新裁定內容。';
	skew += LIST_TTL_MS;
	const second = await run();
	assert.ok(second.calls[1].prompt.includes('改過的回答內容在這裡'));
	assert.ok(second.calls[1].prompt.includes('後來發布的新裁定內容'));
});

test('流程：第一張卡裁定很多時，共同裁定和第二張卡的裁定仍然送得進去', async t => {
	// rules-001 的形狀：大宇宙自己就有 7 條比較新的，跟増殖するG 共同的那條最舊
	const [macro, maxx] = [get_card(30241314), get_card(23434538)];
	const rows = (list, date) => list.map(fid => ({ fid, date }));
	const site = {
		[macro.cid]: [...rows([307, 306, 305, 304, 303, 302, 301], '2026-02-01'), ...rows([300], '2020-01-01')],
		[maxx.cid]: [...rows([401], '2025-01-01'), ...rows([300], '2020-01-01')],
	};
	const dates = new Map(Object.values(site).flat().map(r => [r.fid, r.date]));
	const real_now = Date.now;
	let skew = 0;
	t.mock.method(Date, 'now', () => real_now() + skew);
	t.mock.method(globalThis, 'fetch', async url => {
		const q = new URL(url).searchParams;
		skew += 61_000;
		if (q.get('ope') === '5')
			return new Response(`<span>${dates.get(Number(q.get('fid')))}</span><div id="question_text">問題</div><div id="answer_text">回答內容。</div>`);
		const list = site[q.get('cid')];
		return new Response(`全${list.length}件` + list.map(r =>
			`<div class="t_row"><span class="name">標題</span><span>更新日:</span> ${r.date} ope=5&fid=${r.fid}</div>`).join(''));
	});
	// 大宇宙用卡名和卡號寫兩次：同一張卡不能自己跟自己「共同」
	const cards = ['大宇宙', String(macro.id), '増殖するG'];
	const { r } = await ask(t, [select([LEAF.id], cards), reply({ refused: true, cites: [] })], { allow_fetch: true });
	assert.deepEqual(r.debug.rulings, ['300', '307', '401', '306', '305', '304']);
});

test('流程：對方回報的模型版本和思考用量跟著回傳，回答被作廢時也在', async () => {
	const replies = [
		{ text: JSON.stringify(select()), model_version: '版本甲', thought_tokens: 0 },
		{ text: JSON.stringify(reply({ cites: [] })), model_version: '版本乙', thought_tokens: 321 },
	];
	const r = await answer_question('測試問題', { allow_fetch: false, gen_fn: async () => replies.shift() });
	assert.equal(r.reason, 'no_cite');
	assert.deepEqual(r.model_versions, { select: '版本甲', answer: '版本乙' });
	assert.deepEqual(r.thought_tokens, { select: 0, answer: 321 });
});

test('流程：卡表裡沒有的卡號算解析不到', async t => {
	const { r } = await ask(t, [select([], ['999999999'])]);
	assert.equal(r.reason, 'no_evidence');
	assert.deepEqual(r.unresolved, ['999999999']);
	assert.deepEqual(r.cards, []);
});

test('流程：沒有任何依據就不呼叫第二段', async t => {
	const { r, calls } = await ask(t, [select([], [NO_CARD])]);
	assert.equal(r.reason, 'no_evidence');
	assert.deepEqual(r.unresolved, [NO_CARD]);
	assert.equal(calls.length, 1);
});

for (const [reason, extra] of [
	['model', () => ({ refused: true, answer: '查無依據。', cites: [] })],
	['bad_quote', () => ({ cites: [{ type: 'rule', id: LEAF.id, sents: [`R${LEAF.id}-9999`] }] })],
	['cite_format', () => ({ cites: [{ type: 'rule', id: LEAF.id, sents: [] }] })],
	['mention_gap', () => ({ answer: '依據規則，可以。', cites: [] })],
	['no_cite', () => ({ cites: [] })],
]) {
	test(`流程：拒答原因 ${reason}`, async t => {
		const { r } = await ask(t, [select([LEAF.id], [NO_CARD]), reply(extra())]);
		assert.equal(r.refused, true);
		assert.equal(r.reason, reason);
		assert.deepEqual(r.unresolved, [NO_CARD]);
	});
}

test('流程：回答被作廢時保留模型原本寫的內容，但不放進給使用者的回答', async t => {
	const written = '模型原本的結論：可以發動。';
	const { r } = await ask(t, [select(), reply({ answer: written, cites: [{ type: 'rule', id: LEAF.id, sents: [] }] })]);
	assert.equal(r.raw_answer, written);
	assert.ok(!r.answer.includes(written));
	assert.deepEqual([r.dropped.length, r.fabricated.length], [1, 0]);
});

test('流程：模型自己拒答時畫面上用固定句型，原本寫的留在 raw_answer', async t => {
	const written = '查無直接涵蓋這個情泉的依據（模型寫的，偶爾有亂字）。';
	const { r } = await ask(t, [select([LEAF.id], [CARD.name]), reply({ refused: true, answer: written, cites: [] })]);
	assert.deepEqual([r.refused, r.reason, r.answer, r.raw_answer], [true, 'model', REFUSAL_TEXT, written]);
});

test('流程：一張卡都沒找到時固定句型後多一句卡名查不到；有找到或補上的卡就不提', async t => {
	const not_found = await ask(t, [select([LEAF.id], [NO_CARD]), reply({ refused: true, cites: [] })]);
	assert.equal(not_found.r.answer, `${REFUSAL_TEXT}\n卡名「${NO_CARD}」在卡表裡查不到，請確認寫法。`);
	const found = await ask(t, [select([LEAF.id], [NO_CARD, CARD.name]), reply({ refused: true, cites: [] })]);
	assert.equal(found.r.answer, REFUSAL_TEXT);
	const recovered = await ask(t, [select([LEAF.id], [NO_CARD]), reply({ refused: true, cites: [] })], { question: '灰流麗可以發動嗎？' });
	assert.equal(recovered.r.answer, REFUSAL_TEXT);
});

/* ---- 問題原文裡的卡名 ---- */

const ASH = 14558127;	// 灰流麗

test('問題裡的卡名：完整寫出來的才認，兩個字的和術語不認', () => {
	assert.deepEqual(find_names('大宇宙在場上適用中，我可以從手牌發動増殖するG嗎？').map(id => get_card(id).id), [30241314, 23434538]);
	assert.deepEqual(find_names('發動被無效的融合素材，靈擺刻度怎麼看？'), []);
	assert.deepEqual(find_names('灰流麗、灰流麗，還是灰流麗'), [ASH]);
	assert.deepEqual(find_names(''), []);
});

test('流程：第一段沒給的卡從問題原文補上，排在第一段的卡後面', async t => {
	const question = `${CARD.name}發動時，灰流麗可以把它無效嗎？`;
	const { r, calls } = await ask(t, [select([LEAF.id], [CARD.name]), reply({ refused: true, cites: [] })], { question });
	assert.deepEqual(r.recovered, ['灰流麗']);
	assert.equal(r.cards.length, 2);
	const prompt = calls[1].prompt;
	assert.ok(prompt.indexOf(`[卡片 ${CARD.id}]`) > 0);
	assert.ok(prompt.indexOf(`[卡片 ${CARD.id}]`) < prompt.indexOf(`[卡片 ${ASH}]`));
});

test('流程：第一段把卡名改寫成簡中時，原本的寫法照樣補得回來', async t => {
	const { r } = await ask(t, [select([LEAF.id], ['灰流丽']), reply({ refused: true, cites: [] })], { question: '灰流麗可以發動嗎？' });
	assert.deepEqual([r.unresolved, r.recovered], [['灰流丽'], ['灰流麗']]);
});

test('流程：指定第一段結果時不補卡，依據固定', async t => {
	const { r } = await ask(t, [reply({ refused: true, cites: [] })], { force_sections: [LEAF.id], question: '灰流麗可以發動嗎？' });
	assert.deepEqual([r.recovered, r.cards], [[], []]);
});

test('流程：相關性檢查開啟且引文被判不相關 → 拒答', async t => {
	const verdict = { results: [{ n: 1, direct: false, reason: '講別的情況' }] };
	const { r, calls } = await ask(t, [select(), reply(), verdict], { relevance: true });
	assert.equal(r.reason, 'relevance');
	assert.equal(calls.length, 3);
	assert.ok(calls[2].prompt.includes('引文審查員'));
});

test('流程：相關性檢查通過就照常作答', async t => {
	const verdict = { results: [{ n: 1, direct: true, reason: '適用' }] };
	const { r } = await ask(t, [select(), reply(), verdict], { relevance: true });
	assert.equal(r.refused, false);
});

test('流程：第一段出錯就停，錯誤原樣回傳', async t => {
	const { r, calls } = await ask(t, [{ error: '429 每日上限' }]);
	assert.equal(r.error, '429 每日上限');
	assert.equal(calls.length, 1);
});

test('流程：第二段出錯或回的不是 JSON，都回報錯誤', async t => {
	const failed = await ask(t, [select(), { error: '503' }]);
	assert.equal(failed.r.error, '503');
	const garbled = await ask(t, [select(), '我覺得可以']);
	assert.match(garbled.r.error, /JSON/);
});

test('流程：force_sections 跳過第一段的模型呼叫', async t => {
	const { r, calls } = await ask(t, [reply()], { force_sections: [LEAF.id] });
	assert.equal(r.refused, false);
	assert.deepEqual(calls.map(c => c.stage), ['answer']);
});

test('流程：拒答時也回傳檢索到的章節編號（含帶上的子章節）', async t => {
	const { r } = await ask(t, [select([STUB.id]), reply({ refused: true, cites: [] })]);
	assert.equal(r.refused, true);
	assert.deepEqual(r.rule_ids, []);
	assert.deepEqual(r.related, { rule_ids: [STUB.id, CHILD.id], ruling_fids: [] });
});

test('流程：第一段挑到空殼母章節時，子章節也送進第二段', async t => {
	const { r, calls } = await ask(t, [select([STUB.id]), reply({ refused: true, cites: [] })]);
	assert.ok(r.debug.sections.some(s => s.startsWith(`${CHILD.id}:`)), r.debug.sections.join(' '));
	assert.ok(calls[1].prompt.includes(`⟦R${CHILD.id}-1⟧`));
});

/* ---------------------------------------------------------------- /ask 指令 */

// ⚠️ 指令走真正的模型呼叫路徑，一定要把 fetch 換掉 —— 開發機的 .env 有金鑰，
//    漏掉的話測試會吃掉真的配額。
async function run_command(t, user_id, respond, question = '這張卡可以發動嗎？') {
	const { execute } = await import('../commands/ask.js');
	// 開發機的 .env 可能開著相關性檢查，那會多一次模型呼叫
	const saved_relevance = process.env.ASK_RELEVANCE_CHECK;
	process.env.ASK_RELEVANCE_CHECK = '';
	t.after(() => {
		if (saved_relevance === undefined)
			delete process.env.ASK_RELEVANCE_CHECK;
		else
			process.env.ASK_RELEVANCE_CHECK = saved_relevance;
	});
	const real = globalThis.fetch;
	t.mock.method(globalThis, 'fetch', async (url, init) => {
		if (String(url).includes(':generateContent'))
			return respond();
		// 問題帶卡名時指令會去抓官方裁定，測試不連過去
		if (String(url).includes('db.yugioh-card.com'))
			return new Response('', { status: 404 });
		return real(url, init);
	});
	t.mock.method(console, 'error', () => {});
	t.mock.method(console, 'warn', () => {});
	const replies = [];
	await execute({
		user: { id: user_id },
		options: { getString: () => question },
		deferReply: async () => {},
		editReply: async m => replies.push(typeof m === 'string' ? m : m.content),
	});
	const { stats } = await import('../ygo-throttle.mjs');
	return { reply: replies.at(-1), used: stats(`user:${user_id}`).last_day };
}

test('指令：模型呼叫失敗的那次不算每日次數', async t => {
	const { reply, used } = await run_command(t, 'cmd-fail', () => new Response('壞掉了', { status: 400 }));
	assert.match(reply, /目前無法查詢/);
	assert.match(reply, /不計入你今天的提問次數/);
	assert.equal(used, 0);
});

test('指令：回覆下方寫對方回報的模型版本，不是設定的名稱', async t => {
	const body = JSON.stringify({
		candidates: [{ content: { parts: [{ text: '{"sections":[],"cards":[]}' }] }, finishReason: 'STOP' }],
		modelVersion: '實際回應的版本',
	});
	const { reply } = await run_command(t, 'cmd-version', () => new Response(body));
	assert.match(reply, /｜實際回應的版本$/);
});

test('指令：拒答是正常回覆，照算次數', async t => {
	const body = JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"sections":[],"cards":[]}' }] }, finishReason: 'STOP' }] });
	const { reply, used } = await run_command(t, 'cmd-refuse', () => new Response(body));
	assert.match(reply, /查無足夠依據/);
	assert.doesNotMatch(reply, /檢索到的相關資料/, '什麼都沒檢索到就不列');
	assert.equal(used, 1);
});

/** 依序回應第一段、第二段的 Gemini 回應 */
const two_stage = (...replies) => () => new Response(JSON.stringify({
	candidates: [{ content: { parts: [{ text: JSON.stringify(replies.shift()) }] }, finishReason: 'STOP' }],
}));

test('指令：拒答時列出檢索到的章節連結，標明不一定能回答', async t => {
	const { reply: shown } = await run_command(t, 'cmd-related', two_stage(select(), reply({ refused: true, cites: [] })));
	assert.match(shown, /查無足夠依據/);
	assert.match(shown, /\*\*檢索到的相關資料\*\*（不一定能回答你的問題）\n・規則：內容完整的章節 </);
	assert.doesNotMatch(shown, /\*\*出處\*\*/);
});

test('指令：有作答時只列被引用的出處，不列相關資料', async t => {
	const { reply: shown } = await run_command(t, 'cmd-cited', two_stage(select(), reply()));
	assert.match(shown, /\*\*出處\*\*\n・規則：內容完整的章節 </);
	assert.doesNotMatch(shown, /檢索到的相關資料/);
});

const TARGET_QUESTION = '我方聖徒薊主表側表示存在的情況下，對手是否能發動雙心切換的2效果';
const TARGET_SELECT = () => select([LEAF.id], ['聖徒薊主', '雙心切換']);

test('指令：拒答時附上卡文比對，說明是程式判斷的', async t => {
	const { reply: shown } = await run_command(t, 'cmd-note', two_stage(TARGET_SELECT(), reply({ refused: true, cites: [] })), TARGET_QUESTION);
	assert.match(shown, /查無足夠依據/);
	assert.match(shown, /\*\*卡文比對\*\*（程式照卡文判斷，不是模型回答）\n「雙心切換」②的卡文沒有寫取對象，所以「聖徒薊主」的「不能將.+作為效果的對象」管不到它。能不能發動仍要看其他條件。/);
});

test('指令：模型有作答時不附卡文比對', async t => {
	const { reply: shown } = await run_command(t, 'cmd-note-answered', two_stage(TARGET_SELECT(), reply()), TARGET_QUESTION);
	assert.match(shown, /\*\*出處\*\*/);
	assert.doesNotMatch(shown, /卡文比對/);
});

test('指令：相關資料章節與裁定各最多列 3 條，找不到的章節不列', async () => {
	const { related_lines } = await import('../commands/ask.js');
	assert.equal(related_lines({ rule_ids: [LEAF.id, STUB.id, CHILD.id, LEAF.id], ruling_fids: [] }).length, 3);
	assert.equal(related_lines({ rule_ids: [], ruling_fids: [1, 2, 3, 4] }).length, 3);
	assert.deepEqual(related_lines({ rule_ids: [999999], ruling_fids: [] }), []);
	assert.deepEqual(related_lines(undefined), []);
});
