// The model picker behind the live model settings: turns what the owner says or types ("DeepSeek 4.1",
// "gemini 3.5 flash", or an exact id) into one OpenRouter model id, and feeds the slash commands'
// autocomplete. Pure functions over the model list (ModelCatalog.listModels()), so they test without a network.
//
// Rules:
//   - Only models with at least one zero-data-retention endpoint are ever offered or accepted (every request
//     carrying member content is routed `zdr: true`, so anything else would only fail later), and only
//     ones that can do the job (read images for the chat model, make images for the image model, …).
//   - A loose name matches a model when every word of it is in the model's id or display name. The closest
//     matches win (fewest words of the id left over). When they are all versions of one model (the same id
//     once a trailing date like -1017 or -20260910 is dropped), the newest is taken; when they are different
//     models ("deepseek 4": v4-pro or v4-flash?), nothing is picked and the candidates go back to the owner.
//   - Variant ids (`…:free`, `…:batch`, `…:nitro`) are only taken when typed exactly.
import type { CatalogModel } from './modelCatalog';

/** What a setting's model must be able to do. */
export type ModelNeeds = { input?: readonly string[]; output?: string };

export type ModelResolution =
  | { kind: 'exact'; model: CatalogModel }
  /** A loose name resolved to one model; `versions` = how many dated versions of it matched. */
  | { kind: 'match'; model: CatalogModel; versions: number }
  /** Several different models fit equally well: ask which (newest version of each, newest first). */
  | { kind: 'ambiguous'; candidates: CatalogModel[] }
  /** Nothing usable; `excluded` = models the name does match but that can't be used, and why. */
  | { kind: 'none'; excluded: Array<{ model: CatalogModel; reason: string }> };

const MAX_CANDIDATES = 8;

// A trailing release date: -1017 (MMDD), -2507 (YYMM), -20261017, -2025-08-07, -09-2025 …
const DATE_SUFFIX = /(?:-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4}|\d{2}-\d{4}|\d{2}-\d{2}))+$/;

/** Lowercase words of an id or name: `deepseek/deepseek-v4.1-flash` → deepseek, 4.1, flash. */
export function modelTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2')
    .split(/[^a-z0-9.]+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ''))
    .filter((t) => t !== '' && t !== 'v');
}

/** The id without its variant and trailing release date: what the dated versions of one model share. */
export function modelBaseId(id: string): string {
  const colon = id.indexOf(':');
  const plain = colon > 0 ? id.slice(0, colon) : id;
  return plain.replace(DATE_SUFFIX, '');
}

/** Why a model can't serve a setting, or undefined when it can. */
export function unusableReason(model: CatalogModel, needs: ModelNeeds = {}): string | undefined {
  if (!model.zdr) return 'no zero-data-retention provider';
  for (const input of needs.input ?? []) {
    if (!model.inputModalities.has(input)) return `can't read ${input === 'image' ? 'images' : input}`;
  }
  const output = needs.output ?? 'text';
  if (model.outputModalities.size > 0 && !model.outputModalities.has(output)) {
    return output === 'image' ? "doesn't make images" : `doesn't output ${output}`;
  }
  return undefined;
}

type Scored = { model: CatalogModel; score: number; extra: number };

function isNumeric(token: string): boolean {
  return /^\d+(?:\.\d+)*$/.test(token);
}

/**
 * How well `query` names `model`: undefined unless every query word is found. `partialLast` lets the last
 * word be a prefix of any word (someone still typing in an autocomplete box).
 */
function scoreModel(queryTokens: string[], model: CatalogModel, partialLast: boolean): Scored | undefined {
  const idTokens = modelTokens(model.id);
  const haystack = new Set([...idTokens, ...modelTokens(model.name)]);
  const matched = new Set<string>();
  let score = 0;
  for (const [i, q] of queryTokens.entries()) {
    if (haystack.has(q)) {
      score += 2;
      matched.add(q);
      continue;
    }
    const prefixOk = (h: string) =>
      (partialLast && i === queryTokens.length - 1 && h.startsWith(q)) ||
      (isNumeric(q) ? h.startsWith(`${q}.`) : q.length >= 3 && h.startsWith(q));
    const hit = [...haystack].find(prefixOk);
    if (!hit) return undefined;
    score += 1;
    matched.add(hit);
  }
  // Words of the model's own name (after the vendor, before any date) that the query didn't ask for.
  const own = modelTokens(modelBaseId(model.id).split('/').slice(1).join('/'));
  const extra = own.filter((t) => !matched.has(t) && !queryTokens.includes(t)).length;
  return { model, score, extra };
}

