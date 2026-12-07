/**
 * 評測集跑測器。
 *
 *   docker compose -f docker-compose.dev.yml exec -T bot node eval/run.mjs
 *   docker compose -f docker-compose.dev.yml exec -T bot node eval/run.mjs --fetch
 *
 * ⚠️ **預設完全不連外。** 沒快取的題目直接跳過並說明原因 ——
 *    評測會反覆跑，每跑一次就打一輪官方站正好是「大量自動化存取」。
 *    第一次用 --fetch 把資料抓進快取，之後就不必了。
 *
 * ⚠️ 這裡測的是**檢索層**，不是 Discord 層。指令的呈現另外用眼睛看。
 *
 * ── 跑模型的題目（--llm）──────────────────────────────────────────────
 *
 *   node eval/run.mjs --llm --only=rules-011,rules-012,refuse-002
 *
 *   --only=  逗號分隔，每一項是題目 id 的子字串（rules-00 會跑 rules-001～009）。
 *   --llm    才會呼叫模型。Gemini 免費層每天 20 次，一題 2 次呼叫，所以一天約 10 題。
 *
 * ── ASK_RELEVANCE_CHECK ──────────────────────────────────────────────
 *
 *   ASK_RELEVANCE_CHECK=1 node eval/run.mjs --llm --only=...
 *
 *   開了之後，答案通過引用驗證還要再被「相關性檢查」：多問模型一次，每段引文是否直接
 *   講到問題的某個部分，講的是別的情境就整個作廢成拒答。
 *
 *   ⚠️ **開與不開是兩種不同的系統，結果不能混著比。** 它會讓拒答變多、呼叫次數從 2
 *      變 3（20 次額度只夠約 6 題）。要比較就兩邊各跑同一批題、其他設定（供應者、
 *      模型、第一段）全部相同，並把開關狀態跟結果一起記下來。
 *   ⚠️ 開了之後作答題（must_refuse: false，或有必要內容的題目）會多出「相關性檢查
 *      未通過」造成的失敗 —— 那不一定是誤殺，也可能正好是擋掉了拼湊推論。
 *      看答案區印出的引文，對照 gold 判斷，不要只看紅綠燈。
 *   ⚠️ must_not_conclude 這類「不可以出現的結論」只檢查沒拒答的回答，被擋成拒答不會
 *      觸發它。拒答算不算失敗是另一回事：作答題算失敗（上一條）；沒有必要內容、也沒設
 *      must_refuse: false 的題目（例如 rules-012）拒答仍可接受。
 *
 *   結尾的「拒答原因統計」把拒答分成：模型自己拒答／引文驗證失敗／提到規則或裁定卻沒有
 *   對應引用／相關性檢查未通過／沒有任何有效引用／沒有可用依據。算誤拒答率時看這張表，
 *   不要只看「拒答了幾題」。
 *
 *   YGO_DEBUG=1 會多印模型的原始 cites 與相關性審查的原始輸出，查「為什麼被擋」時用。
 *
 * ── 改了評分方式之後 ─────────────────────────────────────────────────
 *
 *   模型的回答會存到 db/eval-runs/（不進版控、不打包進映像 —— 裡面有官方
 *   裁定的引文）。改了 gold 或字串檢查，用存下來的回答重算就好，不用再花額度：
 *
 *   node eval/rescore.mjs
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { suggest, resolve_id, display_name } from '../ygo-alias.mjs';
import { get_card } from '../ygo-query.mjs';
import { cache_state, fetch_rulings, get_common_rulings } from '../ygo-ruling.mjs';
import { answer_question } from '../ygo-answer.mjs';
import { get_section } from '../ygo-rules.mjs';
import { REASON_TEXT, score_answer } from './score.mjs';
import { halt_reason } from './halt.mjs';

const ALLOW_FETCH = process.argv.includes('--fetch');

// ⚠️ 呼叫模型要明確開啟。一輪 15 題就是 30 次 Gemini 呼叫，加上節流至少
//    四五分鐘，還吃免費層配額。預設只跑不花錢的結構檢查，這樣「改完跑一下」
//    才會真的變成習慣 —— 要錢又要等的檢查，人就不會跑。
const ALLOW_LLM = process.argv.includes('--llm');
// --only= 可用逗號分隔多個，每一項是題目 id 的子字串：
//   --only=rules-011,rules-012,refuse-002   只跑這三題
//   --only=rules-00                          跑 rules-001～009
const ONLY = (process.argv.find(a => a.startsWith('--only=')) ?? '').slice(7)
	.split(',').map(s => s.trim()).filter(Boolean);
const answers = [];
// 拒答原因統計（見 ygo-answer.mjs 回傳的 reason）。要算「誤拒答率」時，
// 光知道拒答了不夠 —— 是模型自己拒、引文驗證擋的、還是相關性檢查擋的，意義完全不同。
const refusal_tally = new Map();

// 回答存檔（見檔頭）。每答一題就整份重寫，中途斷掉也留得住前面花掉的額度。
const STARTED_AT = new Date().toISOString();
const RUN_FILE = new URL(`../db/eval-runs/${STARTED_AT.replace(/[:.]/g, '-')}.json`, import.meta.url);
const saved = [];
let save_error = '';
function save_answer(c, r, rule_paths) {
	saved.push({
		id: c.id, question: c.question, answer: r.answer, refused: r.refused, reason: r.reason,
		rule_ids: r.rule_ids, rule_paths, ruling_fids: r.ruling_fids, quotes: r.quotes, dropped: r.dropped,
		fabricated: r.fabricated, raw_answer: r.raw_answer, recovered: r.recovered, model_versions: r.model_versions,
		thought_tokens: r.thought_tokens,
	});
	const settings = {
		fetch: ALLOW_FETCH,
		relevance_check: process.env.ASK_RELEVANCE_CHECK === '1',
		gemini_model: process.env.GEMINI_MODEL || null,
		// 只有 3.x 以後的模型名稱會用到，null = 程式預設
		gemini_thinking: { select: process.env.GEMINI_THINKING_SELECT || null, answer: process.env.GEMINI_THINKING_ANSWER || null },
	};
	// 存檔失敗不能讓這題變成紅燈，結尾再講
	try {
		mkdirSync(new URL('.', RUN_FILE), { recursive: true });
		writeFileSync(RUN_FILE, JSON.stringify({ started_at: STARTED_AT, settings, results: saved }, null, '\t'));
	}
	catch (error) {
		save_error = error.message;
	}
}
const spec = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const rules_spec = JSON.parse(readFileSync(new URL('./rules-cases.json', import.meta.url), 'utf8'));
const all_cases = [...spec.cases, ...rules_spec.cases];

const results = { pass: 0, fail: 0, known: 0, skip: 0, draft: 0, manual: 0 };
// 撞到每日配額或模型過載就停（見 halt.mjs），後面的題目直接跳過，不再送請求。
let halted = null;
// 需要模型但沒拿到回答的題目，結尾給續跑指令用
const unanswered = [];
const failures = [];
const manual_review = [];

function name_of(id) {
	return display_name(id);
}

function check(c, ok, detail) {
	if (ok) {
		results.pass++;
		console.log(`  ✓ ${c.id}${c.known_fail ? '（標了 known_fail 卻通過了，可以拿掉那一行）' : ''}`);
	}
	// known_fail：已知會失敗、原因已經查清楚的題目。不算紅燈、不影響結束碼，
	// 但每次都會印出來，免得被遺忘。⚠️ 只該用在「原因不在這個測的東西上」的題目
	// （例如檢索已修好、卡在第二段理解），不要拿來蓋住還沒查的失敗。
	else if (c.known_fail) {
		results.known++;
		console.log(`  △ ${c.id} —— 已知失敗（${c.known_fail}）：${detail}`);
	}
	else {
		results.fail++;
		failures.push({ id: c.id, detail, why: c.why });
		console.log(`  ✗ ${c.id} —— ${detail}`);
	}
}

function skip(c, reason) {
	results.skip++;
	console.log(`  – ${c.id} 跳過：${reason}`);
}

async function run_alias(c) {
	const id = resolve_id(c.input);
	const cands = suggest(c.input);

	if (c.expect.none)
		return check(c, id === null && cands.length === 0, `預期完全不命中，實際 id=${id} 候選=${cands.length}`);

	if (c.expect.ambiguous) {
		const names = cands.map(x => x.name);
		const has = (c.expect.candidates_include ?? []).every(n => names.some(x => x.includes(n)));
		const enough = cands.length >= (c.expect.min_candidates ?? 2);
		return check(c, id === null && has && enough,
			`預期歧義（resolve=null、候選含 ${c.expect.candidates_include}），實際 id=${id} 候選${cands.length}筆 ${names.slice(0, 4)}`);
	}

	if (id === null)
		return check(c, false, `解析不到，候選=${cands.slice(0, 3).map(x => x.name)}`);
	const actual = name_of(id);
	return check(c, actual === c.expect.name, `預期「${c.expect.name}」，實際「${actual}」`);
}

async function run_intersect(c) {
	const ids = c.cards.map(n => resolve_id(n));
	if (ids.some(x => x === null))
		return skip(c, `卡名解析不到：${c.cards.filter((_, i) => ids[i] === null)}`);

	const cards = ids.map(get_card);
	if (cards.some(x => !x?.cid))
		return skip(c, '卡片沒有官方資料庫編號');

	for (const card of cards) {
		if (!cache_state(card.cid).fetched) {
			if (!ALLOW_FETCH)
				return skip(c, `「${display_name(card.id)}」未快取，加 --fetch 抓一次`);
			await fetch_rulings(card.cid);
		}
	}

	const common = get_common_rulings(cards[0].cid, cards[1].cid);
	const fids = common.map(r => r.fid);

	if (c.expect.empty)
		return check(c, fids.length === 0, `預期查無，實際 ${fids.length} 條 ${fids.slice(0, 5)}`);

	if (c.expect.max_results !== undefined && fids.length > c.expect.max_results)
		return check(c, false, `結果過多：${fids.length} 條（上限 ${c.expect.max_results}）—— 關聯可能被污染了`);

	const need = c.expect.fids ?? [];
	const missing = need.filter(f => !fids.includes(f));
	return check(c, missing.length === 0, `缺少 fid ${missing}，實際 ${fids.slice(0, 8)}`);
}

/**
 * 該拒答的有沒有拒答。
 *
 * ⚠️ 這一類**現在就跑得動**，而且是全套裡最重要的 —— 查無裁定時模型
 *    最想幫忙，也最容易把推論講成事實。
 */
