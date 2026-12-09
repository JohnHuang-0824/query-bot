import { REST, Routes } from 'discord.js';

const clientId = process.env.CLIENT_ID;
// GUILD_ID 可以填多個，用逗號分開；experimental 指令會註冊到每一個。
const guildIds = (process.env.GUILD_ID ?? '').split(',').map(id => id.trim()).filter(Boolean);
const token = process.env.TOKEN;

// Construct and prepare an instance of the REST module
const rest = new REST({ version: '10' }).setToken(token);

export async function deploy_command(commands) {
	// Grab the SlashCommandBuilder#toJSON() output of each command's data for deployment
	const public_commands = [];
	const test_commands = [];
	for (const command of commands) {
		if(command.disabled) {
			continue;
		}
		if (command.experimental) {
			test_commands.push(command.data.toJSON());
			continue;
		}
		public_commands.push(command.data.toJSON());
	}
	try {
		console.log(`Started refreshing ${public_commands.length} application (/) commands.`);

		// The put method is used to fully refresh all commands in the guild with the current set
		const data = await rest.put(
			Routes.applicationCommands(clientId),
			{ body: public_commands },
		);

		console.log(`Successfully reloaded ${data.length} application (/) commands.`);
	} catch (error) {
		// And of course, make sure you catch and log any errors!
		console.error(error);
	}
	if (!guildIds.length) {
		console.error('GUILD_ID is empty; test commands were not registered.');
	}
	// 一個伺服器失敗（例如 bot 還沒加進去）不能擋住其他的。
	for (const guildId of guildIds) {
		try {
			console.log(`Started refreshing ${test_commands.length} test commands in ${guildId}.`);

			const data = await rest.put(
				Routes.applicationGuildCommands(clientId, guildId),
				{ body: test_commands },
			);

			console.log(`Successfully reloaded ${data.length} test commands in ${guildId}.`);
		} catch (error) {
			console.error(error);
		}
	}
}
