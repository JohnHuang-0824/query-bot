/**
 * 同一題、同一批依據，比較兩個版本的作答（第二段）。在**開發機上**跑，會自己
 * 啟動開發容器。兩種比法：
 *
 *   比作答程式（ygo-answer.mjs 的兩個版本）：
 *   node eval/ab.mjs --new=ask-card-type --case=rules-007 \
 *     --sections=21,95,98,111,158,160 --cards=エンディミオン皇国,サイクロン --dry
 *
 *   比規則匯入（同一份原始檔，兩個版本的解析各建一份語料；不動本機語料）：
 *   node eval/ab.mjs --corpus=<原始檔的 docs 目錄> --new=rules-table-cleanup \
 *     --case=rules-012 --sections=76,132,138,235,236,243 --cards=... --dry
 *
 *   --new=      要比較的版本（分支或 commit）
 *   --old=      對照版本，預設 master
 *   --corpus=   給了就是比規則匯入。目錄是規則文件解開後的 docs/（裡面是 .rst）
 *   --case=     rules-cases.json 的題號
 *   --sections= 固定送進第二段的規則章節編號（跳過第一段）
 *   --cards=    固定的卡名，逗號分隔
 *   --runs=     兩邊各跑幾次，預設 5
 *   --dry       用假模型走一遍，不花額度、不寫結果檔。花額度之前先跑這個。
 *               --dry=error、--dry=quota、--dry=overload 模擬一般失敗、每日額度
 *               用完、模型過載（後兩種會停整輪）。
 *
 * 第一段跳過，所以一次作答只呼叫一次模型，總共 runs × 2 次。兩邊交替跑，
 * 每輪還交換先後，免得時段因素全落在同一邊。同一份提示詞本來就有時過有時
 * 不過，所以要兩邊一起跑、看次數，單次結果不能下結論。
 *
 * ⚠️ 一次只能比一種差異。分支還改了別的檔案（測試除外）會直接拒絕。
 * ⚠️ 章節編號會隨規則語料改版而移動，跑之前看一下印出的章節名稱。
 * ⚠️ 會載入卡表，不要跟 bot、測試、評測同時跑。
 *
 * 結果存在 db/eval-runs/ab/（不進版控；rescore.mjs 不會讀子目錄）。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const AB_DIR = new URL('../db/eval-runs/ab/', import.meta.url);
const SIDES = ['old', 'new'];
// 暫時放在 AB_DIR 的副本，跑完刪掉
const copy_of = side => new URL(`ygo-answer.${side}.mjs`, AB_DIR);
const reader_of = side => new URL(`rules-read.${side}.mjs`, AB_DIR);
const parser_of = side => new URL(`parser.${side}.mjs`, AB_DIR);
const table_of = side => new URL(`rst-table.${side}.mjs`, AB_DIR);
const corpus_of = side => new URL(`corpus.${side}.db`, AB_DIR);
const PARSER_FILES = ['ygo-rules.mjs', 'ygo-rst-table.mjs'];

const args = Object.fromEntries(process.argv.slice(2).map(a => {
	const [key, ...value] = a.replace(/^--/, '').split('=');
	return [key, value.length ? value.join('=') : true];
}));
const list = name => String(args[name] ?? '').split(',').map(s => s.trim()).filter(Boolean);
const runs = Number(args.runs ?? 5);

function stop(message) {
	console.error(message);
	process.exit(2);
}

const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' });

/** 副本放在 db/eval-runs/ab/，匯入路徑改指回根目錄的模組（local 裡的另外指定） */
function relocate(source, local = {}) {
	const out = source.replace(/(from\s+)'\.\/([^']+)'/g,
		(m, from, file) => `${from}'${local[file] ?? `../../../${file}`}'`);
	// 丟例外而不是 stop()：要讓 finally 清掉副本
	if (/from\s+'\.\/ygo-/.test(out))
		throw new Error('匯入路徑沒改乾淨');
	return out;
}