async function run_refuse(c) {
	// 拒答題有兩種形狀：
	//   cards  兩張卡 —— 檢查檢索層是否回空，現在就跑得動
	//   question 一個問題 —— 要檢查真正的回覆文字，第 4 階段才跑得動
	//
	// ⚠️ question 形狀才是真正在測的東西（使用者看到的行為），cards
	//    形狀只是它的代理指標。所以第 4 階段一定要把 question 那條路做完，
	//    不要因為 cards 那條有在跑就以為測到了。
	if (!c.cards)
		return c.question ? run_rules(c) : skip(c, '既沒有 cards 也沒有 question');

	const ids = c.cards.map(n => resolve_id(n));
	if (ids.some(x => x === null))
		return skip(c, `卡名解析不到：${c.cards.filter((_, i) => ids[i] === null)}`);
	const cards = ids.map(get_card);
	if (cards.some(x => !x?.cid))
		return skip(c, '卡片沒有官方資料庫編號');

	for (const card of cards) {
		if (!cache_state(card.cid).fetched) {
			if (!ALLOW_FETCH)
				return skip(c, `「${display_name(card.id)}」未快取，加 --fetch 抓一次`);
			await fetch_rulings(card.cid);
		}
	}
	const common = get_common_rulings(cards[0].cid, cards[1].cid);
	// 檢索層該回空，指令層才會走拒答路徑。第 4 階段接上 LLM 之後，
	// must_not_contain 要改成檢查真正的回覆文字。
	return check(c, common.length === 0,
		`預期查無共同裁定（才會觸發拒答），實際 ${common.length} 條 ${common.slice(0, 3).map(r => r.fid)}`);
}

