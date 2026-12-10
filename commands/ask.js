import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { answer_question } from '../ygo-answer.mjs';
import { get_section, section_url, toc_rows } from '../ygo-rules.mjs';
import { get_ruling } from '../ygo-ruling.mjs';
import { get_card } from '../ygo-query.mjs';
import { take_ask_slot } from '../ygo-ask-limit.mjs';

export const module_url = import.meta.url;

// ⚠️ 開發期間只註冊到 GUILD_ID 列出的測試伺服器。
export const experimental = true;

/**
 * 每人每日提問上限（架構決策第十二節）。系統失敗的那次不算（見
 * ygo-ask-limit.mjs）。
 *
 * ⚠️ 這不是防濫用的客套話 —— 一題要兩次模型呼叫（第一段選章節、第二段作答；
 *    開了 ASK_RELEVANCE_CHECK 是三次）。預設供應者 Gemini 的實測免費層是
 *    **每天 20 次請求**（不是文件寫的 1500，見 ygo-gemini.mjs 的註解），
 *    也就是全服一天只有 10 題。一個人問 4 題就吃掉近一半。
 *    換成 Claude 或 Ollama 時沒有這個每日上限，這個數字就只是成本／濫用的煞車。
 *
 *    數字設 3 是算出來的，不是抓的：3 題 × 2 次 = 6 次，容得下三個人
 *    在同一天各問滿，還留兩題的餘裕。開了付費層再往上調。
 *
 * ⚠️ 設 0 代表**不限制**，開發期間自己一個人測的時候用。
 *    這時真正的煞車是 Gemini 那邊每天 20 次請求的硬上限 —— 一個人也只能
 *    問到 10 題就會撞牆。所以解除這個限制不會多花錢，只會改變「撞牆時
 *    看到的訊息」：從「你問得有點快」變成「目前無法查詢：HTTP 429」。
 *    ⚠️ 多人用的時候要記得調回來，否則先問的人會把全服的額度吃光。
 */
// ⚠️ 不能寫 `Number(x) || 3` —— 那會讓 0 退回 3，也就是「不限制」設不上去。
const PER_USER_PER_DAY = process.env.ASK_PER_USER_PER_DAY === undefined
	? 3
	: Number(process.env.ASK_PER_USER_PER_DAY);

export const data = new SlashCommandBuilder()
	.setName('ask')
	.setDescription('問規則或裁定問題（會引用出處，查不到就說查不到）')
	.addStringOption(o => o.setName('question')
		.setDescription('例如：大宇宙適用中可以從手牌發動増殖するG嗎？')
		.setRequired(true)
		.setMaxLength(300));
data.integration_types = [0, 1];
data.contexts = [0, 1, 2];

function clip(t, n) {
	if (!t)
		return '';
	return t.length <= n ? t : `${t.slice(0, n)}…`;
}

function rule_line(id) {
	const s = get_section(id);
	return s ? `・規則：${clip(s.path, 60)} <${section_url(s.file)}>` : null;
}

function ruling_line(fid) {
	const g = get_ruling(fid);
	return `・官方 Q&A ${fid}${g?.updated_at ? `（${g.updated_at}）` : ''} <https://www.db.yugioh-card.com/yugiohdb/faq_search.action?ope=5&fid=${fid}&request_locale=ja>`;
}

function source_lines(r) {
	const out = [];
	for (const id of r.rule_ids) {
		const line = rule_line(id);
		if (line)
			out.push(line);
	}
	for (const id of r.card_ids ?? []) {
		const c = get_card(id);
		if (c)
			out.push(`・卡片效果：${c.text.tw_name}`);
	}
	for (const fid of r.ruling_fids)
		out.push(ruling_line(fid));
	return out;
}

// 拒答時列給使用者自己看的連結數。章節與裁定各列這麼多條，順序照送進模型的順序。
const MAX_RELATED = 3;

/**
 * 拒答時沒有任何引用，但檢索到的資料還是列出來，讓使用者自己去看。
 * ⚠️ 只列連結，不說它們支持什麼結論 —— 模型已經判斷沒有直接涵蓋，標題也寫明了。
 *
 * @param {{ rule_ids?: number[], ruling_fids?: number[] } | undefined} related
 */
export function related_lines(related, max = MAX_RELATED) {
	return [
		...(related?.rule_ids ?? []).map(rule_line).filter(Boolean).slice(0, max),
		...(related?.ruling_fids ?? []).slice(0, max).map(ruling_line),
	];
}

/**
 * 照卡文比對出來的取對象說明（見 ygo-targeting.mjs），拒答時附上。
 * ⚠️ 只說「這個限制管不到它」，不說能不能發動 —— 其他條件程式沒有看。
 *
 * @param {{ card: string, effect: string, restricted_by: string, clause: string } | null | undefined} note
 */
export function card_note_lines(note) {
	if (!note)
		return [];
	// 章節編號每次匯入都可能變，用路徑找
	const rule = toc_rows().find(s => s.path.trim().endsWith('效果的对象 › 取对象'));
	return [
		`「${note.card}」${note.effect}的卡文沒有寫取對象，所以「${note.restricted_by}」的「${note.clause}」管不到它。能不能發動仍要看其他條件。`,
		rule ? rule_line(rule.id) : null,
	].filter(Boolean);
}