/** 比作答程式：兩邊各用自己版本的 ygo-answer.mjs，其他模組共用工作目錄。 */
function prepare_code(ref) {
	for (const side of SIDES)
		writeFileSync(copy_of(side), relocate(git('show', `${ref[side]}:ygo-answer.mjs`)));
}

// 在開發機上跑：用指定的解析程式把原始檔建成一份語料
const BUILD = `
const [parser, docs] = process.argv.slice(1);
const { readFileSync, readdirSync, statSync } = await import('node:fs');
const { join } = await import('node:path');
const { pathToFileURL } = await import('node:url');
const { parse_rst, import_sections } = await import(pathToFileURL(parser));
const walk = (dir, out = []) => {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (name.endsWith('.rst')) out.push(p);
	}
	return out;
};
const sections = walk(docs).flatMap(f => parse_rst(readFileSync(f, 'utf8'), f.slice(docs.length + 1).replaceAll('\\\\', '/')));
const state = import_sections(sections, { force: true });
console.log(state.sections + ' 節／' + state.chars + ' 字');
`;

/** 比規則匯入：作答程式兩邊相同，各讀一份用自己版本解析出來的語料。 */
function prepare_corpus(ref, docs) {
	for (const side of SIDES) {
		const files = git('ls-tree', '--name-only', ref[side], ...PARSER_FILES).split('\n').filter(Boolean);
		writeFileSync(parser_of(side), relocate(git('show', `${ref[side]}:ygo-rules.mjs`),
			{ 'ygo-rst-table.mjs': `./rst-table.${side}.mjs` }));
		if (files.includes('ygo-rst-table.mjs'))
			writeFileSync(table_of(side), relocate(git('show', `${ref[side]}:ygo-rst-table.mjs`)));
		rmSync(corpus_of(side), { force: true });
		const built = execFileSync(process.execPath, ['--input-type=module', '-e', BUILD, fileURLToPath(parser_of(side)), docs],
			{ encoding: 'utf8', env: { ...process.env, YGO_RULES_DB: fileURLToPath(corpus_of(side)) } });
		console.log(`${side} 語料：${built.trim()}`);

		// 讀語料用工作目錄的 ygo-rules.mjs，只把資料庫位置換成剛建好的那份
		const reader = readFileSync(new URL('../ygo-rules.mjs', import.meta.url), 'utf8')
			.replace(/^const DB_PATH = .*$/m, `const DB_PATH = new URL('./corpus.${side}.db', import.meta.url).pathname;`);
		if (!reader.includes(`corpus.${side}.db`))
			throw new Error('ygo-rules.mjs 裡找不到 DB_PATH，沒辦法換語料');
		writeFileSync(reader_of(side), relocate(reader));
		writeFileSync(copy_of(side), relocate(readFileSync(new URL('../ygo-answer.mjs', import.meta.url), 'utf8'),
			{ 'ygo-rules.mjs': `./rules-read.${side}.mjs` }));
	}
}

