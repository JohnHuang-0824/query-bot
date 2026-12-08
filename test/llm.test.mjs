/**
 * 模型呼叫層的失敗處理 —— fetch 是假的、用量記在記憶體，不連網路、不花額度。
 */

// ⚠️ 一定要是第一個 import：下面兩個模組載入時就讀環境變數、開資料庫。
//    金鑰換成假的，.env 裡真的那把不會被讀到；本機節流上限一併清掉。
import 'data:text/javascript,Object.assign(process.env, { YGO_RULING_DB: ":memory:", GEMINI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key", GEMINI_RPM: "", GEMINI_RPD: "", CLAUDE_RPM: "", CLAUDE_RPD: "", GEMINI_MODEL: "gemini-2.5-flash", GEMINI_THINKING_SELECT: "", GEMINI_THINKING_ANSWER: "", GEMINI_TIMEOUT_MS: "" });';

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as gemini from '../ygo-gemini.mjs';
import * as claude from '../ygo-claude.mjs';

// 每個請求把時鐘往前撥超過一分鐘，節流不用真的等。只往前、不歸零。
const real_now = Date.now;
let skew = 0;
Date.now = () => real_now() + skew;

/** 依序回應每一次請求。每個 reply 是回傳 Response 或丟例外的函式。 */
function fake_api(t, ...replies) {
	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, opts) => {
		calls.push(opts);
		skew += 61_000;
		const reply = replies[calls.length - 1];
		assert.ok(reply, `請求多送了（第 ${calls.length} 次）`);
		return reply(opts);
	});
	return calls;
}

/** 回應開始之後內文讀到一半斷線 */
const cut_off = () => new Response(new ReadableStream({
	start(c) {
		c.enqueue(new TextEncoder().encode('{"candidates":'));
		c.error(new TypeError('terminated'));
	},
}));

const providers = [
	{
		name: 'Gemini', api: gemini,
		ok: extra => Response.json({ candidates: [{ content: { parts: [{ text: '好' }] }, finishReason: 'STOP' }], ...extra }),
		versioned: { modelVersion: '版本甲' },
		counted: () => gemini.usage().days.reduce((n, d) => n + d.errors, 0),
	},
	{
		name: 'Claude', api: claude,
		ok: extra => Response.json({ content: [{ type: 'text', text: '好' }], stop_reason: 'end_turn', ...extra }),
		versioned: { model: '版本甲' },
		counted: () => claude.usage().days.reduce((n, d) => n + d.errors, 0),
	},
];

for (const { name, api, ok, versioned, counted } of providers) {
	/** 失敗要回 {error}、不丟例外、記進錯誤數，而且不重送 */
	async function fails(t, reply, pattern) {
		const calls = fake_api(t, reply);
		const before = counted();
		const r = await api.generate('問題');
		assert.match(r.error, pattern);
		assert.equal(counted(), before + 1);
		assert.equal(calls.length, 1);
	}

	test(`${name}：對方回報的版本一起帶回`, async t => {
		fake_api(t, () => ok(versioned));
		assert.deepEqual(await api.generate('問題'), { text: '好', model_version: '版本甲' });
	});

	test(`${name}：正常回應`, async t => {
		const calls = fake_api(t, () => ok());
		assert.deepEqual(await api.generate('問題'), { text: '好' });
		assert.ok(calls[0].signal instanceof AbortSignal, '請求要帶逾時');
	});

	test(`${name}：逾時回錯誤`, async t => {
		const expired = AbortSignal.abort(new DOMException('timeout', 'TimeoutError'));
		t.mock.method(AbortSignal, 'timeout', () => expired);
		await fails(t, opts => {
			throw opts.signal.reason;
		}, /秒內沒有回應/);
	});

	test(`${name}：連不上回錯誤`, async t => {
		await fails(t, () => {
			throw new TypeError('fetch failed');
		}, /連線失敗：fetch failed/);
	});

	test(`${name}：回應讀到一半斷線回錯誤`, async t => {
		await fails(t, cut_off, /連線失敗/);
	});

	test(`${name}：200 但不是 JSON 回錯誤`, async t => {
		await fails(t, () => new Response('<html>Bad Gateway</html>'), /不是完整的 JSON/);
	});

	test(`${name}：HTTP 錯誤帶上對方的說明`, async t => {
		await fails(t, () => new Response('invalid key', { status: 403 }), /HTTP 403：invalid key/);
	});
}

test('Gemini：每分鐘 429 照對方給的秒數等，然後重試成功', async t => {
	const limited = () => Response.json({
		error: { details: [{ retryDelay: '0.01s' }, { violations: [{ quotaId: 'RequestsPerMinute' }] }] },
	}, { status: 429 });
	const calls = fake_api(t, limited, () => providers[0].ok());
	assert.deepEqual(await gemini.generate('問題'), { text: '好' });
	assert.equal(calls.length, 2);
});

/* ---- 新舊世代的參數寫法 ---- */

