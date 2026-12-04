// The owner's slash commands for live settings (src/runtimeSettings.ts), next to asking in chat:
//
//   /model set model:<autocomplete> [for:<model setting>]   pick a model (default: CHAT_MODEL)
//   /model show                                             every model setting's current value
//   /model reset for:<model setting>                        back to the .env value
//   /settings list | set name:<…> value:<…> | reset name:<…> any live setting
//
// The model box autocompletes from OpenRouter's model list (ModelCatalog.listModels(), refreshed daily),
// filtered to models with a zero-data-retention provider that can do the setting's job, matched word by
// word as the owner types (src/ai/modelResolver.ts); Discord shows at most 25 suggestions. Text that was
// typed and not picked is resolved like a chat request ("deepseek 4.1" → the newest dated version, an
// ambiguous name answered with the candidates). A setting's value box suggests its allowed values.
//
// Owner only: the commands are registered hidden from members without Administrator (default member
// permissions "0"; a server admin can grant them to others under Server Settings → Integrations), and
// every use re-checks isBotOwner, failing closed. Autocomplete suggests nothing to anyone else. Every
// answer is ephemeral; a change posts the same report-channel line as a chat change (applySettingChange).
import {
  type ApplicationCommandOptionChoiceData,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  SlashCommandBuilder,
} from 'discord.js';
import type { CatalogModel } from '../ai/modelCatalog';
import { getModelCatalog } from '../ai/modelCatalog';
import { describeModel, searchModels } from '../ai/modelResolver';
import { applySettingChange, type SettingChangeRequest } from '../ai/tools/settings';
import { isBotOwner } from '../botOwner';
import { config } from '../config';
import { logger } from '../logger';
import {
  describeCurrent,
  listSettings,
  MODEL_SETTINGS,
  type ModelLister,
  modelNeedsFor,
  RUNTIME_SETTINGS,
} from '../runtimeSettings';
import { ownerWithin } from './notesViewer';
import { answerPrivately, deferPrivately, failPrivately, LINES } from './respond';

export const MODEL_COMMAND = 'model';
export const SETTINGS_COMMAND = 'settings';

const MAX_CHOICES = 25;
const CHOICE_LIMIT = 100;
// Autocomplete must answer within Discord's 3 s: the owner check and the model list each get a slice of it.
const AUTOCOMPLETE_OWNER_MS = 1000;
const AUTOCOMPLETE_LIST_MS = 1500;

export const SETTINGS_LINES = {
  notOwner: "nah, that's the owner's dial",
  disabled: LINES.disabled.replace('right-click', 'slash'),
} as const;

export type SettingsCommandDeps = {
  isOwner: (client: Client, userId: string) => Promise<boolean>;
  catalog: ModelLister;
  apply: (request: SettingChangeRequest) => ReturnType<typeof applySettingChange>;
};

export function defaultSettingsCommandDeps(): SettingsCommandDeps {
  return { isOwner: isBotOwner, catalog: getModelCatalog(), apply: applySettingChange };
}

function clip(text: string, max = CHOICE_LIMIT): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function settingChoice(name: string): { name: string; value: string } {
  return { name: clip(`${name} · ${RUNTIME_SETTINGS[name].description}`), value: name };
}

// ---- Registration payloads ----

