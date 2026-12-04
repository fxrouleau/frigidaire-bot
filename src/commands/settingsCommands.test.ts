import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatalogModel } from '../ai/modelCatalog';
import { applySettingChange } from '../ai/tools/settings';
import { clearConfigOverrides, config } from '../config';
import { logger } from '../logger';
import { BotDb, setBotDbForTesting } from '../storage/botDb';
import { createFakeAutocompleteInteraction, createFakeChatInputInteraction } from '../test-support/fakeInteraction';
import {
  handleSettingsAutocomplete,
  handleSettingsCommand,
  MODEL_COMMAND,
  SETTINGS_COMMAND,
  SETTINGS_LINES,
  type SettingsCommandDeps,
  settingsCommandPayloads,
} from './settingsCommands';

const OWNER = '500000000000000001';
const MEMBER = '500000000000000002';

function catalogModel(id: string, created: number, input = ['text', 'image'], zdr = true): CatalogModel {
  return { id, name: `Name of ${id}`, created, inputModalities: new Set(input), outputModalities: new Set(['text']), zdr };
}

const MODELS: CatalogModel[] = [
  catalogModel('deepseek/deepseek-v4.1-flash', 10),
  catalogModel('deepseek/deepseek-v4.1-flash-1017', 20),
  catalogModel('deepseek/deepseek-v4-pro', 5),
  catalogModel('z-ai/glm-5.3', 7, ['text']),
  catalogModel('closed/model', 30, ['text', 'image'], false),
  ...Array.from({ length: 40 }, (_, i) => catalogModel(`bulk/model-${i}`, 1)),
];

function deps(models: CatalogModel[] | null = MODELS): SettingsCommandDeps {
  return {
    isOwner: async (_client, userId) => userId === OWNER,
    catalog: { listModels: async () => models ?? undefined },
    apply: applySettingChange,
  };
}