/** 送一次、回傳送出去的 generationConfig */
async function sent_config(t, api, opts) {
	const calls = fake_api(t, providers[0].ok);
	await api.generate('問題', opts);
	return JSON.parse(calls[0].body).generationConfig;
}
const asked = { stage: 'answer', json: true, max_tokens: 8192, thinking_budget: 2048, temperature: 0 };
// 模型名稱在模組載入時就讀進去，要另一個名稱就得再載一份
async function gemini_as(model, tag) {
	const saved = process.env.GEMINI_MODEL;
	process.env.GEMINI_MODEL = model;
	try {
		return await import(`../ygo-gemini.mjs?${tag}`);
	}
	finally {
		process.env.GEMINI_MODEL = saved;
	}
}

test('Gemini 2.x：照送 temperature 與 thinkingBudget', async t => {
	assert.deepEqual(await sent_config(t, gemini, asked), {
		temperature: 0, maxOutputTokens: 8192, thinkingConfig: { thinkingBudget: 2048 }, responseMimeType: 'application/json',
	});
});

test('Gemini 3.x：不送 temperature，改送 thinkingLevel，輸出上限多留思考的份', async t => {
	t.mock.method(console, 'warn', () => {});
	const next = await gemini_as('gemini-3.8-flash', 'next');
	assert.deepEqual(await sent_config(t, next, asked), {
		maxOutputTokens: 16384, thinkingConfig: { thinkingLevel: 'medium' }, responseMimeType: 'application/json',
	});
	assert.deepEqual((await sent_config(t, next, { ...asked, stage: 'select' })).thinkingConfig, { thinkingLevel: 'low' });
});

test('Gemini 3.x：思考強度可以用環境變數蓋掉', async t => {
	process.env.GEMINI_THINKING_ANSWER = 'high';
	t.after(() => process.env.GEMINI_THINKING_ANSWER = '');
	const next = await gemini_as('gemini-3.8-flash', 'high');
	assert.deepEqual((await sent_config(t, next, asked)).thinkingConfig, { thinkingLevel: 'high' });
});

test('Gemini：回報思考用量；沒有思考記成 0；版本跟設定不同只提醒一次', async t => {
	const warn = t.mock.method(console, 'warn', () => {});
	const usage = thoughts => () => providers[0].ok({ modelVersion: '別的版本', usageMetadata: { totalTokenCount: 9, ...thoughts } });
	fake_api(t, usage({ thoughtsTokenCount: 321 }), usage({}));
	assert.deepEqual(await gemini.generate('問題'), { text: '好', model_version: '別的版本', thought_tokens: 321 });
	assert.equal((await gemini.generate('問題')).thought_tokens, 0);
	assert.equal(warn.mock.callCount(), 1);
	assert.match(warn.mock.calls[0].arguments[0], /設定的是 gemini-2\.5-flash，實際回應的是 別的版本/);
});

test('Gemini：單次逾時預設 90 秒，GEMINI_TIMEOUT_MS 可以調', async t => {
	const waited = [];
	t.mock.method(AbortSignal, 'timeout', ms => {
		waited.push(ms);
		return new AbortController().signal;
	});
	fake_api(t, () => providers[0].ok(), () => providers[0].ok());
	// 逾時在模組載入時就讀進去，要另一個值就得再載一份
	process.env.GEMINI_TIMEOUT_MS = '240000';
	t.after(() => process.env.GEMINI_TIMEOUT_MS = '');
	const slow = await import('../ygo-gemini.mjs?timeout');
	await gemini.generate('問題');
	await slow.generate('問題');
	assert.deepEqual(waited, [90_000, 240_000]);
});

const exhausted = () => Response.json({
	error: { details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProject', quotaValue: '20' }] }] },
}, { status: 429 });

test('Gemini：每日上限按模型記，換模型照常送出', async t => {
	t.mock.method(console, 'warn', () => {});
	// 紀錄要跨模組實例看得到，不能用 :memory:
	const dir = mkdtempSync(join(tmpdir(), 'ygo-llm-'));
	process.env.YGO_RULING_DB = join(dir, 'quota.db');
	t.after(() => {
		process.env.YGO_RULING_DB = ':memory:';
		// Windows 上資料庫還開著時刪不掉，留給系統清暫存
		try {
			rmSync(dir, { recursive: true, force: true });
		}
		catch { /* 同上 */ }
	});
	const first = await gemini_as('gemini-3.8-flash', 'quota-a');
	const same = await gemini_as('gemini-3.8-flash', 'quota-b');
	const other = await gemini_as('gemini-3.5-flash-lite', 'quota-c');
	const calls = fake_api(t, exhausted, () => providers[0].ok());
	assert.match((await first.generate('問題')).error, /每日上限/);
	assert.match((await same.generate('問題')).error, /每日上限/);
	assert.equal(calls.length, 1);
	assert.equal((await other.generate('問題')).text, '好');
	assert.equal(same.usage().quota_block.value, '20');
	assert.equal(other.usage().quota_block, null);
});

// ⚠️ 每日配額用完會記下來、當天不再送請求，所以這條放最後。
test('Gemini：每日 429 不重試，之後的請求在本機擋掉', async t => {
	const calls = fake_api(t, exhausted);
	assert.match((await gemini.generate('問題')).error, /每日上限（Google 回報 20/);
	assert.match((await gemini.generate('問題')).error, /每日上限/);
	assert.equal(calls.length, 1);
});