// 畫面和日誌寫實際回應的版本：設定的名稱可能早就被供應者轉到別的模型。對方
// 都沒回報時才寫設定的名稱。
function shown_model(r) {
	const { select, answer } = r.model_versions ?? {};
	return [...new Set([select, answer].filter(Boolean))].join(' → ') || r.model;
}

export async function execute(interaction) {
	// ⚠️ defer 一定在任何 I/O 之前。這條路要 20-35 秒，沒 defer 必死。
	await interaction.deferReply();

	const slot = take_ask_slot(interaction.user.id, PER_USER_PER_DAY);
	if (slot.blocked) {
		await interaction.editReply(`你問得有點快（${slot.blocked}）。稍後再試。`);
		return;
	}
	const question = interaction.options.getString('question').trim();

	let r;
	try {
		r = await answer_question(question);
	}
	catch (error) {
		slot.refund();
		throw error;
	}

	// ⚠️ 守衛原本寫成 `r.error && !r.answer`，而 answer_question 在每一條
	//    錯誤路徑上都會填一句佔位的 answer（「目前無法查詢，請稍後再試。」）
	//    —— 所以這條**永遠不成立**。結果是使用者看到「查無足夠依據」加
	//    一句罐頭訊息，真正的原因（429？404？連線失敗？）連日誌都沒有。
	//    回報過來就是一句「出現錯誤」，而配額每天只有 20 次，只能靠重現去猜。
	if (r.error) {
		const refunded = slot.refund();
		console.error(`[ask] 失敗：${r.error}｜問題：${question}`);
		const note = refunded && PER_USER_PER_DAY > 0 ? '\n-# 這次不計入你今天的提問次數' : '';
		await interaction.editReply(`目前無法查詢：${r.error}${note}`);
		return;
	}

	const sources = source_lines(r);
	const related = r.refused ? related_lines(r.related) : [];
	const card_note = r.refused ? card_note_lines(r.card_note) : [];
	const head = r.refused ? '🔸 **查無足夠依據**' : '';
	// 把問題一起顯示。slash command 的參數在不同客戶端顯示方式不一，長問題
	// 還會被截斷 —— 而這種回答常常被截圖轉貼，沒有問題就看不懂在答什麼。
	const asked = `> ${clip(question, 260).split(String.fromCharCode(10)).join(' ')}`;
	const body = [
		asked,
		head,
		r.answer,
		sources.length ? `\n**出處**\n${sources.join('\n')}` : '',
		card_note.length ? `\n**卡文比對**（程式照卡文判斷，不是模型回答）\n${card_note.join('\n')}` : '',
		related.length ? `\n**檢索到的相關資料**（不一定能回答你的問題）\n${related.join('\n')}` : '',
		`-# 非官方裁定，僅供參考｜規則出自 OCG Rule，裁定出自 Konami 官方資料庫｜${shown_model(r)}`,
	].filter(Boolean).join('\n');

	const rows = [];
	// 卡文比對也是對使用者下的說法，一樣要能回報
	if (!r.refused || sources.length || card_note.length) {
		const row = new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setStyle(ButtonStyle.Link)
				.setLabel('回報這個回答有問題')
				.setURL('https://github.com/JohnHuang-0824/query-bot/issues/new'),
		);
		rows.push(row);
	}

	await interaction.editReply({ content: clip(body, 1950), components: rows });

	// ⚠️ 模型編造引用時留下痕跡。管線已經把它丟掉了，但這件事發生過本身
	//    就值得記一筆 —— 它是判斷 prompt 要不要再收緊的唯一訊號。格式不符
	//    （太多句等）另外標，免得兩種混在一起數。
	if (r.dropped?.length)
		console.warn(`[ask] ${r.fabricated?.length ? '模型編造引用' : '引用格式不符'} ${JSON.stringify(r.dropped)}｜問題：${question}`);

	// 第一段抽到的卡名在索引裡找不到：回答照給，只是沒有那張卡的卡文與裁定。
	// 這是補別名（alias-seed.json）的唯一線索，不記就永遠不知道使用者用了什麼說法。
	if (r.unresolved?.length)
		console.warn(`[ask] 卡名解析不到 ${JSON.stringify(r.unresolved)}｜問題：${question}`);

	// 第一段漏抓或改寫卡名、靠問題原文比對補回來的。用來看這件事多常發生，
	// 以及有沒有補錯卡。
	if (r.recovered?.length)
		console.warn(`[ask] 從問題比對補上卡片 ${JSON.stringify(r.recovered)}｜問題：${question}`);

	// 拒答也要留痕 —— 「查無足夠依據」有兩種成因（檢索沒選到 vs 依據
	// 真的不涵蓋），而使用者看到的字一模一樣。只有依據清單分得出來。
	if (r.refused)
		console.warn(`[ask] 拒答｜問題：${question}｜模型：${shown_model(r)}｜思考：${JSON.stringify(r.thought_tokens ?? {})}｜依據：${JSON.stringify(r.debug ?? {})}`);
}
