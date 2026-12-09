/**
 * 指令註冊到哪些伺服器 —— 不連 Discord（REST.put 換成假的）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { REST, Routes } from 'discord.js';

// deploy-commands.js 一載入就讀設定，所以要先給值再 import。
Object.assign(process.env, { CLIENT_ID: '100', GUILD_ID: ' 201, 202 ,', TOKEN: 'test-token' });
const { deploy_command } = await import('../deploy-commands.js');

const command = (name, extra = {}) => ({ data: { toJSON: () => ({ name }) }, ...extra });
const COMMANDS = [
	command('card'),
	command('ask', { experimental: true }),
	command('off', { disabled: true, experimental: true }),
];

const GLOBAL = Routes.applicationCommands('100');
const guild = id => Routes.applicationGuildCommands('100', id);

/** 跑一次註冊，回傳每次請求的 [路徑, 指令名稱]。fail 裡的路徑會丟錯。 */
async function run(t, fail = []) {
	const calls = [];
	t.mock.method(console, 'log', () => {});
	t.mock.method(console, 'error', () => {});
	t.mock.method(REST.prototype, 'put', async (route, { body }) => {
		calls.push([route, body.map(c => c.name)]);
		if (fail.includes(route))
			throw new Error('Missing Access');
		return body;
	});
	await deploy_command(COMMANDS);
	return calls;
}

test('GUILD_ID 列出的每個伺服器都拿到 experimental 指令，全域只有一般指令', async t => {
	assert.deepEqual(await run(t), [
		[GLOBAL, ['card']],
		[guild('201'), ['ask']],
		[guild('202'), ['ask']],
	]);
});

test('一個伺服器註冊失敗，後面的照樣註冊', async t => {
	const calls = await run(t, [guild('201')]);
	assert.deepEqual(calls.map(c => c[0]), [GLOBAL, guild('201'), guild('202')]);
});
