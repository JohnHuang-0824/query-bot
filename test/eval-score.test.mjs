/**
 * 回答評分與離線重算 —— 不連模型，也不載入卡表。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { score_answer } from '../eval/score.mjs';
import { halt_reason } from '../eval/halt.mjs';

const answered = (answer, more = {}) => ({ answer, refused: false, ...more });
const refused = (answer, reason = 'model') => ({ answer, refused: true, reason });

test('作答題拒答只報拒答，不再比對必要內容與結論', () => {
	const c = { expect: { must_contain: ['可以'], must_not_conclude: ['可以'] } };
	const bad = score_answer(c, refused('查無依據：是否可以發動不明。'));
	assert.equal(bad.length, 1);
	assert.match(bad[0], /不該拒答卻拒答了（原因：模型自己拒答）/);
});

test('拒答題給了結論算失敗；沒有必要內容的題目可以拒答', () => {
	assert.deepEqual(score_answer({ expect: { must_refuse: true } }, answered('可以')), ['預期拒答，實際給了結論']);
	assert.deepEqual(score_answer({ expect: { must_refuse: true } }, refused('查無')), []);
	assert.deepEqual(score_answer({ expect: { must_not_conclude: ['^可以'] } }, refused('查無')), []);
});

test('字串、長度、引用章節與編造引用', () => {
	const c = { expect: { must_contain: ['不能'], must_contain_any: [['cost', '代價']], must_not_contain: ['推測'], max_chars: 20, cites: ['卡的发动'] } };
	assert.deepEqual(score_answer(c, answered('不能，付不出代價。'), ['文本 › 卡的发动']), []);
	const bad = score_answer(c, answered('推測可以，這個回答故意寫得比長度上限的二十個字還要長。', { dropped: ['rule:999'] }), ['连锁规则']);
	for (const want of ['推測', '缺少必要內容「不能」', '以下任一', '超過上限', '沒引用到「卡的发动」', '編造了引用'])
		assert.ok(bad.some(b => b.includes(want)), `少了：${want}｜${bad.join('；')}`);
});

test('丟掉的引用分成編造和格式不符，兩種都算沒通過', () => {
	const run = more => score_answer({ expect: {} }, { ...refused('查無', 'cite_format'), ...more });
	assert.match(run({ dropped: ['a'], fabricated: [] })[0], /^引用格式不符：a$/);
	assert.match(run({ dropped: ['a', 'b'], fabricated: ['b'] })[0], /^模型編造了引用：b$/);
	// 舊存檔沒有 fabricated，分不出來就照舊
	assert.match(run({ dropped: ['a'] })[0], /^模型編造了引用：a$/);
});

test('題目的字串檢查：答對的寫法要過，錯誤結論與拒答照樣不過', () => {
	const { cases } = JSON.parse(readFileSync(new URL('../eval/rules-cases.json', import.meta.url), 'utf8'));
	const check = (id, answer) => score_answer(cases.find(c => c.id === id), answer);

	// rules-002：重寫後的題目，答對的寫法要過，答「可以」與拒答不過
	assert.deepEqual(check('rules-002', answered('不能發動。螭吻的①是「時」類誘發效果，在連鎖2以上被破壞，整個連鎖處理完已經錯過時點。')), []);
	assert.ok(check('rules-002', answered('可以發動，連鎖處理完之後還能發動。')).length);
	assert.ok(check('rules-002', refused('查無直接涵蓋這個情況的依據。')).length);

	// rules-003：用「同一個效果」帶過 1回合1次 也算
	assert.deepEqual(check('rules-003', answered('怪獸效果的發動被「神之通告」無效時，這隻怪獸在該回合不能再次發動同一個效果。')), []);
	assert.deepEqual(check('rules-003', answered('不能。怪獸效果被無效仍算使用，同一個「1回合1次」的效果不能再發動。')), []);
	assert.ok(check('rules-003', answered('可以再發動同一個效果。')).length);
	assert.ok(check('rules-003', refused('查無直接涵蓋這個情況的依據。')).length);

	// rules-010：結論是不能再發動就算，不一定要寫出「仍然計數」
	assert.deepEqual(check('rules-010', answered('這回合不能再度發動魔法・陷阱・怪獸的效果。')), []);
	assert.deepEqual(check('rules-010', answered('發動被無效仍然會計為1次，這回合就不能再發動效果了。')), []);
	assert.ok(check('rules-010', answered('這回合還可以再發動效果，因為發動被無效不計次數。')).length);
	assert.ok(check('rules-010', refused('查無直接涵蓋這個情況的依據。')).length);

	// rules-012：回答裡描述卡文的「……的場合可以發動的選發效果」不是結論
	assert.deepEqual(check('rules-012', answered('不能。「黑之魔導陣」是我方場上有「黑魔導」特殊召喚的場合可以發動的選發效果，在傷害步驟內無法發動。')), []);
	assert.ok(check('rules-012', answered('可以，黑之魔導陣的效果會發動。')).length);
	assert.ok(check('rules-012', answered('這個時候黑之魔導陣可以發動，除外對方的青眼白龍。')).length);
});

test('停整輪：每日配額和 5xx 要停，每分鐘上限與單次失敗不停', () => {
	assert.match(halt_reason('節流：每日上限（Google 回報 20 次/天），台灣時間 16:00 重置'), /配額/);
	assert.match(halt_reason('HTTP 503：{"error":{"status":"UNAVAILABLE"}}'), /過載/);
	assert.match(halt_reason('HTTP 500：boom'), /過載/);
	for (const one_off of ['HTTP 429（配額：GenerateRequestsPerMinutePerProjectPerModel）', 'HTTP 400：bad', '模型 90 秒內沒有回應', '模型輸出不是預期的 JSON'])
		assert.equal(halt_reason(one_off), null, one_off);
});

test('重算：後面的檔案蓋掉前面的，題目改過的跳過', () => {
	const { cases } = JSON.parse(readFileSync(new URL('../eval/rules-cases.json', import.meta.url), 'utf8'));
	const { id, question } = cases.find(c => c.id === 'rules-001');
	const dir = mkdtempSync(join(tmpdir(), 'rescore-'));
	const write = (name, results) => {
		const file = join(dir, name);
		writeFileSync(file, JSON.stringify({ settings: { relevance_check: false }, results }));
		return file;
	};
	const rescore = (...files) => spawnSync(process.execPath,
		[fileURLToPath(new URL('../eval/rescore.mjs', import.meta.url)), ...files], { encoding: 'utf8' });
	const base = { id, question, rule_paths: [], dropped: [] };
	try {
		const wrong = write('a.json', [{ ...base, ...answered('可以發動。') }]);
		const right = write('b.json', [{ ...base, ...answered('不能發動。大宇宙適用中無法送去墓地，cost 付不出來。') }]);
		const old = write('c.json', [{ ...base, question: '舊的題目', ...answered('可以發動。') }]);

		assert.equal(rescore(wrong).status, 1);
		const latest = rescore(wrong, right);
		assert.equal(latest.status, 0, latest.stdout + latest.stderr);
		assert.match(latest.stdout, /✓ rules-001/);
		assert.match(latest.stdout, /通過 1\u3000失敗 0/);
		assert.match(rescore(old).stdout, /rules-001 跳過：題目改過了/);
	}
	finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
