/**
 * 一張卡寫著「不能作為效果的對象」，問的卻是另一個**沒有取對象**的效果 ——
 * 這種情況照卡文比對就能確定那個限制管不到它，不用經過模型。
 *
 * ⚠️ 只做這一半。2026-12-10 實測讓模型判斷（專用提示詞）：沒取對象的那題 3 次
 *    全對，有取對象、要看限制範圍的對照題 3 次錯 2 次（把誰不能取誰搞反）。
 *    沒取對象時，限制的是誰、範圍多大都無關，所以程式答得了；有取對象就什麼
 *    都不說。
 *
 * 認不出來的一律回 null：沒有編號的舊卡、靈擺卡、看不出問的是哪個效果、
 * 卡名沒有照全名寫。
 */

const CIRCLED = '①②③④⑤⑥⑦⑧⑨';
const NUMERALS = '一二三四五六七八九';

// 卡文限制取對象的兩種寫法
const RESTRICTION = /不會成為[^。\n]{0,20}?效果的?對象|不能將[^。\n]{0,40}?作為[^。\n]{0,20}?效果的?對象/;
// 效果文字裡出現任何一個就不認定「沒取對象」。「選擇」是舊卡取對象的寫法；
// 最後一項是卡表翻譯漏掉「為對象」的寫法（「以場上1隻怪獸可以發動」）。
const MAY_TARGET = /對象|對像|对象|目標|選擇|[：:，]以[^，。]{0,40}(可以|才能)發動/;
// 緊接在卡名後面的效果編號：②、的②效果、的2效果、第二個效果、效果2
const ASKED = /^(?:的|之)?(?:效果)?§([1-9])|^(?:的|之)?第?([1-9一二三四五六七八九])(?:號|个|個)?的?效果|^(?:的|之)?效果([1-9])(?![0-9回次個张張隻只])/;

// 比對卡名用：拿掉空白、引號與分隔符號。①② 先換成記號，NFKC 會把它們變成
// 一般數字，就分不出「②」和「2回合」了。
const squash = s => (s ?? '')
	.replace(/[①-⑨]/g, c => `§${CIRCLED.indexOf(c) + 1}`)
	.normalize('NFKC')
	.replace(/[\s・･·‧「」『』【】"'“”()-]/g, '');

/**
 * 卡文按效果編號切開。沒有編號、或編號重複（靈擺卡兩欄各自編號）回傳 null。
 * @returns {Map<number, string> | null}
 */
function split_effects(text) {
	const marks = [...text.matchAll(/([①-⑨])\s*[：:]/g)];
	const effects = new Map();
	for (const [i, mark] of marks.entries()) {
		const n = CIRCLED.indexOf(mark[1]) + 1;
		if (effects.has(n))
			return null;
		effects.set(n, text.slice(mark.index, marks[i + 1]?.index));
	}
	return effects.size ? effects : null;
}

/** 問的是這張卡的第幾個效果。只有一個效果時不用寫編號；看不出來回 null。 */
function asked_effect(question, name, effects) {
	for (let at = question.indexOf(name); at >= 0; at = question.indexOf(name, at + 1)) {
		const m = question.slice(at + name.length).match(ASKED);
		const x = m && (m[1] ?? m[2] ?? m[3]);
		if (x)
			return NUMERALS.includes(x) ? NUMERALS.indexOf(x) + 1 : Number(x);
	}
	return effects.size === 1 ? [...effects.keys()][0] : null;
}

/**
 * @param {string} question
 * @param {{ name: string, text: string }[]} cards 這一題解析到的卡。text 要是
 *   完整卡文 —— 截斷的話可能剛好把「為對象」切掉。
 * @returns {{ card: string, effect: string, restricted_by: string, clause: string } | null}
 */
export function targeting_note(question, cards) {
	const q = squash(question);
	if (!/發動|发动|對象|对象/.test(q))
		return null;
	const named = cards.filter(c => c.text && q.includes(squash(c.name)));
	for (const card of named) {
		const effects = split_effects(card.text);
		if (!effects)
			continue;
		const n = asked_effect(q, squash(card.name), effects);
		const effect = effects.get(n);
		if (!effect || MAY_TARGET.test(effect))
			continue;
		for (const other of named) {
			const clause = other.name !== card.name && other.text.match(RESTRICTION)?.[0];
			if (clause)
				return { card: card.name, effect: CIRCLED[n - 1], restricted_by: other.name, clause };
		}
	}
	return null;
}