beforeEach(() => {
  setBotDbForTesting(new BotDb(':memory:'));
  vi.stubEnv('CHAT_MODEL', '');
  vi.stubEnv('LEARNER_MODEL', '');
  vi.spyOn(logger, 'info').mockImplementation(() => {});
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  clearConfigOverrides();
  setBotDbForTesting(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('registration payloads', () => {
  it('registers /model and /settings hidden from non-admins, with autocomplete on the value boxes', () => {
    const [model, settings] = settingsCommandPayloads();
    expect(model.name).toBe(MODEL_COMMAND);
    expect(settings.name).toBe(SETTINGS_COMMAND);
    expect(model.default_member_permissions).toBe('0');
    expect(settings.default_member_permissions).toBe('0');
    const set = model.options?.find((o) => o.name === 'set') as unknown as { options: Array<Record<string, unknown>> };
    expect(set.options.find((o) => o.name === 'model')).toMatchObject({ autocomplete: true, required: true });
    const forOption = set.options.find((o) => o.name === 'for') as { choices: Array<{ name: string; value: string }> };
    expect(forOption.choices.map((c) => c.value)).toContain('CHAT_MODEL');
    expect(forOption.choices.every((c) => c.name.length <= 100)).toBe(true);
  });
});

describe('/model', () => {
  it('sets the chat model from a loose name, privately, and says what it picked', async () => {
    const fake = createFakeChatInputInteraction({
      commandName: MODEL_COMMAND,
      invokerId: OWNER,
      subcommand: 'set',
      strings: { model: 'deepseek 4.1' },
    });
    await handleSettingsCommand(fake.interaction, deps());
    expect(fake.responses[0]).toMatchObject({ method: 'deferReply', ephemeral: true });
    const [answer] = fake.texts();
    expect(answer).toContain('Changed CHAT_MODEL: default → deepseek/deepseek-v4.1-flash-1017 (live override)');
    expect(answer).toContain('applies from the next reply');
    expect(config.models.chat).toBe('deepseek/deepseek-v4.1-flash-1017');
  });

  it('sets another model setting, and answers an ambiguous or unusable pick without changing anything', async () => {
    const set = (model: string, setting = 'LEARNER_MODEL') => {
      const fake = createFakeChatInputInteraction({
        commandName: MODEL_COMMAND,
        invokerId: OWNER,
        subcommand: 'set',
        strings: { model, for: setting },
      });
      return handleSettingsCommand(fake.interaction, deps()).then(() => fake.texts()[0]);
    };
    expect(await set('z-ai/glm-5.3')).toContain('Changed LEARNER_MODEL');
    expect(await set('deepseek')).toMatch(/^Not changed: "deepseek" fits several models/);
    expect(await set('glm 5.3', 'CHAT_MODEL')).toMatch(/^Not changed: .*can't read images/);
    expect(await set('closed/model')).toMatch(/no zero-data-retention provider/);
    expect(config.models.learner).toBe('z-ai/glm-5.3');
  });

  it('shows and resets the model settings', async () => {
    const show = createFakeChatInputInteraction({ commandName: MODEL_COMMAND, invokerId: OWNER, subcommand: 'show' });
    await handleSettingsCommand(show.interaction, deps());
    expect(show.texts()[0]).toContain('`CHAT_MODEL` = default');

    vi.stubEnv('LEARNER_MODEL', 'env/model');
    await applySettingChange({ name: 'LEARNER_MODEL', value: 'z-ai/glm-5.3', requester: { id: OWNER, name: 'O' }, catalog: deps().catalog });
    const reset = createFakeChatInputInteraction({
      commandName: MODEL_COMMAND,
      invokerId: OWNER,
      subcommand: 'reset',
      strings: { for: 'LEARNER_MODEL' },
    });
    await handleSettingsCommand(reset.interaction, deps());
    expect(reset.texts()[0]).toContain('→ env/model (from .env)');
  });

  it('refuses anyone but the owner, privately', async () => {
    const fake = createFakeChatInputInteraction({
      commandName: MODEL_COMMAND,
      invokerId: MEMBER,
      subcommand: 'set',
      strings: { model: 'z-ai/glm-5.3' },
    });
    await handleSettingsCommand(fake.interaction, deps());
    expect(fake.texts()).toEqual([SETTINGS_LINES.notOwner]);
    expect(fake.responses.every((r) => r.ephemeral)).toBe(true);
    expect(config.models.chat).not.toBe('z-ai/glm-5.3');
  });

  it('says so when commands are switched off', async () => {
    vi.stubEnv('COMMANDS_ENABLED', 'false');
    const fake = createFakeChatInputInteraction({ commandName: MODEL_COMMAND, invokerId: OWNER, subcommand: 'show' });
    await handleSettingsCommand(fake.interaction, deps());
    expect(fake.texts()).toEqual([SETTINGS_LINES.disabled]);
  });
});

describe('/settings', () => {
  it('lists, sets and resets any live setting', async () => {
    const run = async (subcommand: string, strings: Record<string, string> = {}) => {
      const fake = createFakeChatInputInteraction({ commandName: SETTINGS_COMMAND, invokerId: OWNER, subcommand, strings });
      await handleSettingsCommand(fake.interaction, deps());
      return fake.texts().join('\n');
    };
    expect(await run('list')).toContain('GATE_ENABLED = ');
    expect(await run('set', { name: 'gate_enabled', value: 'off' })).toContain('Changed GATE_ENABLED');
    expect(config.gate.enabled).toBe(false);
    expect(await run('set', { name: 'GATE_THRESHOLD', value: '7' })).toMatch(/^Not changed/);
    expect(await run('reset', { name: 'GATE_ENABLED' })).toContain('→ default');
    expect(config.gate.enabled).toBe(true);
  });
});

describe('autocomplete', () => {
  const complete = async (
    opts: { commandName: string; focused: string; strings: Record<string, string>; invokerId?: string },
    d = deps(),
  ) => {
    const fake = createFakeAutocompleteInteraction({ invokerId: OWNER, ...opts });
    await handleSettingsAutocomplete(fake.interaction, d);
    expect(fake.responses).toHaveLength(1);
    return fake.responses[0];
  };

  it('suggests usable models as the owner types, at most 25', async () => {
    const typed = await complete({ commandName: MODEL_COMMAND, focused: 'model', strings: { model: 'deepseek 4.1 fl' } });
    expect(typed.map((c) => c.value)).toEqual(['deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash']);
    expect(typed[0].name).toBe('deepseek/deepseek-v4.1-flash-1017 (Name of deepseek/deepseek-v4.1-flash-1017)');

    const empty = await complete({ commandName: MODEL_COMMAND, focused: 'model', strings: { model: '' } });
    expect(empty).toHaveLength(25);
    expect(empty.map((c) => c.value)).not.toContain('closed/model');
    expect(empty[0].value).toBe('deepseek/deepseek-v4.1-flash-1017');
  });

  it("filters by what the setting's model must do", async () => {
    const chat = await complete({ commandName: MODEL_COMMAND, focused: 'model', strings: { model: 'glm' } });
    expect(chat).toEqual([]);
    const learner = await complete({
      commandName: MODEL_COMMAND,
      focused: 'model',
      strings: { model: 'glm', for: 'LEARNER_MODEL' },
    });
    expect(learner.map((c) => c.value)).toEqual(['z-ai/glm-5.3']);
  });

  it('completes the last entry of a model list', async () => {
    const choices = await complete({
      commandName: SETTINGS_COMMAND,
      focused: 'value',
      strings: { name: 'CHAT_FALLBACK_MODELS', value: 'deepseek/deepseek-v4-pro, deepseek 4.1' },
    });
    expect(choices[0].value).toBe('deepseek/deepseek-v4-pro,deepseek/deepseek-v4.1-flash-1017');
  });

  it("suggests setting names and each setting's values", async () => {
    const names = await complete({ commandName: SETTINGS_COMMAND, focused: 'name', strings: { name: 'gate' } });
    expect(names.map((c) => c.value)).toContain('GATE_ENABLED');
    const bool = await complete({ commandName: SETTINGS_COMMAND, focused: 'value', strings: { name: 'GATE_ENABLED', value: '' } });
    expect(bool.map((c) => c.value)).toEqual(['true', 'false']);
    const mode = await complete({ commandName: SETTINGS_COMMAND, focused: 'value', strings: { name: 'AUTO_REACT_MODE', value: 'sh' } });
    expect(mode.map((c) => c.value)).toEqual(['shadow']);
    const number = await complete({ commandName: SETTINGS_COMMAND, focused: 'value', strings: { name: 'GATE_THRESHOLD', value: '0.8' } });
    expect(number).toEqual([{ name: '0.8 (number 0..1)', value: '0.8' }]);
  });

  it('suggests nothing to anyone else, or when the model list is unreachable', async () => {
    expect(
      await complete({ commandName: MODEL_COMMAND, focused: 'model', strings: { model: 'deep' }, invokerId: MEMBER }),
    ).toEqual([]);
    expect(await complete({ commandName: MODEL_COMMAND, focused: 'model', strings: { model: 'deep' } }, deps(null))).toEqual([]);
  });

  it('never throws when the answer comes too late', async () => {
    const fake = createFakeAutocompleteInteraction({
      commandName: MODEL_COMMAND,
      invokerId: OWNER,
      focused: 'model',
      strings: { model: '' },
      failRespond: Object.assign(new Error('Unknown interaction'), { code: 10062 }),
    });
    await expect(handleSettingsAutocomplete(fake.interaction, deps())).resolves.toBeUndefined();
  });
});