function byNewest(a: CatalogModel, b: CatalogModel): number {
  return b.created - a.created || a.id.localeCompare(b.id);
}

function rank(a: Scored, b: Scored): number {
  return b.score - a.score || a.extra - b.extra || byNewest(a.model, b.model);
}

/** Resolves what the owner said to one usable model, or says why it can't. */
export function resolveModel(query: string, models: readonly CatalogModel[], needs: ModelNeeds = {}): ModelResolution {
  const trimmed = query.trim().replace(/^["'`]|["'`]$/g, '');
  const exact = models.find((m) => m.id.toLowerCase() === trimmed.toLowerCase());
  if (exact) {
    const reason = unusableReason(exact, needs);
    return reason ? { kind: 'none', excluded: [{ model: exact, reason }] } : { kind: 'exact', model: exact };
  }

  const queryTokens = modelTokens(trimmed);
  if (queryTokens.length === 0) return { kind: 'none', excluded: [] };

  const scored: Scored[] = [];
  const excluded: Array<{ model: CatalogModel; reason: string }> = [];
  for (const model of models) {
    if (model.id.includes(':')) continue;
    const s = scoreModel(queryTokens, model, false);
    if (!s) continue;
    const reason = unusableReason(model, needs);
    if (reason) excluded.push({ model, reason });
    else scored.push(s);
  }
  if (scored.length === 0) {
    excluded.sort((a, b) => byNewest(a.model, b.model));
    return { kind: 'none', excluded: excluded.slice(0, MAX_CANDIDATES) };
  }

  scored.sort(rank);
  const best = scored[0];
  const top = scored.filter((s) => s.score === best.score && s.extra === best.extra);
  const bases = new Map<string, CatalogModel[]>();
  for (const s of top) {
    const base = modelBaseId(s.model.id);
    bases.set(base, [...(bases.get(base) ?? []), s.model]);
  }
  if (bases.size === 1) {
    const versions = [...bases.values()][0].sort(byNewest);
    return { kind: 'match', model: versions[0], versions: versions.length };
  }
  const candidates = [...bases.values()].map((versions) => versions.sort(byNewest)[0]).sort(byNewest);
  return { kind: 'ambiguous', candidates: candidates.slice(0, MAX_CANDIDATES) };
}

/**
 * Usable models for an autocomplete box: the newest first when nothing is typed, else the best matches
 * (the last word may be half-typed), then ids that merely contain the text.
 */
export function searchModels(
  query: string,
  models: readonly CatalogModel[],
  needs: ModelNeeds = {},
  limit = 25,
): CatalogModel[] {
  const usable = models.filter((m) => !m.id.includes(':') && unusableReason(m, needs) === undefined);
  const queryTokens = modelTokens(query);
  if (queryTokens.length === 0) return [...usable].sort(byNewest).slice(0, limit);

  const scored = usable
    .map((m) => scoreModel(queryTokens, m, true))
    .filter((s): s is Scored => s !== undefined)
    .sort(rank)
    .map((s) => s.model);
  if (scored.length >= limit) return scored.slice(0, limit);
  const needle = query.trim().toLowerCase();
  const seen = new Set(scored.map((m) => m.id));
  const loose = usable
    .filter((m) => !seen.has(m.id) && (m.id.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle)))
    .sort(byNewest);
  return [...scored, ...loose].slice(0, limit);
}

/** `name (id)` for lists the owner reads. */
export function describeModel(model: CatalogModel): string {
  return model.name && model.name !== model.id ? `${model.id} (${model.name})` : model.id;
}
