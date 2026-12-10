/**
 * 取對象的卡文比對（ygo-targeting.mjs）—— 不碰卡表和模型。
 *
 * 重點在「什麼時候不說話」：說錯比不說糟。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { targeting_note } from '../ygo-targeting.mjs';

const THISTLE = {
	name: '聖徒薊主',
	text: '等級6以上的融合怪獸+等級6以上的同步怪獸\n這個卡名的②效果1回合只能使用1次。\n①：只要此卡在怪獸區域存在，對手不能將此卡以及對手的場上、墓地、除外狀態的卡作為效果的對象，我方受到的戰鬥傷害由對手代為承受。\n②：此卡融合召喚的我方、對手回合可以發動。從牌組、額外牌組將1隻等級9以下的「聖徒」怪獸特殊召喚。',
};
const SWITCH = {
	name: '雙心切換',
	text: '這個卡名的①效果1回合只能使用1次，①②效果不能在同一連鎖上發動。\n①：我方、對手回合可以發動。從牌組將1隻記載「光與闇的儀式」的卡名的怪獸加入手牌。那之後，選1張我方的手牌捨棄。\n②：對手發動卡的效果時，讓我方場上1隻等級7以上的怪獸回到手牌可以發動。從手牌將卡名和回去的怪獸不同的，1隻記載「光與闇的儀式」的卡名的怪獸無視召喚條件特殊召喚。',
};
// 有取對象
const LANCE = { name: '禁忌的聖槍', text: '①：以場上1隻表側表示怪獸為對象可以發動。那隻怪獸直到回合結束時攻擊力下降800，不受其他的魔法、陷阱卡的效果影響。' };
// 只有一個效果、不取對象
const HOLE = { name: '黑洞', text: '①：場上的怪獸全部破壞。' };

const QUESTION = '我方聖徒薊主表側表示存在的情況下，對手是否能發動雙心切換的2效果';

test('取對象：問的效果沒寫取對象，指出限制管不到它', () => {
	assert.deepEqual(targeting_note(QUESTION, [THISTLE, SWITCH]), {
		card: '雙心切換',
		effect: '②',
		restricted_by: '聖徒薊主',
		clause: '不能將此卡以及對手的場上、墓地、除外狀態的卡作為效果的對象',
	});
});

test('取對象：效果編號的幾種寫法', () => {
	const asked = how => targeting_note(`聖徒薊主在場時，能發動${how}嗎`, [THISTLE, SWITCH])?.effect;
	for (const how of ['雙心切換②', '「雙心切換」的②效果', '雙心切換的２效果', '雙心切換第二個效果', '雙心切換的效果2', '雙心切換的效果②'])
		assert.equal(asked(how), '②', how);
	assert.equal(asked('雙心切換的①效果'), '①');
});

test('取對象：只有一個效果的卡不用寫編號', () => {
	assert.equal(targeting_note('聖徒薊主在場時能發動黑洞嗎', [THISTLE, HOLE])?.effect, '①');
});

test('取對象：另一種限制寫法', () => {
	const other = { name: '某怪獸', text: '①：此卡不會成為對手的效果的對象。' };
	assert.equal(targeting_note('某怪獸在場時能發動黑洞嗎', [other, HOLE])?.clause, '不會成為對手的效果的對象');
});

test('取對象：問的效果有取對象就不說話（限制範圍要人判斷）', () => {
	assert.equal(targeting_note('聖徒薊主在場時，能發動禁忌的聖槍嗎', [THISTLE, LANCE]), null);
});

test('取對象：卡表漏寫「為對象」的效果也不認定沒取對象', () => {
	// 超重武者 天秤B-N 的實際卡文
	const card = { name: '超重武者 天秤B-N', text: '②：此卡召喚、特殊召喚成功的場合，以「超重武者 天秤B-N」以外的我方墓地1隻等級4以下的「超重武者」怪獸可以發動。將那隻怪獸特殊召喚。' };
	assert.equal(targeting_note('聖徒薊主在場時能發動超重武者 天秤B-N嗎', [THISTLE, card]), null);
});

test('取對象：看不出問哪個效果就不說話', () => {
	for (const q of [
		'聖徒薊主在場時能發動雙心切換嗎',
		'聖徒薊主在場時能發動雙心切換的1回合1次效果嗎',
		// 編號是接在聖徒薊主後面的
		'聖徒薊主②發動時能發動雙心切換嗎',
		'聖徒薊主在場時能發動雙心切換的⑤效果嗎',
	])
		assert.equal(targeting_note(q, [THISTLE, SWITCH]), null, q);
});

test('取對象：沒有限制的卡、問題沒提到卡名、問的不是發動，都不說話', () => {
	assert.equal(targeting_note('禁忌的聖槍發動時能發動黑洞嗎', [LANCE, HOLE]), null);
	assert.equal(targeting_note('能發動雙心切換的②效果嗎', [THISTLE, SWITCH]), null);
	assert.equal(targeting_note('聖徒薊主和雙心切換②哪張比較貴', [THISTLE, SWITCH]), null);
	assert.equal(targeting_note('能發動黑洞嗎', [HOLE]), null);
});

test('取對象：沒有編號的舊卡和靈擺卡不判斷', () => {
	const old = { name: '舊魔法卡', text: '對手場上有怪獸時可以發動。' };
	const pendulum = { name: '靈擺怪獸', text: '【靈擺效果】\n①：抽1張卡。\n【怪獸效果】\n①：此卡攻擊力上升。' };
	assert.equal(targeting_note('聖徒薊主在場時能發動舊魔法卡嗎', [THISTLE, old]), null);
	assert.equal(targeting_note('聖徒薊主在場時能發動靈擺怪獸①嗎', [THISTLE, pendulum]), null);
});
