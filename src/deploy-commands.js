const { REST, Routes } = require('discord.js');
const config = require('./config');
const { commandsJSON } = require('./commands');

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(config.discord.token);

  if (config.discord.guildId) {
    await rest.put(
      Routes.applicationGuildCommands(config.discord.clientId, config.discord.guildId),
      { body: commandsJSON }
    );
    console.log(`Slash commands registered for guild ${config.discord.guildId}`);
  } else {
    await rest.put(Routes.applicationCommands(config.discord.clientId), {
      body: commandsJSON,
    });
    console.log('Global slash commands registered');
  }
}

if (require.main === module) {
  registerCommands().catch((err) => {
    console.error('Failed to register commands:', err);
    process.exit(1);
  });
}

module.exports = { registerCommands };