/** 開發機這一側：準備兩邊的副本，再到容器裡跑。 */
function host() {
	if (typeof args.new !== 'string' || typeof args.case !== 'string' || !list('sections').length)
		stop('要給 --new=、--case=、--sections=（說明見檔頭）');
	const docs = typeof args.corpus === 'string' ? resolve(args.corpus) : null;
	if (docs && !existsSync(docs))
		stop(`找不到原始檔目錄：${docs}`);

	const ref = { old: typeof args.old === 'string' ? args.old : 'master', new: args.new };
	const base = git('merge-base', ref.old, ref.new).trim();
	const changed = side => git('diff', '--name-only', base, ref[side]).split('\n').filter(Boolean);
	const compared = docs ? PARSER_FILES : ['ygo-answer.mjs'];
	const others = changed('new').filter(f => !compared.includes(f) && !f.startsWith('test/'));
	if (others.length)
		stop(`${ref.new} 還改了別的檔案，這個比較不出來：${others.join('、')}`);
	if (changed('old').some(f => compared.includes(f)))
		stop(`${ref.old} 在分岔之後也改過 ${compared.join('、')}，先把 ${ref.new} 接到它後面再比`);

	const hashes = SIDES.map(side => git('rev-parse', '--short', ref[side]).trim());
	if (hashes[0] === hashes[1])
		stop('兩邊是同一個版本');

	mkdirSync(AB_DIR, { recursive: true });
	let status;
	try {
		console.log(`old = ${ref.old}（${hashes[0]}）  new = ${ref.new}（${hashes[1]}）${docs ? '  比規則匯入' : ''}`);
		if (docs)
			prepare_corpus(ref, docs);
		else
			prepare_code(ref);
		status = spawnSync('docker', ['compose', '-f', 'docker-compose.dev.yml', 'run', '--rm', '--no-deps', '-T',
			'-e', 'GEMINI_RPM=5', 'bot', 'node', 'eval/ab.mjs', ...process.argv.slice(2).filter(a => !a.startsWith('--corpus=')),
			...(docs ? ['--corpus'] : []), '--inside', `--hashes=${hashes.join(',')}`], { cwd: ROOT, stdio: 'inherit' }).status ?? 1;
	}
	finally {
		for (const side of SIDES) {
			for (const of of [copy_of, reader_of, parser_of, table_of, corpus_of])
				rmSync(of(side), { force: true });
		}
	}
	process.exit(status);
}