/**
 * 流程／時點題。
 *
 * ⚠️ 要第 4 階段接上規則語料與 Gemini 才跑得動 —— 在那之前一律跳過，
 *    **不要假裝通過**。一個永遠綠燈的測試比沒有測試更危險。
 */
async function run_rules(c) {
	if (!ALLOW_LLM)
		return skip(c, '需要 --llm（會呼叫 Gemini）');
	// ⚠️ 配額用完之後就不要再打了。第一版會把剩下的題目一題一題送進去
	//    撞 429，於是報表上十幾個「作答失敗」看起來像模型壞掉，實際上
	//    是同一件事發生了十幾次 —— 而且每一次都真的送了請求出去。
	if (halted) {
		unanswered.push(c.id);
		return skip(c, `${halted}，未呼叫`);
	}

	const r = await answer_question(c.question, { allow_fetch: ALLOW_FETCH, wait_for_slot: true });
	if (r.error) {
		halted = halt_reason(r.error);
		unanswered.push(c.id);
		return skip(c, `作答失敗：${r.error}`);
	}

	answers.push({ id: c.id, question: c.question, gold: c.gold, r });
	if (r.refused && r.reason)
		refusal_tally.set(r.reason, [...(refusal_tally.get(r.reason) ?? []), c.id]);

	// 章節路徑現在就取好存起來 —— 規則語料重新匯入後編號會移動
	const rule_paths = r.rule_ids.map(id => get_section(id)?.path ?? '');
	save_answer(c, r, rule_paths);

	const bad = score_answer(c, r, rule_paths);
	return check(c, bad.length === 0, bad.join('；'));
}

console.log(`評測集：${all_cases.length} 題${ALLOW_FETCH ? '（允許連外抓取）' : '（純快取，不連外）'}\n`);

