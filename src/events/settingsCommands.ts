// The owner's /model and /settings slash commands and their autocomplete (src/commands/settingsCommands.ts).
// Context menus go through interactionCreate.ts; anything else is left alone.
import { Events } from 'discord.js';
import { handleSettingsAutocomplete, handleSettingsCommand, isSettingsCommand } from '../commands/settingsCommands';
import { defineEvent } from '../eventModule';

export default defineEvent(Events.InteractionCreate, {
  async execute(interaction) {
    if (interaction.isAutocomplete()) {
      if (isSettingsCommand(interaction.commandName)) await handleSettingsAutocomplete(interaction);
      return;
    }
    if (interaction.isChatInputCommand() && isSettingsCommand(interaction.commandName)) {
      if (!interaction.inGuild()) return;
      await handleSettingsCommand(interaction);
    }
  },
});