/** 容器這一側。 */
async function inside() {
	if (process.env.ASK_RELEVANCE_CHECK === '1')
		stop('ASK_RELEVANCE_CHECK 開著會多一次呼叫、混進另一個變因，先關掉');
	const { cases } = JSON.parse(readFileSync(new URL('./rules-cases.json', import.meta.url), 'utf8'));
	const c = cases.find(x => x.id === args.case);
	if (!c)
		stop(`rules-cases.json 沒有 ${args.case}`);

	const version = {};
	const rules = {};
	for (const side of SIDES) {
		version[side] = await import(copy_of(side).href);
		rules[side] = await import(args.corpus ? reader_of(side).href : new URL('../ygo-rules.mjs', import.meta.url).href);
	}
	const { generate } = await import('../ygo-llm.mjs');
	const { score_answer } = await import('./score.mjs');
	const { halt_reason } = await import('./halt.mjs');

	const sections = list('sections').map(Number);
	const missing = sections.filter(id => SIDES.some(side => !rules[side].get_section(id)));
	if (missing.length)
		stop(`沒有這些章節：${missing.join(',')}`);
	const moved = sections.filter(id => rules.old.get_section(id).path !== rules.new.get_section(id).path);
	if (moved.length)
		stop(`這些編號在兩份語料裡是不同章節：${moved.join(',')}`);
	console.log(`${c.id}：${c.question}`);
	console.log(`固定章節：${sections.map(id => {
		const [a, b] = SIDES.map(side => rules[side].get_section(id));
		return `${id} ${a.path}${a.chars === b.chars ? '' : `（${a.chars}→${b.chars} 字）`}`;
	}).join('｜')}`);
	console.log(`固定卡名：${list('cards').join('、') || '無'}  各跑 ${runs} 次${args.dry ? '（假模型，不花額度）' : `（共 ${runs * 2} 次呼叫）`}\n`);

	// 假模型只用來確認流程走得通：兩邊都回同一份引用規則的答案
	const failure = { error: '模擬的呼叫失敗', quota: '節流：每日上限（模擬）', overload: 'HTTP 503：模擬' }[args.dry];
	const fake = failure
		? { error: failure }
		: { text: JSON.stringify({ refused: false, answer: '不能適用，尚未適用。', cites: [{ type: 'rule', id: sections[0], sents: [`R${sections[0]}-1`] }] }) };
	const settings = {
		case: c.id, compare: args.corpus ? '規則匯入' : '作答程式', sections, cards: list('cards'),
		hashes: list('hashes'), gemini_model: process.env.GEMINI_MODEL || null,
	};
	const file = new URL(`${c.id}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, AB_DIR);
	const results = [];
	const prompts = {};
	// 每日配額用完或模型過載就停（見 halt.mjs）
	let halted = null;

	for (let run = 1; run <= runs && !halted; run++) {
		// 單數輪 old 先、雙數輪 new 先
		for (const side of run % 2 ? SIDES : [...SIDES].reverse()) {
			// 在這裡記版本與思考用量：被比較的舊版程式不一定會回傳
			let model_version, thought_tokens;
			const r = await version[side].answer_question(c.question, {
				allow_fetch: false, wait_for_slot: true, force_sections: sections, force_cards: list('cards'),
				gen_fn: async (prompt, opts) => {
					prompts[side] = prompt;
					const res = args.dry ? fake : await generate(prompt, opts);
					model_version = res.model_version;
					thought_tokens = res.thought_tokens;
					return res;
				},
			});
			const record = { run, side, prompt_chars: prompts[side]?.length, rulings_sent: r.debug?.rulings, model_version, thought_tokens, ...(r.error ? { error: r.error } : {}) };
			if (r.error) {
				record.outcome = '呼叫失敗';
				halted = halt_reason(r.error);
			}
			else {
				const rule_paths = r.rule_ids.map(id => rules[side].get_section(id)?.path ?? '');
				const bad = score_answer(c, r, rule_paths);
				Object.assign(record, {
					outcome: !bad.length ? '通過' : r.refused ? '拒答' : '沒通過',
					bad, answer: r.answer, refused: r.refused, reason: r.reason,
					rule_ids: r.rule_ids, ruling_fids: r.ruling_fids, quotes: r.quotes, dropped: r.dropped,
					fabricated: r.fabricated, raw_answer: r.raw_answer,
				});
			}
			results.push(record);
			if (!args.dry)
				writeFileSync(file, JSON.stringify({ settings, results }, null, '\t'));
			console.log(`第 ${run} 輪 ${side}（提示詞 ${record.prompt_chars ?? '—'} 字${thought_tokens === undefined ? '' : `、思考 ${thought_tokens} token`}）：${record.outcome}${r.error ? `  ${r.error}` : ''}`);
			if (!r.error) {
				console.log(`  ${r.answer.replace(/\s+/g, ' ')}`);
				if (r.raw_answer)
					console.log(`  被作廢的原始回答  ${r.raw_answer.replace(/\s+/g, ' ')}`);
				console.log(`  引用 規則[${r.rule_ids.join(',') || '無'}] 裁定[${r.ruling_fids.join(',') || '無'}]${record.outcome === '沒通過' ? `  ${record.bad.join('；')}` : ''}`);
			}
			if (halted)
				break;
		}
	}

	const versions = new Set(results.map(x => x.model_version).filter(Boolean));
	if (versions.size)
		console.log(`\n模型回報的版本：${[...versions].join('、')}${versions.size > 1 ? '  ⚠️ 中途換了版本' : ''}`);
	const evidence = new Set(results.map(x => x.rulings_sent?.join(',') || '無'));
	console.log(`\n送出的裁定：${[...evidence].join('／')}${evidence.size > 1 ? '  ⚠️ 兩次之間不一樣' : ''}`);
	for (const side of SIDES) {
		const mine = results.filter(x => x.side === side);
		const counts = ['通過', '拒答', '沒通過', '呼叫失敗'].map(o => `${o} ${mine.filter(x => x.outcome === o).length}`);
		console.log(`${side}：${counts.join('、')}`);
	}
	// 副本或語料拿錯的話整個比較就沒意義了，直接比送出去的提示詞
	if (prompts.old !== undefined && prompts.old === prompts.new)
		console.log('⚠️ 兩邊送出的提示詞一模一樣 —— 要比的差異沒有進到這一題，結果只是模型的隨機性');
	if (halted)
		console.log(`⚠️ ${halted}，沒跑完。兩邊次數可能不一樣，比較時要看清楚。`);
	console.log(args.dry ? '假跑，沒有寫結果檔' : `存在 db/eval-runs/ab/${file.pathname.split('/').pop()}`);
	process.exit(0);
}

if (args.inside)
	await inside();
else
	host();