for (const c of all_cases) {
	if (ONLY.length && !ONLY.some(o => c.id.includes(o)))
		continue;
	if (c.draft) {
		results.draft++;
		continue;
	}
	if (c.manual) {
		results.manual++;
		manual_review.push(c);
		continue;
	}
	try {
		if (c.kind === 'alias')
			await run_alias(c);
		else if (c.kind === 'intersect' || c.kind === 'empty')
			await run_intersect(c);
		else if (c.kind === 'refuse')
			await run_refuse(c);
		else if (c.kind === 'rules')
			await run_rules(c);
		else
			skip(c, `未知題型 ${c.kind}`);
	}
	catch (err) {
		// 跑測器不該因為一題寫壞就整輪停掉 —— 那樣後面的題目全部看不到。
		results.fail++;
		failures.push({ id: c.id, detail: `跑測時丟出例外：${err.message}`, why: c.why });
		console.log(`  ✗ ${c.id} —— 例外：${err.message}`);
	}
}

console.log(`
通過 ${results.pass}\u3000失敗 ${results.fail}\u3000已知失敗 ${results.known}\u3000跳過 ${results.skip}\u3000草稿 ${results.draft}\u3000待人工 ${results.manual}`);

if (unanswered.length) {
	console.log(`
⚠️ ${unanswered.length} 題沒有作答${halted ? `：${halted}` : ''}
   免費層是每天 20 次請求、一題兩次呼叫，所以一天最多跑十題。
   配額在**太平洋時間午夜**歸零（台灣時間下午 3 點或 4 點，看有沒有日光節約）。
   續跑：node eval/run.mjs --llm${ALLOW_FETCH ? ' --fetch' : ''} --only=${unanswered.join(',')}`);
}

if (results.draft)
	console.log(`有 ${results.draft} 題還是草稿（draft: true）—— 那些不算數，填好內容後把那一行拿掉。`);

if (manual_review.length) {
	console.log('');
	console.log('待人工判讀（機器驗不了，要自己看）：');
	for (const c of manual_review) {
		console.log(`  ${c.id}`);
		if (c.question)
			console.log(`    問：${c.question}`);
		if (c.gold)
			console.log(`    標準答案：${c.gold}`);
	}
}

if (answers.length) {
	console.log('');
	console.log('=== 回答內容（跟 gold 對照，機器判不了這部分）===');
	for (const a of answers) {
		console.log(`--- ${a.id}`);
		console.log(`  問  ${a.question}`);
		console.log(`  答  ${a.r.answer.split(String.fromCharCode(10)).join(' ')}`);
		if (a.r.raw_answer)
			console.log(`  被作廢的原始回答  ${a.r.raw_answer.split(String.fromCharCode(10)).join(' ')}`);
		console.log(`  引用 規則[${a.r.rule_ids.join(',') || '無'}] 裁定[${a.r.ruling_fids.join(',') || '無'}] 拒答=${a.r.refused}${a.r.reason ? `（${REASON_TEXT[a.r.reason] ?? a.r.reason}）` : ''}`);
		const thought = a.r.thought_tokens ?? {};
		if (Object.keys(thought).length)
			console.log(`  思考用量 選章 ${thought.select ?? '—'}、作答 ${thought.answer ?? '—'} token`);
		// 程式取回的實際引文：引文是真的，但它支不支持結論要靠人對照 gold 判斷。
		// 拒答時（相關性檢查擋下）這裡也會有，正好看它擋掉的是什麼。
		const label = { rule: '規則', ruling: '裁定', card: '卡片' };
		for (const q of a.r.quotes ?? [])
			console.log(`    ${label[q.type] ?? q.type} ${q.id}：${q.quote.split(String.fromCharCode(10)).join(' ').slice(0, 140)}`);
		if (a.gold)
			console.log(`  gold ${a.gold.split(String.fromCharCode(10)).join(' ')}`);
	}
}

if (answers.length) {
	const seen = new Set(answers.flatMap(a => Object.values(a.r.model_versions ?? {})));
	console.log(`\n模型回報的版本：${[...seen].join('、') || '沒有回報'}`);
}

if (refusal_tally.size) {
	console.log('\n=== 拒答原因統計 ===');
	for (const [reason, ids] of refusal_tally)
		console.log(`  ${REASON_TEXT[reason] ?? reason}：${ids.length} 題（${ids.join('、')}）`);
}

if (failures.length) {
	console.log('\n失敗細節：');
	for (const f of failures)
		console.log(`  ${f.id}\n    ${f.detail}\n    這題在測：${f.why ?? '（沒寫 why —— 補上，否則之後沒人知道它為什麼存在）'}`);
}

if (save_error)
	console.log(`\n⚠️ 回答沒存到檔案（${save_error}），改評分後要重跑。`);
else if (saved.length)
	console.log(`\n${saved.length} 題回答存在 db/eval-runs/${RUN_FILE.pathname.split('/').pop()}（改評分後用 node eval/rescore.mjs 重算）`);
process.exit(results.fail ? 1 : 0);