export function settingsCommandPayloads(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  const modelChoices = MODEL_SETTINGS.map(settingChoice);
  const model = new SlashCommandBuilder()
    .setName(MODEL_COMMAND)
    .setDescription('Change which AI model the bot uses (owner only)')
    .setDefaultMemberPermissions(0)
    .addSubcommand((sub) =>
      sub
        .setName('set')
        .setDescription('Pick a model; type to search OpenRouter (zero-data-retention models only)')
        .addStringOption((o) =>
          o.setName('model').setDescription('Model name or id').setRequired(true).setAutocomplete(true),
        )
        .addStringOption((o) =>
          o
            .setName('for')
            .setDescription('Which model setting (default: the chat model)')
            .addChoices(...modelChoices),
        ),
    )
    .addSubcommand((sub) => sub.setName('show').setDescription('Show every model setting'))
    .addSubcommand((sub) =>
      sub
        .setName('reset')
        .setDescription('Go back to the .env model')
        .addStringOption((o) =>
          o
            .setName('for')
            .setDescription('Which model setting')
            .setRequired(true)
            .addChoices(...modelChoices),
        ),
    );

  const settings = new SlashCommandBuilder()
    .setName(SETTINGS_COMMAND)
    .setDescription("View or change the bot's live settings (owner only)")
    .setDefaultMemberPermissions(0)
    .addSubcommand((sub) => sub.setName('list').setDescription('Every live setting and its value'))
    .addSubcommand((sub) =>
      sub
        .setName('set')
        .setDescription('Change a setting right now')
        .addStringOption((o) => o.setName('name').setDescription('Setting').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('value').setDescription('New value').setRequired(true).setAutocomplete(true)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('reset')
        .setDescription('Go back to the .env value')
        .addStringOption((o) => o.setName('name').setDescription('Setting').setRequired(true).setAutocomplete(true)),
    );

  return [model.toJSON(), settings.toJSON()];
}

export function isSettingsCommand(commandName: string): boolean {
  return commandName === MODEL_COMMAND || commandName === SETTINGS_COMMAND;
}

// ---- Running a command ----

function requesterOf(interaction: ChatInputCommandInteraction): { id: string; name: string } {
  const member = interaction.member;
  const displayName =
    member && 'displayName' in member && typeof member.displayName === 'string'
      ? member.displayName
      : interaction.user.username;
  return { id: interaction.user.id, name: displayName };
}

function modelLines(): string {
  return ['Model settings:', ...MODEL_SETTINGS.map((name) => `\`${name}\` = ${describeCurrent(name)}`)].join('\n');
}

/** Runs /model or /settings. Never throws. */
export async function handleSettingsCommand(
  interaction: ChatInputCommandInteraction,
  deps: SettingsCommandDeps = defaultSettingsCommandDeps(),
): Promise<void> {
  const label = `/${interaction.commandName}`;
  try {
    if (!config.commands.enabled) {
      await failPrivately(interaction, SETTINGS_LINES.disabled);
      return;
    }
    // Resolving a model can wait on OpenRouter's list: acknowledge first.
    await deferPrivately(interaction);
    if (!(await deps.isOwner(interaction.client, interaction.user.id))) {
      logger.info(`commands: ${interaction.user.username} tried ${label} (not the owner)`);
      await answerPrivately(interaction, SETTINGS_LINES.notOwner);
      return;
    }
    const sub = interaction.options.getSubcommand();
    logger.info(`commands: ${interaction.user.username} used ${label} ${sub}`);
    const requester = requesterOf(interaction);

    if (interaction.commandName === MODEL_COMMAND) {
      if (sub === 'show') {
        await answerPrivately(interaction, modelLines());
        return;
      }
      const name = interaction.options.getString('for') ?? 'CHAT_MODEL';
      const value = sub === 'set' ? interaction.options.getString('model', true) : undefined;
      await answerChange(interaction, deps, { client: interaction.client, name, value, requester });
      return;
    }

    if (sub === 'list') {
      await answerPrivately(
        interaction,
        ['Settings (name = current · accepts · what it does):', ...listSettings()].join('\n'),
      );
      return;
    }
    const name = interaction.options.getString('name', true).trim().toUpperCase();
    const value = sub === 'set' ? interaction.options.getString('value', true) : undefined;
    await answerChange(interaction, deps, { client: interaction.client, name, value, requester });
  } catch (error) {
    logger.warn(`commands: ${label} failed:`, error);
    await failPrivately(interaction, LINES.failed);
  }
}

async function answerChange(
  interaction: ChatInputCommandInteraction,
  deps: SettingsCommandDeps,
  request: SettingChangeRequest,
): Promise<void> {
  const result = await deps.apply({ ...request, catalog: deps.catalog });
  await answerPrivately(interaction, result.ok ? result.text : `Not changed: ${result.error}`);
}

// ---- Autocomplete ----

function modelChoices(models: CatalogModel[], prefix = ''): ApplicationCommandOptionChoiceData<string>[] {
  return models
    .filter((m) => prefix.length + m.id.length <= CHOICE_LIMIT)
    .map((m) => ({ name: clip(prefix ? `${prefix}${describeModel(m)}` : describeModel(m)), value: prefix + m.id }));
}

/** Suggestions for a model box; a csv setting completes its last entry. */
async function suggestModels(
  setting: string,
  typed: string,
  deps: SettingsCommandDeps,
): Promise<ApplicationCommandOptionChoiceData<string>[]> {
  const spec = RUNTIME_SETTINGS[setting];
  let prefix = '';
  let query = typed;
  if (spec?.kind === 'models' && typed.includes(',')) {
    const cut = typed.lastIndexOf(',');
    prefix = `${typed
      .slice(0, cut)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .join(',')},`;
    query = typed.slice(cut + 1);
  }
  const models = await deps.catalog.listModels(AUTOCOMPLETE_LIST_MS);
  if (!models) return [];
  return modelChoices(searchModels(query, models, modelNeedsFor(setting) ?? {}, MAX_CHOICES), prefix);
}

function suggestValues(setting: string, typed: string): ApplicationCommandOptionChoiceData<string>[] {
  const spec = RUNTIME_SETTINGS[setting];
  if (!spec) return [];
  const needle = typed.trim().toLowerCase();
  if (spec.kind === 'bool' || spec.kind === 'enum') {
    const values = spec.kind === 'bool' ? ['true', 'false'] : [...spec.values];
    return values.filter((v) => v.includes(needle)).map((v) => ({ name: v, value: v }));
  }
  if (spec.kind !== 'int' && spec.kind !== 'number') return [];
  // A number: echo what was typed, with what it accepts.
  const hint = `${spec.kind === 'int' ? 'whole number' : 'number'} ${spec.min}..${spec.max ?? '∞'}`;
  return needle ? [{ name: clip(`${typed.trim()} (${hint})`), value: clip(typed.trim()) }] : [];
}

function suggestSettings(typed: string): ApplicationCommandOptionChoiceData<string>[] {
  const needle = typed.trim().toLowerCase();
  return Object.keys(RUNTIME_SETTINGS)
    .filter(
      (name) => !needle || name.toLowerCase().includes(needle) || RUNTIME_SETTINGS[name].description.includes(needle),
    )
    .slice(0, MAX_CHOICES)
    .map(settingChoice);
}

/** Answers an autocomplete request for /model or /settings. Never throws; nothing for non-owners. */
export async function handleSettingsAutocomplete(
  interaction: AutocompleteInteraction,
  deps: SettingsCommandDeps = defaultSettingsCommandDeps(),
): Promise<void> {
  let choices: ApplicationCommandOptionChoiceData<string>[] = [];
  try {
    const owner = await ownerWithin(deps.isOwner(interaction.client, interaction.user.id), AUTOCOMPLETE_OWNER_MS);
    if (owner === true && config.commands.enabled) {
      const focused = interaction.options.getFocused(true);
      const typed = String(focused.value ?? '');
      if (interaction.commandName === MODEL_COMMAND && focused.name === 'model') {
        choices = await suggestModels(interaction.options.getString('for') ?? 'CHAT_MODEL', typed, deps);
      } else if (interaction.commandName === SETTINGS_COMMAND && focused.name === 'name') {
        choices = suggestSettings(typed);
      } else if (interaction.commandName === SETTINGS_COMMAND && focused.name === 'value') {
        const setting = (interaction.options.getString('name') ?? '').trim().toUpperCase();
        choices = modelNeedsFor(setting) ? await suggestModels(setting, typed, deps) : suggestValues(setting, typed);
      }
    }
  } catch (error) {
    logger.warn(`commands: autocomplete for /${interaction.commandName} failed:`, error);
  }
  try {
    await interaction.respond(choices.slice(0, MAX_CHOICES));
  } catch (error) {
    // Usually the 3 s window passed (Unknown interaction): the owner just keeps typing.
    logger.info(`commands: could not answer autocomplete for /${interaction.commandName}: ${String(error)}`);
  }
}
