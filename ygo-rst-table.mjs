/**
 * reStructuredText 的格線表與代號（substitution）→ 純文字。
 *
 * 規則文件裡的表格是用 +---+ 畫的，格子裡只放 |代號|，文字另外定義在表格
 * 後面。原樣送進模型的話是一大片框線和代號：「伤害步骤」一節將近一半是這種
 * 東西，模型還引用過其中一行代號定義（2026-11-30 實測）。這裡把代號換回
 * 文字、表格改成一筆一行，每個值前面帶欄名。
 *
 * 只動版面，不改寫內容：每個格子的文字都會原樣出現在結果裡。
 */

const DEFINITION = /^[ \t]*\.\. \|([^|\n]+)\| replace::[ \t]*(.*?)[ \t]*$/;
const TABLE_TOP = /^([ \t]*)\+-[-+]*\+[ \t]*$/;

/**
 * 找出格線表裡的每一格。跨欄、跨列的格子算一格。
 * ⚠️ 靠字元位置對齊，格子內容只能是半形字元（原始檔用代號正是為了這個）。
 *
 * @param {string[]} grid 去掉縮排的表格各行
 * @returns {{top:number,left:number,bottom:number,right:number,text:string}[]}
 */
export function grid_cells(grid) {
	const at = (r, c) => grid[r]?.[c] ?? ' ';
	// 右上角與右邊線確定之後，下邊線和左邊線也要圍得起來
	const closes = (top, left, bottom, right) => {
		if (at(bottom, left) !== '+')
			return false;
		for (let c = left + 1; c < right; c++) {
			if (!'-=+'.includes(at(bottom, c)))
				return false;
		}
		for (let r = top + 1; r < bottom; r++) {
			if (!'|+'.includes(at(r, left)))
				return false;
		}
		return true;
	};
	// 以 (top,left) 為左上角的最小格子
	const find = (top, left) => {
		for (let right = left + 1; right < grid[top].length; right++) {
			if (!'-=+'.includes(at(top, right)))
				return null;
			if (at(top, right) !== '+')
				continue;
			for (let bottom = top + 1; bottom < grid.length && '|+'.includes(at(bottom, right)); bottom++) {
				if (at(bottom, right) === '+' && closes(top, left, bottom, right))
					return { top, left, bottom, right };
			}
		}
		return null;
	};

	const cells = [];
	for (let top = 0; top < grid.length; top++) {
		for (let left = 0; left < grid[top].length; left++) {
			const box = at(top, left) === '+' ? find(top, left) : null;
			if (!box)
				continue;
			const text = grid.slice(box.top + 1, box.bottom)
				.map(l => l.slice(box.left + 1, box.right).trim()).filter(Boolean).join(' ');
			cells.push({ ...box, text });
		}
	}
	return cells;
}

/**
 * 表格 → 文字。按第一欄分組：組內只佔一列的值一列一行，跨好幾列的值在每個
 * 蓋到它的組各列一次 —— 少列的話，讀起來會像只適用於其中一列。
 *
 * @param {string[]} grid
 * @returns {string[]} 認不出格子時回空陣列
 */
export function render_grid(grid) {
	const cells = grid_cells(grid).filter(c => c.text);
	// 用 = 畫的線以上是表頭
	const header_line = grid.findIndex(l => l.includes('='));
	const head = cells.filter(c => c.bottom <= header_line);
	const body = cells.filter(c => !head.includes(c));

	const show = c => {
		const names = head.filter(h => h.left < c.right && h.right > c.left)
			.sort((a, b) => a.top - b.top || a.left - b.left).map(h => h.text);
		const label = [...new Set(names)].join('／');
		return label ? `${label}：${c.text}` : c.text;
	};
	const edges = [...new Set(body.flatMap(c => [c.top, c.bottom]))].sort((a, b) => a - b);
	const one_row = c => !edges.some(e => e > c.top && e < c.bottom);
	const by_place = (a, b) => a.left - b.left || a.top - b.top;

	const out = [];
	for (const group of body.filter(c => c.left === 0).sort((a, b) => a.top - b.top)) {
		out.push(`【${show(group)}】`);
		const inside = body.filter(c => c.left > 0 && c.top < group.bottom && c.bottom > group.top);
		const own = inside.filter(c => one_row(c) && c.top >= group.top && c.bottom <= group.bottom);
		for (const top of [...new Set(own.map(c => c.top))].sort((a, b) => a - b))
			out.push(own.filter(c => c.top === top).sort(by_place).map(show).join('｜'));
		out.push(...inside.filter(c => !own.includes(c)).sort(by_place).map(show));
		out.push('');
	}
	return out;
}

/**
 * 整份 .rst 的前處理。代號是整份檔案共用的，所以要在切章節之前做。
 *
 * @param {string} text
 * @returns {string}
 */
export function flatten_rst(text) {
	const lines = text.split('\n');
	const defs = new Map();
	for (const l of lines) {
		const m = DEFINITION.exec(l);
		if (m)
			defs.set(m[1], m[2]);
	}

	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		// 定義用過就丟掉；tabularcolumns 是排版成 PDF 用的欄寬
		if (DEFINITION.test(line) || /^[ \t]*\.\. tabularcolumns::/.test(line))
			continue;
		const title = /^[ \t]*\.\. table::[ \t]*(.*)$/.exec(line);
		if (title) {
			out.push(title[1]);
			while (/^[ \t]+:[\w-]+:/.test(lines[i + 1] ?? ''))
				i++;
			continue;
		}
		const top = TABLE_TOP.exec(line);
		if (top) {
			const indent = top[1];
			const grid = [];
			while (lines[i]?.startsWith(indent) && '+|'.includes(lines[i][indent.length] || ' ')) {
				grid.push(lines[i].slice(indent.length).trimEnd());
				i++;
			}
			i--;
			const rendered = render_grid(grid);
			// 認不出來就原樣留著，不能把內容弄丟
			out.push(...(rendered.length ? rendered : grid));
			continue;
		}
		out.push(line);
	}
	return out.join('\n').replace(/\|([^|\s][^|\n]*?)\|/g, (m, name) => defs.get(name) ?? m);
}
