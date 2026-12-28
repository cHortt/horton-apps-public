import {
  GROUP_COLOR_SWATCH_INDICES,
  type CustomGroupsByBus,
} from './customGroups';
import {
  isTypedUndoRequest,
  normalizeMixText,
  parseMixDirectiveClause,
  resolveSourceQuery,
  type LogicalSourceGroup,
  type ParsedMixDirective,
  type SourceQueryMatch,
} from './resolver';
import { isValidBusIndex } from './sandbox';
import type {
  MixActionResponse,
  MixChatMessage,
  MixClarificationOption,
  MixCustomGroup,
  MixOrigin,
  MixPreferences,
  MixSourceInfo,
} from './types';

export const MAX_CUSTOM_GROUP_NAME_LENGTH = 32;
export const DEFAULT_CUSTOM_GROUP_COLOR = 4;

const VALID_GROUP_COLOR_SET = new Set<number>(GROUP_COLOR_SWATCH_INDICES);

export type LocalSettingUndoAction =
  | {
      kind: 'set_me';
      beforeExplicit: string[] | undefined;
      afterExplicit: string[];
    }
  | {
      kind: 'create_group';
      createdGroup: MixCustomGroup;
    }
  | {
      kind: 'update_group';
      beforeGroup: MixCustomGroup;
      afterGroup: MixCustomGroup;
    }
  | {
      kind: 'delete_group';
      deletedGroup: MixCustomGroup;
      deletedIndex: number;
    };

export interface LocalSettingUndoRecord {
  rollbackId: string;
  busIndex: number;
  undone: boolean;
  summary: string;
  action: LocalSettingUndoAction;
}

export interface ChatTimelineEntry {
  kind: 'local' | 'console';
  rollbackId: string;
}

export type MixChatInterceptResult =
  | {
      kind: 'local_applied';
      nextPrefs?: MixPreferences;
      nextGroupsByBus?: CustomGroupsByBus;
      undoRecord: LocalSettingUndoRecord;
      replyText: string;
    }
  | {
      kind: 'local_noop';
      replyText: string;
    }
  | {
      kind: 'local_error';
      replyText: string;
    }
  | {
      kind: 'local_ambiguous';
      prompt: string;
      options: MixClarificationOption[];
    }
  | {
      kind: 'local_undo';
      rollbackId: string;
    }
  | {
      kind: 'translated_mix';
      translatedText: string;
    }
  | {
      kind: 'passthrough';
    };

export type LocalUndoOutcome =
  | {
      ok: true;
      nextPrefs?: MixPreferences;
      nextGroupsByBus?: CustomGroupsByBus;
      replyText: string;
    }
  | {
      ok: false;
      code: 'NOT_FOUND' | 'ALREADY_UNDONE' | 'CONFLICT';
      replyText: string;
    };

export interface MixChatCommandState {
  busIndex: number;
  sources: MixSourceInfo[];
  prefs: MixPreferences;
  groupsByBus: CustomGroupsByBus;
  inferredMeSourceIds: string[];
  stepSizeDb: number;
  origin?: MixOrigin;
  /** Most recent non-undone undoable action on this bus (used for typed "undo") */
  latestAction?: ChatTimelineEntry | null;
}

let localIdSeq = 1;

function nextLocalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${localIdSeq++}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripOuterQuotes(raw: string): string {
  const t = raw.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function stripLeadingPolite(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:please|can\s+you|could\s+you|would\s+you)\s+/i, '')
    .replace(/[.!?]+$/, '')
    .trim();
}

function normalizeGroupCompareKey(name: string): string {
  return normalizeMixText(name.replace(/&/g, ' and '))
    .replace(/\s+/g, ' ')
    .trim();
}

function isReservedMeName(name: string): boolean {
  const key = normalizeGroupCompareKey(name);
  return /^(me|myself|my\s+voice|my\s+mic|my\s+vocal|my\s+instrument)$/.test(key);
}

function isNumericLevelText(raw: string): boolean {
  const cleaned = raw.trim();
  return /^(?:[+-]?\s*\d+(?:\.\d+)?\s*(?:db)?|-?\s*(?:inf|infinity|∞))$/i.test(cleaned);
}

function isPureDeltaAmountText(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase().replace(/[−–—]/g, '-');
  // Decibel and percentage amounts describe mix levels, not channel membership.
  if (
    /(?:^|[^a-z])(?:db|dbs|decibels?)(?![a-z])/.test(cleaned) ||
    /(?:%|\bpercent\b)/.test(cleaned) ||
    /^[+-]\s*(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned) ||
    /^\d*\.\d+$/.test(cleaned) ||
    /^-?\s*(?:inf|infinity|∞)$/.test(cleaned)
  ) {
    return true;
  }

  // Qualitative amounts such as "a little bit", "some", or "more volume".
  // Every word must be level-related so "some drums" still refers to channels.
  const words = cleaned.split(/\s+/);
  const levelWords = new Set([
    'little', 'bit', 'touch', 'lot', 'hair', 'tad', 'some', 'more', 'less',
    'volume', 'gain', 'level', 'levels', 'loudness', 'boost', 'nudge',
    'half', 'couple', 'few',
  ]);
  const fillerWords = new Set([
    'a', 'an', 'the', 'of', 'just', 'only', 'another', 'about', 'around',
    'tiny', 'small', 'slight', 'slightly', 'extra', 'much', 'way',
  ]);
  return (
    words.some((w) => levelWords.has(w)) &&
    words.every((w) => levelWords.has(w) || fillerWords.has(w))
  );
}

interface GroupEditFallback {
  declined: boolean;
}

function mentionsGroup(text: string): boolean {
  return /\bgroups?\b/i.test(text);
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function groupsEqual(a: MixCustomGroup, b: MixCustomGroup): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.col === b.col &&
    arraysEqual(a.sourceIds, b.sourceIds)
  );
}

function cloneGroup(g: MixCustomGroup): MixCustomGroup {
  return {
    id: g.id,
    name: g.name,
    col: g.col,
    sourceIds: [...g.sourceIds],
  };
}

function formatNameList(names: readonly string[]): string {
  if (names.length === 0) return 'none';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

function describeSourceIds(sourceIds: readonly string[], sources: MixSourceInfo[]): string[] {
  const byId = new Map(sources.map((s) => [s.id, s]));
  return sourceIds.map((id) => {
    const src = byId.get(id);
    if (src) return src.name;
    const [kind, idx] = id.split(':');
    return `${(kind ?? 'ch').toUpperCase()} ${idx ?? ''}`.trim();
  });
}

function sourceIdToChannelPrompt(sourceId: string): string | null {
  const m = /^(ch|aux):([1-9]\d*)$/.exec(sourceId);
  if (!m) return null;
  return `${m[1]} ${m[2]}`;
}

function uniqueStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Picks the most common valid group color (1..12) among the member sources,
 * breaking ties by first occurrence and falling back to default color 4.
 */
export function pickDefaultGroupColor(
  sourceIds: readonly string[],
  sources: MixSourceInfo[],
): number {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const counts = new Map<number, number>();
  const order: number[] = [];

  for (const id of sourceIds) {
    const src = byId.get(id);
    if (!src) continue;
    if (VALID_GROUP_COLOR_SET.has(src.col)) {
      if (!counts.has(src.col)) {
        order.push(src.col);
      }
      counts.set(src.col, (counts.get(src.col) ?? 0) + 1);
    }
  }

  let bestCol = DEFAULT_CUSTOM_GROUP_COLOR;
  let bestCount = 0;
  for (const col of order) {
    const count = counts.get(col) ?? 0;
    if (count > bestCount) {
      bestCount = count;
      bestCol = col;
    }
  }
  return bestCol;
}

export function sanitizeGroupName(rawName: string): string {
  const cleaned = stripOuterQuotes(rawName).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, MAX_CUSTOM_GROUP_NAME_LENGTH).trim();
}

function titleCaseCategory(label: string): string {
  return label
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      if (/^(bgvs?|fx|md|lr|l\/r)$/i.test(word)) {
        return word.toLowerCase() === 'bgvs' ? 'BGVs' : word.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

function deriveDefaultGroupName(
  resolvedItems: Array<{ rawItem: string; match: SourceQueryMatch }>,
): string {
  if (resolvedItems.length === 1 && resolvedItems[0].match.matchedBy === 'alias') {
    const cat = resolvedItems[0].match.aliasCategoryLabel ?? resolvedItems[0].match.categoryLabel;
    const groupCount = resolvedItems[0].match.groups.length;
    if (cat === 'BGVs') return 'BGVs';
    if (cat === 'vocal' && groupCount > 1) return 'Vocals';
    if (cat === 'guitar' && groupCount > 1) return 'Guitars';
    if (cat === 'electric guitar' && groupCount > 1) return 'Electric Guitars';
    return sanitizeGroupName(titleCaseCategory(cat));
  }

  const labels = uniqueStrings(
    resolvedItems.flatMap((entry) => entry.match.groups.map((g) => g.label)),
  );
  if (labels.length === 0) return 'Custom Group';
  if (labels.length === 1) return sanitizeGroupName(labels[0]);
  if (labels.length === 2) {
    const joined = `${labels[0]} & ${labels[1]}`;
    if (joined.length <= MAX_CUSTOM_GROUP_NAME_LENGTH) return joined;
    return sanitizeGroupName(joined);
  }

  const full = `${labels.slice(0, -1).join(', ')} & ${labels[labels.length - 1]}`;
  if (full.length <= MAX_CUSTOM_GROUP_NAME_LENGTH) return full;

  const compactTwo = `${labels[0]} & ${labels[1]} +${labels.length - 2}`;
  if (compactTwo.length <= MAX_CUSTOM_GROUP_NAME_LENGTH) return compactTwo;

  const compactOne = `${labels[0]} +${labels.length - 1}`;
  if (compactOne.length <= MAX_CUSTOM_GROUP_NAME_LENGTH) return compactOne;

  return sanitizeGroupName(full);
}

/**
 * Splits a natural-language list of channels/categories by commas, "and", "&", and "plus".
 * Checks whether the whole phrase is an exact channel name before splitting.
 */
function splitChannelListPhrase(rawList: string, sources: MixSourceInfo[]): string[] {
  const trimmed = rawList.trim();
  if (!trimmed) return [];

  const wholeCheck = resolveSourceQuery(trimmed, sources, { allowMe: false });
  if (wholeCheck.matchedBy === 'exact' || wholeCheck.matchedBy === 'direct') {
    return [trimmed];
  }

  return trimmed
    .split(/\s*(?:,\s*(?:and|&|plus)\s+|,|\s+(?:and|plus)\s+|\s*&\s*)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

interface CleanItemParse {
  rawItem: string;
  queryText: string;
  includeAll: boolean;
}

function cleanChannelListItem(rawItem: string): CleanItemParse {
  const trimmed = stripOuterQuotes(rawItem).trim();
  const includeAll = /\b(?:all|both)\b/i.test(trimmed);
  let queryText = trimmed
    .replace(/^(?:all\s+of\s+the|all\s+the|all|both\s+of\s+the|both\s+the|both)\s+/i, '')
    .replace(/^(?:the|my)\s+/i, '')
    .trim();

  // Strip trailing "channel" / "channels" unless it is "channel N"
  if (!/^(?:ch|channel|aux)\s*\d+$/i.test(queryText)) {
    queryText = queryText.replace(/\s+channels?$/i, '').trim();
  }

  return { rawItem: trimmed, queryText, includeAll };
}

function groupToPromptToken(group: LogicalSourceGroup, allSources: MixSourceInfo[]): string {
  // Prefer the readable label when it resolves unambiguously; otherwise fall back to explicit ch/aux IDs
  const check = resolveSourceQuery(group.label, allSources, { allowMe: false });
  if (
    check.groups.length === 1 &&
    arraysEqual(
      check.groups[0].sources.map((s) => s.id),
      group.sources.map((s) => s.id),
    )
  ) {
    return group.label;
  }
  const explicit = group.sources
    .map((s) => sourceIdToChannelPrompt(s.id))
    .filter((x): x is string => Boolean(x));
  return explicit.join(' and ') || group.label;
}

interface ResolvedChannelListResult {
  status: 'resolved';
  sourceIds: string[];
  resolvedItems: Array<{ rawItem: string; match: SourceQueryMatch }>;
}

interface UnresolvedChannelListResult {
  status: 'not_found';
  missingItem: string;
}

interface AmbiguousChannelListResult {
  status: 'ambiguous';
  categoryLabel: string;
  ambiguousItemIndex: number;
  groups: LogicalSourceGroup[];
  items: CleanItemParse[];
}

function resolveChannelList(
  rawList: string,
  sources: MixSourceInfo[],
  mode: 'me' | 'group_members',
): ResolvedChannelListResult | UnresolvedChannelListResult | AmbiguousChannelListResult {
  const rawItems = splitChannelListPhrase(rawList, sources);
  if (rawItems.length === 0) {
    return { status: 'not_found', missingItem: rawList.trim() || 'channel' };
  }

  const parsedItems = rawItems.map(cleanChannelListItem);
  const resolvedItems: Array<{ rawItem: string; match: SourceQueryMatch }> = [];
  const collectedIds: string[] = [];

  for (let i = 0; i < parsedItems.length; i += 1) {
    const item = parsedItems[i];
    if (!item.queryText) {
      return { status: 'not_found', missingItem: item.rawItem };
    }

    const match = resolveSourceQuery(item.queryText, sources, {
      allowMe: false,
      preferAliasCategory: mode === 'group_members',
    });
    if (match.groups.length === 0) {
      return { status: 'not_found', missingItem: item.rawItem };
    }

    if (match.groups.length > 1 && !item.includeAll) {
      // For "set me to ...", any multi-match without "all"/"both" asks which one with a Both/All option.
      // For group creation/edit, category aliases intentionally select the whole category.
      const shouldAskClarification = mode === 'me' || match.matchedBy !== 'alias';
      if (shouldAskClarification) {
        return {
          status: 'ambiguous',
          categoryLabel: match.categoryLabel || item.queryText,
          ambiguousItemIndex: i,
          groups: match.groups,
          items: parsedItems,
        };
      }
    }

    resolvedItems.push({ rawItem: item.rawItem, match });
    for (const g of match.groups) {
      for (const s of g.sources) {
        collectedIds.push(s.id);
      }
    }
  }

  return {
    status: 'resolved',
    sourceIds: uniqueStrings(collectedIds),
    resolvedItems,
  };
}

function buildChannelListClarificationOptions(
  ambiguous: AmbiguousChannelListResult,
  sources: MixSourceInfo[],
  buildFullCommand: (listPhrase: string) => string,
): MixClarificationOption[] {
  const shown = ambiguous.groups.slice(0, 5);
  const buildWithReplacement = (replacement: string) => {
    const parts = ambiguous.items.map((it, idx) =>
      idx === ambiguous.ambiguousItemIndex ? replacement : it.rawItem,
    );
    return buildFullCommand(parts.join(', '));
  };

  const options: MixClarificationOption[] = shown.map((g) => ({
    label: g.label,
    sourceIds: g.sources.map((s) => s.id),
    resolvedPrompt: buildWithReplacement(groupToPromptToken(g, sources)),
  }));

  const allLabel = shown.length === 2 ? 'Both' : 'All';
  const allReplacement = shown.map((g) => groupToPromptToken(g, sources)).join(', ');
  options.push({
    label: allLabel,
    sourceIds: uniqueStrings(shown.flatMap((g) => g.sources.map((s) => s.id))),
    resolvedPrompt: buildWithReplacement(allReplacement),
  });

  return options;
}

/**
 * Matches a custom group name on the current bus.
 * Exact normalized match (with "&" <-> "and" equivalence) always wins over partial token matches.
 */
export function matchCustomGroups(
  rawQuery: string,
  customGroups: readonly MixCustomGroup[],
  options?: { allowPartial?: boolean },
): MixCustomGroup[] {
  const cleaned = stripOuterQuotes(rawQuery)
    .replace(/^(?:the|my)\s+/i, '')
    .replace(/^group\s+/i, '')
    .replace(/\s+group$/i, '')
    .trim();
  const key = normalizeGroupCompareKey(cleaned);
  if (!key || customGroups.length === 0) return [];

  const exact = customGroups.filter((g) => normalizeGroupCompareKey(g.name) === key);
  if (exact.length > 0) return exact;

  if (!options?.allowPartial) return [];

  const tokens = key.split(' ').filter(Boolean);
  if (tokens.length === 0) return [];
  return customGroups.filter((g) => {
    const gKey = normalizeGroupCompareKey(g.name);
    const gTokens = gKey.split(' ').filter(Boolean);
    return tokens.every((tok) => gTokens.some((gt) => gt === tok || gt.includes(tok)));
  });
}

function findDuplicateGroupName(
  candidateName: string,
  customGroups: readonly MixCustomGroup[],
  excludeGroupId?: string,
): MixCustomGroup | undefined {
  const lower = candidateName.trim().toLowerCase();
  return customGroups.find(
    (g) => g.id !== excludeGroupId && g.name.trim().toLowerCase() === lower,
  );
}

function buildGroupAmbiguityOptions(
  groups: readonly MixCustomGroup[],
  buildPrompt: (groupName: string) => string,
): MixClarificationOption[] {
  return groups.slice(0, 5).map((g) => ({
    label: g.name,
    sourceIds: [...g.sourceIds],
    resolvedPrompt: buildPrompt(g.name),
  }));
}

function tryHandleSetMe(
  cleanedText: string,
  state: MixChatCommandState,
): MixChatInterceptResult | null {
  const match =
    /^(?:set|change|update|switch|map)\s+(?:(?:my|the)\s+)?me(?:\s+channels?)?\s+to\s+(.+)$/i.exec(
      cleanedText,
    );
  if (!match) return null;

  const targetListRaw = match[1].trim();
  if (!targetListRaw || isNumericLevelText(targetListRaw)) {
    return null;
  }

  const resolved = resolveChannelList(targetListRaw, state.sources, 'me');
  if (resolved.status === 'not_found') {
    return {
      kind: 'local_error',
      replyText: `No channel matching "${resolved.missingItem}" was found on the console. Me channel was not changed.`,
    };
  }

  if (resolved.status === 'ambiguous') {
    return {
      kind: 'local_ambiguous',
      prompt: `Which ${resolved.categoryLabel} should be set as Me?`,
      options: buildChannelListClarificationOptions(
        resolved,
        state.sources,
        (listPhrase) => `set me to ${listPhrase}`,
      ),
    };
  }

  const nextIds = resolved.sourceIds;
  const currentExplicit = state.prefs.meMappingByBus[state.busIndex];
  const names = describeSourceIds(nextIds, state.sources);

  if (currentExplicit && arraysEqual(currentExplicit, nextIds)) {
    return {
      kind: 'local_noop',
      replyText: `Me channel on Bus ${state.busIndex} is already set to ${formatNameList(names)}.`,
    };
  }

  const beforeExplicit = currentExplicit ? [...currentExplicit] : undefined;
  const nextPrefs: MixPreferences = {
    ...state.prefs,
    meMappingByBus: {
      ...state.prefs.meMappingByBus,
      [state.busIndex]: [...nextIds],
    },
  };

  const rollbackId = nextLocalId('local-rb');
  const summary = `Set Me on Bus ${state.busIndex} to ${formatNameList(names)}`;

  return {
    kind: 'local_applied',
    nextPrefs,
    undoRecord: {
      rollbackId,
      busIndex: state.busIndex,
      undone: false,
      summary,
      action: {
        kind: 'set_me',
        beforeExplicit,
        afterExplicit: [...nextIds],
      },
    },
    replyText: `Set Me on Bus ${state.busIndex} to ${formatNameList(names)}.`,
  };
}

function tryHandleDeleteGroup(
  cleanedText: string,
  state: MixChatCommandState,
  fallback?: GroupEditFallback,
): MixChatInterceptResult | null {
  let rawGroupTarget: string | null = null;

  const m1 = /^(?:delete|remove)\s+(?:the\s+)?group\s+(.+)$/i.exec(cleanedText);
  if (m1) {
    rawGroupTarget = m1[1].trim();
  } else {
    const m2 = /^(?:delete|remove)\s+(?:the\s+)?(.+?)\s+group$/i.exec(cleanedText);
    if (m2 && !/\bfrom\b/i.test(m2[1])) {
      rawGroupTarget = m2[1].trim();
    } else {
      const m3 = /^delete\s+(?:the\s+)?(.+)$/i.exec(cleanedText);
      if (m3 && !/\bfrom\b/i.test(m3[1])) {
        rawGroupTarget = m3[1].trim();
      }
    }
  }

  if (!rawGroupTarget) return null;
  if (!m1 && isPureDeltaAmountText(rawGroupTarget)) return null;

  const busGroups = state.groupsByBus[state.busIndex] ?? [];
  const matches = matchCustomGroups(rawGroupTarget, busGroups, { allowPartial: true });

  if (matches.length === 0) {
    if (!mentionsGroup(cleanedText)) {
      if (fallback) fallback.declined = true;
      return null;
    }
    return {
      kind: 'local_error',
      replyText: `No custom group matching "${stripOuterQuotes(rawGroupTarget)}" was found on Bus ${state.busIndex}.`,
    };
  }

  if (matches.length > 1) {
    return {
      kind: 'local_ambiguous',
      prompt: 'Which group do you want to delete?',
      options: buildGroupAmbiguityOptions(matches, (name) => `delete the "${name}" group`),
    };
  }

  const target = matches[0];
  const deletedIndex = busGroups.findIndex((g) => g.id === target.id);
  const nextList = busGroups.filter((g) => g.id !== target.id);
  const nextGroupsByBus: CustomGroupsByBus = { ...state.groupsByBus };
  if (nextList.length === 0) {
    delete nextGroupsByBus[state.busIndex];
  } else {
    nextGroupsByBus[state.busIndex] = nextList;
  }

  const rollbackId = nextLocalId('local-rb');
  const summary = `Deleted group "${target.name}" on Bus ${state.busIndex}`;

  return {
    kind: 'local_applied',
    nextGroupsByBus,
    undoRecord: {
      rollbackId,
      busIndex: state.busIndex,
      undone: false,
      summary,
      action: {
        kind: 'delete_group',
        deletedGroup: cloneGroup(target),
        deletedIndex: Math.max(0, deletedIndex),
      },
    },
    replyText: `Deleted group "${target.name}" on Bus ${state.busIndex} (send levels unchanged).`,
  };
}

function tryHandleRenameGroup(
  cleanedText: string,
  state: MixChatCommandState,
  fallback?: GroupEditFallback,
): MixChatInterceptResult | null {
  const match =
    /^rename\s+(?:(?:the\s+)?group\s+|the\s+)?(.+?)(?:\s+group)?\s+to\s+(.+)$/i.exec(
      cleanedText,
    );
  if (!match) return null;

  const rawOldTarget = match[1].replace(/\s+group$/i, '').trim();
  const newName = sanitizeGroupName(match[2]);
  if (!rawOldTarget || !newName) {
    return {
      kind: 'local_error',
      replyText: 'Please provide both the current group name and the new name.',
    };
  }

  const busGroups = state.groupsByBus[state.busIndex] ?? [];
  const matches = matchCustomGroups(rawOldTarget, busGroups, { allowPartial: true });

  if (matches.length === 0) {
    if (!mentionsGroup(cleanedText.split(/\s+to\s+/i)[0])) {
      if (fallback) fallback.declined = true;
      return null;
    }
    return {
      kind: 'local_error',
      replyText: `No custom group matching "${stripOuterQuotes(rawOldTarget)}" was found on Bus ${state.busIndex}.`,
    };
  }

  if (matches.length > 1) {
    return {
      kind: 'local_ambiguous',
      prompt: 'Which group do you want to rename?',
      options: buildGroupAmbiguityOptions(
        matches,
        (name) => `rename the "${name}" group to "${newName}"`,
      ),
    };
  }

  const target = matches[0];
  if (target.name === newName) {
    return {
      kind: 'local_noop',
      replyText: `Group "${target.name}" is already named "${newName}" on Bus ${state.busIndex}.`,
    };
  }

  const conflict = findDuplicateGroupName(newName, busGroups, target.id);
  if (conflict) {
    return {
      kind: 'local_error',
      replyText: `A group named "${conflict.name}" already exists on Bus ${state.busIndex}. Choose a different name.`,
    };
  }

  const beforeGroup = cloneGroup(target);
  const afterGroup: MixCustomGroup = {
    ...beforeGroup,
    name: newName,
  };
  const nextList = busGroups.map((g) => (g.id === target.id ? afterGroup : g));
  const nextGroupsByBus: CustomGroupsByBus = {
    ...state.groupsByBus,
    [state.busIndex]: nextList,
  };

  const rollbackId = nextLocalId('local-rb');
  const summary = `Renamed group "${beforeGroup.name}" to "${newName}" on Bus ${state.busIndex}`;

  return {
    kind: 'local_applied',
    nextGroupsByBus,
    undoRecord: {
      rollbackId,
      busIndex: state.busIndex,
      undone: false,
      summary,
      action: {
        kind: 'update_group',
        beforeGroup,
        afterGroup: cloneGroup(afterGroup),
      },
    },
    replyText: `Renamed group "${beforeGroup.name}" to "${newName}" on Bus ${state.busIndex}.`,
  };
}

function tryHandleAddMembers(
  cleanedText: string,
  state: MixChatCommandState,
  fallback?: GroupEditFallback,
): MixChatInterceptResult | null {
  const match =
    /^add\s+(.+?)\s+to\s+(?:the\s+)?(?:group\s+)?(.+?)(?:\s+group)?$/i.exec(cleanedText);
  if (!match) return null;

  const rawMembers = match[1].trim();
  const rawGroupTarget = match[2].replace(/\s+group$/i, '').trim();
  if (!rawMembers || !rawGroupTarget) return null;

  if (isPureDeltaAmountText(rawMembers) || isPureDeltaAmountText(rawGroupTarget)) return null;

  const busGroups = state.groupsByBus[state.busIndex] ?? [];
  const matches = matchCustomGroups(rawGroupTarget, busGroups, { allowPartial: true });

  if (matches.length === 0) {
    const destination = /^add\s+.+?\s+to\s+(.+)$/i.exec(cleanedText)?.[1] ?? '';
    if (!mentionsGroup(destination)) {
      if (fallback) fallback.declined = true;
      return null;
    }
    return {
      kind: 'local_error',
      replyText: `No custom group matching "${stripOuterQuotes(rawGroupTarget)}" was found on Bus ${state.busIndex}.`,
    };
  }

  if (matches.length > 1) {
    return {
      kind: 'local_ambiguous',
      prompt: 'Which group do you want to add channels to?',
      options: buildGroupAmbiguityOptions(
        matches,
        (name) => `add ${rawMembers} to the "${name}" group`,
      ),
    };
  }

  const target = matches[0];
  const resolved = resolveChannelList(rawMembers, state.sources, 'group_members');
  if (resolved.status === 'not_found') {
    return {
      kind: 'local_error',
      replyText: `No channel matching "${resolved.missingItem}" was found on the console. Group "${target.name}" was not changed.`,
    };
  }

  if (resolved.status === 'ambiguous') {
    return {
      kind: 'local_ambiguous',
      prompt: `Which ${resolved.categoryLabel} should be added to "${target.name}"?`,
      options: buildChannelListClarificationOptions(
        resolved,
        state.sources,
        (listPhrase) => `add ${listPhrase} to the "${target.name}" group`,
      ),
    };
  }

  const existingSet = new Set(target.sourceIds);
  const newlyAdded = resolved.sourceIds.filter((id) => !existingSet.has(id));
  if (newlyAdded.length === 0) {
    const requestedNames = describeSourceIds(resolved.sourceIds, state.sources);
    return {
      kind: 'local_noop',
      replyText: `${formatNameList(requestedNames)} ${requestedNames.length === 1 ? 'is' : 'are'} already in "${target.name}" on Bus ${state.busIndex}.`,
    };
  }

  const beforeGroup = cloneGroup(target);
  const afterGroup: MixCustomGroup = {
    ...beforeGroup,
    sourceIds: [...beforeGroup.sourceIds, ...newlyAdded],
  };
  const nextList = busGroups.map((g) => (g.id === target.id ? afterGroup : g));
  const nextGroupsByBus: CustomGroupsByBus = {
    ...state.groupsByBus,
    [state.busIndex]: nextList,
  };

  const addedNames = describeSourceIds(newlyAdded, state.sources);
  const allNames = describeSourceIds(afterGroup.sourceIds, state.sources);
  const rollbackId = nextLocalId('local-rb');
  const summary = `Added ${formatNameList(addedNames)} to "${target.name}" on Bus ${state.busIndex}`;

  return {
    kind: 'local_applied',
    nextGroupsByBus,
    undoRecord: {
      rollbackId,
      busIndex: state.busIndex,
      undone: false,
      summary,
      action: {
        kind: 'update_group',
        beforeGroup,
        afterGroup: cloneGroup(afterGroup),
      },
    },
    replyText: `Added ${formatNameList(addedNames)} to "${target.name}" on Bus ${state.busIndex}. Channels (${allNames.length}): ${formatNameList(allNames)}.`,
  };
}

function tryHandleRemoveMembers(
  cleanedText: string,
  state: MixChatCommandState,
  fallback?: GroupEditFallback,
): MixChatInterceptResult | null {
  const match =
    /^remove\s+(.+?)\s+from\s+(?:the\s+)?(?:group\s+)?(.+?)(?:\s+group)?$/i.exec(cleanedText);
  if (!match) return null;

  const rawMembers = match[1].trim();
  const rawGroupTarget = match[2].replace(/\s+group$/i, '').trim();
  if (!rawMembers || !rawGroupTarget) return null;

  if (isPureDeltaAmountText(rawMembers) || isPureDeltaAmountText(rawGroupTarget)) return null;

  const busGroups = state.groupsByBus[state.busIndex] ?? [];
  const matches = matchCustomGroups(rawGroupTarget, busGroups, { allowPartial: true });

  if (matches.length === 0) {
    const destination = /^remove\s+.+?\s+from\s+(.+)$/i.exec(cleanedText)?.[1] ?? '';
    if (!mentionsGroup(destination)) {
      if (fallback) fallback.declined = true;
      return null;
    }
    return {
      kind: 'local_error',
      replyText: `No custom group matching "${stripOuterQuotes(rawGroupTarget)}" was found on Bus ${state.busIndex}.`,
    };
  }

  if (matches.length > 1) {
    return {
      kind: 'local_ambiguous',
      prompt: 'Which group do you want to remove channels from?',
      options: buildGroupAmbiguityOptions(
        matches,
        (name) => `remove ${rawMembers} from the "${name}" group`,
      ),
    };
  }

  const target = matches[0];
  const resolved = resolveChannelList(rawMembers, state.sources, 'group_members');
  if (resolved.status === 'not_found') {
    return {
      kind: 'local_error',
      replyText: `No channel matching "${resolved.missingItem}" was found on the console. Group "${target.name}" was not changed.`,
    };
  }

  if (resolved.status === 'ambiguous') {
    return {
      kind: 'local_ambiguous',
      prompt: `Which ${resolved.categoryLabel} should be removed from "${target.name}"?`,
      options: buildChannelListClarificationOptions(
        resolved,
        state.sources,
        (listPhrase) => `remove ${listPhrase} from the "${target.name}" group`,
      ),
    };
  }

  const removeSet = new Set(resolved.sourceIds);
  const actuallyRemoved = target.sourceIds.filter((id) => removeSet.has(id));
  if (actuallyRemoved.length === 0) {
    const requestedNames = describeSourceIds(resolved.sourceIds, state.sources);
    return {
      kind: 'local_noop',
      replyText: `${formatNameList(requestedNames)} ${requestedNames.length === 1 ? 'is' : 'are'} not in "${target.name}" on Bus ${state.busIndex}.`,
    };
  }

  const remaining = target.sourceIds.filter((id) => !removeSet.has(id));
  if (remaining.length === 0) {
    return {
      kind: 'local_error',
      replyText: `Cannot remove all channels from "${target.name}" — a group must keep at least one channel. Try "delete the ${target.name} group" instead.`,
    };
  }

  const beforeGroup = cloneGroup(target);
  const afterGroup: MixCustomGroup = {
    ...beforeGroup,
    sourceIds: remaining,
  };
  const nextList = busGroups.map((g) => (g.id === target.id ? afterGroup : g));
  const nextGroupsByBus: CustomGroupsByBus = {
    ...state.groupsByBus,
    [state.busIndex]: nextList,
  };

  const removedNames = describeSourceIds(actuallyRemoved, state.sources);
  const remainingNames = describeSourceIds(remaining, state.sources);
  const rollbackId = nextLocalId('local-rb');
  const summary = `Removed ${formatNameList(removedNames)} from "${target.name}" on Bus ${state.busIndex}`;

  return {
    kind: 'local_applied',
    nextGroupsByBus,
    undoRecord: {
      rollbackId,
      busIndex: state.busIndex,
      undone: false,
      summary,
      action: {
        kind: 'update_group',
        beforeGroup,
        afterGroup: cloneGroup(afterGroup),
      },
    },
    replyText: `Removed ${formatNameList(removedNames)} from "${target.name}" on Bus ${state.busIndex}. Remaining (${remainingNames.length}): ${formatNameList(remainingNames)}.`,
  };
}

function tryHandleCreateGroup(
  cleanedText: string,
  state: MixChatCommandState,
): MixChatInterceptResult | null {
  let explicitName: string | undefined;
  let membersRaw: string | null = null;

  // 1. "create/make a group called/named <Name> with/for/of <Members>"
  const mNamed =
    /^(?:create|make|new|add)\s+(?:a\s+)?(?:new\s+)?(?:custom\s+)?group\s+(?:called|named)\s+(?:"([^"]+)"|'([^']+)'|(.+?))\s+(?:with|for|of|containing|including|:)\s+(.+)$/i.exec(
      cleanedText,
    );
  if (mNamed) {
    explicitName = sanitizeGroupName(mNamed[1] ?? mNamed[2] ?? mNamed[3] ?? '');
    membersRaw = mNamed[4].trim();
  }

  // 2. "create/make a group with/for/of <Members> called/named <Name>"
  if (!membersRaw) {
    const mReversed =
      /^(?:create|make|new|add)\s+(?:a\s+)?(?:new\s+)?(?:custom\s+)?group\s+(?:with|for|of|containing|including)\s+(.+?)\s+(?:called|named)\s+(.+)$/i.exec(
        cleanedText,
      );
    if (mReversed) {
      membersRaw = mReversed[1].trim();
      explicitName = sanitizeGroupName(mReversed[2]);
    }
  }

  // 3. "create/make a group for/with/of <Members>" (default name derived — checked BEFORE prefixed-name form so "create a group for..." never captures "a" as a name)
  if (!membersRaw) {
    const mUnnamed =
      /^(?:create|make|new|add)\s+(?:a\s+|an\s+|the\s+)?(?:new\s+)?(?:custom\s+)?group\s+(?:with|for|of|containing|including)\s+(.+)$/i.exec(
        cleanedText,
      );
    if (mUnnamed) {
      membersRaw = mUnnamed[1].trim();
    }
  }

  // 4. "create/make a <Name> group with/for/of <Members>"
  if (!membersRaw) {
    const mPrefixedWith =
      /^(?:create|make|new)\s+(?:(?:a|an|the)\s+)?(?:new\s+)?(?:custom\s+)?(?:"([^"]+)"|'([^']+)'|(.+?))\s+group\s+(?:with|for|of|containing|including|:)\s+(.+)$/i.exec(
        cleanedText,
      );
    if (mPrefixedWith) {
      const candidateName = sanitizeGroupName(
        mPrefixedWith[1] ?? mPrefixedWith[2] ?? mPrefixedWith[3] ?? '',
      );
      if (candidateName && !/^(?:a|an|the|new|custom)$/i.test(candidateName)) {
        explicitName = candidateName;
        membersRaw = mPrefixedWith[4].trim();
      }
    }
  }

  // 5. "make a drums group" / "create a vocals group" (default name derived from category/channel)
  if (!membersRaw) {
    const mShort =
      /^(?:create|make|new)\s+(?:(?:a|an|the)\s+)?(?:new\s+)?(?:custom\s+)?(.+?)\s+group$/i.exec(
        cleanedText,
      );
    if (mShort) {
      membersRaw = mShort[1].trim();
    }
  }

  if (!membersRaw) return null;

  const resolved = resolveChannelList(membersRaw, state.sources, 'group_members');
  if (resolved.status === 'not_found') {
    return {
      kind: 'local_error',
      replyText: `No channel matching "${resolved.missingItem}" was found on the console. Group was not created.`,
    };
  }

  if (resolved.status === 'ambiguous') {
    return {
      kind: 'local_ambiguous',
      prompt: `Which ${resolved.categoryLabel} should be included in the group?`,
      options: buildChannelListClarificationOptions(
        resolved,
        state.sources,
        (listPhrase) =>
          explicitName
            ? `create a group called "${explicitName}" with ${listPhrase}`
            : `create a group with ${listPhrase}`,
      ),
    };
  }

  const finalName = explicitName || deriveDefaultGroupName(resolved.resolvedItems);
  if (!finalName) {
    return {
      kind: 'local_error',
      replyText: 'Please provide a valid group name (up to 32 characters).',
    };
  }

  const busGroups = state.groupsByBus[state.busIndex] ?? [];
  const existing = findDuplicateGroupName(finalName, busGroups);
  if (existing) {
    return {
      kind: 'local_error',
      replyText: `A group named "${existing.name}" already exists on Bus ${state.busIndex}. Rename it, add channels to it, or pick another name.`,
    };
  }

  const col = pickDefaultGroupColor(resolved.sourceIds, state.sources);
  const createdGroup: MixCustomGroup = {
    id: nextLocalId('grp'),
    name: finalName,
    col,
    sourceIds: [...resolved.sourceIds],
  };

  const nextGroupsByBus: CustomGroupsByBus = {
    ...state.groupsByBus,
    [state.busIndex]: [...busGroups, createdGroup],
  };

  const memberNames = describeSourceIds(createdGroup.sourceIds, state.sources);
  const rollbackId = nextLocalId('local-rb');
  const summary = `Created group "${createdGroup.name}" on Bus ${state.busIndex}`;

  return {
    kind: 'local_applied',
    nextGroupsByBus,
    undoRecord: {
      rollbackId,
      busIndex: state.busIndex,
      undone: false,
      summary,
      action: {
        kind: 'create_group',
        createdGroup: cloneGroup(createdGroup),
      },
    },
    replyText: `Created group "${createdGroup.name}" on Bus ${state.busIndex} with ${formatNameList(memberNames)}.`,
  };
}

function buildGroupNameRegex(groupName: string): RegExp {
  // Split into word/symbol pieces so "&" and "and" match interchangeably with flexible whitespace
  const tokens = groupName
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => {
      if (tok === '&' || tok.toLowerCase() === 'and') {
        return '(?:&|\\band\\b)';
      }
      // Handle embedded "&" without spaces, e.g. "Bass&Click"
      if (tok.includes('&')) {
        return tok
          .split('&')
          .map((part) => escapeRegExp(part))
          .join('\\s*(?:&|\\band\\b)\\s*');
      }
      return escapeRegExp(tok);
    });
  const body = tokens.join('\\s+');
  return new RegExp(
    `(?<![a-z0-9])(?:(?:the|my)\\s+)?(?:group\\s+)?["']?(${body})["']?(?:\\s+group)?(?![a-z0-9])`,
    'gi',
  );
}

function formatDirectiveForChannel(
  directive: ParsedMixDirective,
  channelRef: string,
): string | null {
  if (directive.kind === 'mute') {
    return `mute ${channelRef}`;
  }
  if (directive.kind === 'unmute') {
    return `unmute ${channelRef}`;
  }
  if (directive.kind === 'absolute' && directive.targetDb !== undefined) {
    return `set ${channelRef} to ${directive.targetDb} dB`;
  }
  if (directive.kind === 'delta' && directive.deltaDb !== undefined) {
    const sign = directive.deltaDb > 0 ? '+' : '';
    return `${channelRef} ${sign}${directive.deltaDb} dB`;
  }
  return null;
}

function formatDirectiveForGroup(
  directive: ParsedMixDirective,
  groupName: string,
): string {
  const target = `the "${groupName}" group`;
  if (directive.kind === 'mute') {
    return `mute ${target}`;
  }
  if (directive.kind === 'unmute') {
    return `unmute ${target}`;
  }
  if (directive.kind === 'absolute' && directive.targetDb !== undefined) {
    return `set ${target} to ${directive.targetDb} dB`;
  }
  const delta = directive.deltaDb ?? 2;
  const sign = delta > 0 ? '+' : '';
  return `${target} ${sign}${delta} dB`;
}

function expandGroupWithDirective(
  group: MixCustomGroup,
  directive: ParsedMixDirective,
  validSourceIds: Set<string>,
): string[] {
  const memberIds = group.sourceIds.filter((id) => validSourceIds.has(id));
  const out: string[] = [];
  for (const id of memberIds) {
    const chRef = sourceIdToChannelPrompt(id);
    if (!chRef) continue;
    const clause = formatDirectiveForChannel(directive, chRef);
    if (clause) out.push(clause);
  }
  return out;
}

/**
 * Translates a mix adjustment targeting one or more phone-local custom groups
 * (including compound requests and group names with "and", "&", commas, or numbers)
 * into a single standard `mix_chat` request with explicit channel clauses
 * (e.g. `ch 1 -2 dB, ch 2 -2 dB, more piano`) for full older-bridge compatibility.
 */
export function translateCustomGroupMixCommand(
  rawText: string,
  state: Pick<MixChatCommandState, 'busIndex' | 'sources' | 'groupsByBus' | 'stepSizeDb' | 'origin'>,
):
  | { kind: 'translated_mix'; translatedText: string }
  | { kind: 'local_ambiguous'; prompt: string; options: MixClarificationOption[] }
  | { kind: 'local_error'; replyText: string }
  | { kind: 'passthrough' } {
  // Never rewrite hardcoded Quick Action labels
  if (state.origin === 'quick-action') {
    return { kind: 'passthrough' };
  }

  const trimmed = rawText.trim();
  if (!trimmed) return { kind: 'passthrough' };

  const busGroups = state.groupsByBus[state.busIndex] ?? [];
  const hasExplicitGroupWord = /\bgroup\b/i.test(trimmed);
  if (busGroups.length === 0 && !hasExplicitGroupWord) {
    return { kind: 'passthrough' };
  }

  // Group custom groups by normalized compare key, sorted longest name first
  const groupedByKey = new Map<string, MixCustomGroup[]>();
  for (const g of busGroups) {
    const key = normalizeGroupCompareKey(g.name);
    if (!key) continue;
    const list = groupedByKey.get(key) ?? [];
    list.push(g);
    groupedByKey.set(key, list);
  }

  const uniqueEntries = Array.from(groupedByKey.entries()).sort(
    (a, b) => b[1][0].name.length - a[1][0].name.length,
  );

  // Choose a collision-free purely alphanumeric placeholder prefix
  let prefix = 'cgslot';
  while (trimmed.toLowerCase().includes(prefix)) {
    prefix += 'x';
  }

  const slots = new Map<
    string,
    { groups: MixCustomGroup[]; originalMatch: string }
  >();
  let protectedText = trimmed;
  let slotIndex = 0;

  for (const [, matchedGroups] of uniqueEntries) {
    const sample = matchedGroups[0];
    const rx = buildGroupNameRegex(sample.name);
    const reservedMe = isReservedMeName(sample.name);

    protectedText = protectedText.replace(rx, (fullMatch) => {
      // Keep bare "me" / "myself" referring to the Me mapping unless user explicitly said "group"
      if (reservedMe && !/\bgroup\b/i.test(fullMatch)) {
        return fullMatch;
      }
      const token = `${prefix}${slotIndex++}`;
      slots.set(token, {
        groups: matchedGroups,
        originalMatch: fullMatch,
      });
      return token;
    });
  }

  const restorePlaceholders = (text: string): string => {
    let restored = text;
    for (const [token, slot] of slots.entries()) {
      restored = restored.replace(new RegExp(token, 'gi'), slot.originalMatch);
    }
    return restored;
  };

  // Split protected text into compound clauses without breaking group names containing "and"/"&"/commas
  const rawClauses = protectedText
    .split(/\s*(?:,|\band\b|&)\s*/i)
    .map((c) => c.trim())
    .filter(Boolean);
  const clauses = rawClauses.length > 1 ? rawClauses : [protectedText];

  const validSourceIds = new Set(state.sources.map((s) => s.id));
  const expandedClauses: string[] = [];
  let anyExpanded = false;

  const rebuildFullCommandReplacingClause = (
    clauseIdx: number,
    replacementClause: string,
  ): string => {
    return clauses
      .map((c, idx) => (idx === clauseIdx ? replacementClause : restorePlaceholders(c)))
      .join(', ');
  };

  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i];
    const directive = parseMixDirectiveClause(clause, state.stepSizeDb);

    if (!directive) {
      expandedClauses.push(restorePlaceholders(clause));
      continue;
    }

    // 1. Check if the directive's isolated target is one of our exact custom-group placeholders
    const exactSlot = slots.get(directive.targetText);
    if (exactSlot) {
      if (exactSlot.groups.length > 1) {
        return {
          kind: 'local_ambiguous',
          prompt: 'Which custom group?',
          options: buildGroupAmbiguityOptions(exactSlot.groups, (groupName) =>
            rebuildFullCommandReplacingClause(i, formatDirectiveForGroup(directive, groupName)),
          ),
        };
      }

      const targetGroup = exactSlot.groups[0];
      const channelClauses = expandGroupWithDirective(targetGroup, directive, validSourceIds);
      if (channelClauses.length === 0) {
        return {
          kind: 'local_error',
          replyText: `Group "${targetGroup.name}" has no valid channels on Bus ${state.busIndex}.`,
        };
      }
      expandedClauses.push(...channelClauses);
      anyExpanded = true;
      continue;
    }

    // 2. If the clause contained a placeholder only as a partial substring of a longer channel name
    //    (e.g. "Tracks Drums" when group "Drums" exists), restore the original clause untouched.
    let hadPartialSlot = false;
    for (const token of slots.keys()) {
      if (clause.toLowerCase().includes(token)) {
        hadPartialSlot = true;
        break;
      }
    }
    if (hadPartialSlot) {
      expandedClauses.push(restorePlaceholders(clause));
      continue;
    }

    // 3. Check if the musician explicitly said "group" (e.g. "less the Rhythm group" or unknown group)
    const explicitGroupMatch =
      /^(?:group\s+(.+)|(.+?)\s+group)$/i.exec(directive.targetText);
    if (explicitGroupMatch) {
      const groupQuery = (explicitGroupMatch[1] ?? explicitGroupMatch[2] ?? '').trim();
      const matches = matchCustomGroups(groupQuery, busGroups, { allowPartial: true });
      if (matches.length === 0) {
        return {
          kind: 'local_error',
          replyText: `No custom group matching "${groupQuery}" was found on Bus ${state.busIndex}.`,
        };
      }
      if (matches.length > 1) {
        return {
          kind: 'local_ambiguous',
          prompt: 'Which custom group?',
          options: buildGroupAmbiguityOptions(matches, (groupName) =>
            rebuildFullCommandReplacingClause(i, formatDirectiveForGroup(directive, groupName)),
          ),
        };
      }
      const channelClauses = expandGroupWithDirective(matches[0], directive, validSourceIds);
      if (channelClauses.length === 0) {
        return {
          kind: 'local_error',
          replyText: `Group "${matches[0].name}" has no valid channels on Bus ${state.busIndex}.`,
        };
      }
      expandedClauses.push(...channelClauses);
      anyExpanded = true;
      continue;
    }

    // 4. Check if >=2 custom groups match the target phrase equally (without hijacking "me" or exact channels)
    if (busGroups.length >= 2 && !isReservedMeName(directive.targetText)) {
      const sourceCheck = resolveSourceQuery(directive.targetText, state.sources, {
        allowMe: false,
      });
      if (sourceCheck.matchedBy !== 'exact' && sourceCheck.matchedBy !== 'direct') {
        const partialGroups = matchCustomGroups(directive.targetText, busGroups, {
          allowPartial: true,
        });
        if (partialGroups.length >= 2) {
          return {
            kind: 'local_ambiguous',
            prompt: 'Which custom group?',
            options: buildGroupAmbiguityOptions(partialGroups, (groupName) =>
              rebuildFullCommandReplacingClause(i, formatDirectiveForGroup(directive, groupName)),
            ),
          };
        }
      }
    }

    expandedClauses.push(clause);
  }

  if (!anyExpanded) {
    return { kind: 'passthrough' };
  }

  return {
    kind: 'translated_mix',
    translatedText: expandedClauses.join(', '),
  };
}

/**
 * Evaluates a `/mix` chat prompt on the phone BEFORE any network/console call:
 * 1. Typed "undo" when the latest bus action was a local app-setting change
 * 2. Local app-setting commands (Me channel, create/edit/rename/delete custom groups)
 * 3. Custom-group mix adjustment translation (to explicit channel `mix_chat` clauses)
 * 4. Passthrough for all existing console mix commands
 */
export function interceptMixChatCommand(
  rawText: string,
  state: MixChatCommandState,
): MixChatInterceptResult {
  const trimmed = rawText.trim();
  if (!trimmed || !isValidBusIndex(state.busIndex)) {
    return { kind: 'passthrough' };
  }

  // Quick Actions ("More Me (+2 dB)", "Less Click (-2 dB)") always go straight to mix execution
  if (state.origin === 'quick-action') {
    return { kind: 'passthrough' };
  }

  // 1. Typed "undo" right after a local app-setting change undoes that local change
  if (isTypedUndoRequest(trimmed)) {
    if (state.latestAction?.kind === 'local') {
      return { kind: 'local_undo', rollbackId: state.latestAction.rollbackId };
    }
    return { kind: 'passthrough' };
  }

  const cleaned = stripLeadingPolite(trimmed);

  // 2. Set Me channel
  const setMe = tryHandleSetMe(cleaned, state);
  if (setMe) return setMe;

  // Level changes always use the mix path, never group membership editing.
  const levelEdit =
    /^add\s+(.+?)\s+to\s+(.+)$/i.exec(cleaned) ??
    /^remove\s+(.+?)\s+from\s+(.+)$/i.exec(cleaned);
  const isLevelChange = Boolean(
    levelEdit &&
      (isPureDeltaAmountText(levelEdit[1]) || isPureDeltaAmountText(levelEdit[2])),
  );

  // 3. Edit / delete custom groups (checked before create so "add X to the Y group" never hits create)
  const fallback: GroupEditFallback = { declined: false };
  if (!isLevelChange) {
    for (const handler of [
      tryHandleAddMembers,
      tryHandleRemoveMembers,
      tryHandleRenameGroup,
      tryHandleDeleteGroup,
    ]) {
      const result = handler(cleaned, state, fallback);
      if (result) return result;
      if (fallback.declined) break;
    }

    // 4. Create custom group
    if (!fallback.declined) {
      const createGroup = tryHandleCreateGroup(cleaned, state);
      if (createGroup) return createGroup;
    }
  }

  // 5. Translate custom-group mix adjustments into standard mix_chat clauses
  const translated = translateCustomGroupMixCommand(trimmed, state);
  if ((isLevelChange || fallback.declined) && translated.kind === 'local_error') {
    return { kind: 'passthrough' };
  }
  return translated;
}

/**
 * Reverts a single phone-local app-setting change with conflict detection so newer edits
 * (from chat or the manual Options / Group Editor UI) are never silently overwritten.
 */
export function applyLocalSettingUndo(
  record: LocalSettingUndoRecord,
  currentState: {
    busIndex: number;
    sources: MixSourceInfo[];
    prefs: MixPreferences;
    groupsByBus: CustomGroupsByBus;
    inferredMeSourceIds: string[];
  },
): LocalUndoOutcome {
  if (record.busIndex !== currentState.busIndex) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      replyText: `That change belongs to Bus ${record.busIndex}, not Bus ${currentState.busIndex}.`,
    };
  }

  if (record.undone) {
    return {
      ok: false,
      code: 'ALREADY_UNDONE',
      replyText: 'That change has already been undone.',
    };
  }

  const busIndex = currentState.busIndex;
  const action = record.action;

  if (action.kind === 'set_me') {
    const curExplicit = currentState.prefs.meMappingByBus[busIndex];
    if (!arraysEqual(curExplicit, action.afterExplicit)) {
      return {
        ok: false,
        code: 'CONFLICT',
        replyText:
          'Me channel was changed again afterward. Undo the newer change first (or update it in Options).',
      };
    }

    const nextMeMap = { ...currentState.prefs.meMappingByBus };
    let restoredDesc: string;
    if (action.beforeExplicit && action.beforeExplicit.length > 0) {
      nextMeMap[busIndex] = [...action.beforeExplicit];
      restoredDesc = formatNameList(describeSourceIds(action.beforeExplicit, currentState.sources));
    } else {
      delete nextMeMap[busIndex];
      const autoNames = describeSourceIds(currentState.inferredMeSourceIds, currentState.sources);
      restoredDesc =
        autoNames.length > 0
          ? `automatic (${formatNameList(autoNames)})`
          : 'automatic';
    }

    return {
      ok: true,
      nextPrefs: {
        ...currentState.prefs,
        meMappingByBus: nextMeMap,
      },
      replyText: `Undone on Bus ${busIndex}: restored Me channel to ${restoredDesc}.`,
    };
  }

  const busGroups = currentState.groupsByBus[busIndex] ?? [];

  if (action.kind === 'create_group') {
    const existing = busGroups.find((g) => g.id === action.createdGroup.id);
    if (!existing || !groupsEqual(existing, action.createdGroup)) {
      return {
        ok: false,
        code: 'CONFLICT',
        replyText: `Group "${action.createdGroup.name}" was modified or deleted afterward. Undo the newer change first.`,
      };
    }

    const nextList = busGroups.filter((g) => g.id !== action.createdGroup.id);
    const nextGroupsByBus: CustomGroupsByBus = { ...currentState.groupsByBus };
    if (nextList.length === 0) {
      delete nextGroupsByBus[busIndex];
    } else {
      nextGroupsByBus[busIndex] = nextList;
    }

    return {
      ok: true,
      nextGroupsByBus,
      replyText: `Undone on Bus ${busIndex}: removed group "${action.createdGroup.name}".`,
    };
  }

  if (action.kind === 'update_group') {
    const existingIdx = busGroups.findIndex((g) => g.id === action.afterGroup.id);
    const existing = existingIdx >= 0 ? busGroups[existingIdx] : undefined;
    if (!existing || !groupsEqual(existing, action.afterGroup)) {
      return {
        ok: false,
        code: 'CONFLICT',
        replyText: `Group "${action.afterGroup.name}" was changed again afterward. Undo the newer change first.`,
      };
    }

    // If undoing a rename, ensure no other group took the previous name in the meantime
    if (
      action.beforeGroup.name.trim().toLowerCase() !==
      action.afterGroup.name.trim().toLowerCase()
    ) {
      const nameClash = findDuplicateGroupName(
        action.beforeGroup.name,
        busGroups,
        action.afterGroup.id,
      );
      if (nameClash) {
        return {
          ok: false,
          code: 'CONFLICT',
          replyText: `Cannot restore name "${action.beforeGroup.name}" because another group with that name was created afterward.`,
        };
      }
    }

    const restored = cloneGroup(action.beforeGroup);
    const nextList = busGroups.map((g, idx) => (idx === existingIdx ? restored : g));
    const nextGroupsByBus: CustomGroupsByBus = {
      ...currentState.groupsByBus,
      [busIndex]: nextList,
    };

    const restoredNames = describeSourceIds(restored.sourceIds, currentState.sources);
    const wasRename = action.beforeGroup.name !== action.afterGroup.name;
    return {
      ok: true,
      nextGroupsByBus,
      replyText: wasRename
        ? `Undone on Bus ${busIndex}: renamed group back to "${restored.name}".`
        : `Undone on Bus ${busIndex}: restored "${restored.name}" (${formatNameList(restoredNames)}).`,
    };
  }

  // delete_group
  const idExists = busGroups.some((g) => g.id === action.deletedGroup.id);
  const nameExists = findDuplicateGroupName(action.deletedGroup.name, busGroups);
  if (idExists || nameExists) {
    return {
      ok: false,
      code: 'CONFLICT',
      replyText: `A group named "${nameExists?.name ?? action.deletedGroup.name}" already exists on Bus ${busIndex}. Remove or undo that newer group first.`,
    };
  }

  const insertAt = Math.max(0, Math.min(action.deletedIndex, busGroups.length));
  const restored = cloneGroup(action.deletedGroup);
  const nextList = [
    ...busGroups.slice(0, insertAt),
    restored,
    ...busGroups.slice(insertAt),
  ];
  const nextGroupsByBus: CustomGroupsByBus = {
    ...currentState.groupsByBus,
    [busIndex]: nextList,
  };

  return {
    ok: true,
    nextGroupsByBus,
    replyText: `Undone on Bus ${busIndex}: restored group "${restored.name}".`,
  };
}

export type OrchestratedChatResult =
  | {
      kind: 'local_message';
      message: MixChatMessage;
    }
  | {
      kind: 'local_undone';
      rollbackId: string;
      message: MixChatMessage;
    }
  | {
      kind: 'local_undo_error';
      rollbackId: string;
      code: 'NOT_FOUND' | 'ALREADY_UNDONE' | 'CONFLICT';
      message: MixChatMessage;
    }
  | {
      kind: 'console_response';
      response: MixActionResponse;
      sentText: string;
    };

export type OrchestratedUndoResult =
  | {
      kind: 'local_undone';
      rollbackId: string;
      message: MixChatMessage;
    }
  | {
      kind: 'local_undo_error';
      rollbackId: string;
      code: 'NOT_FOUND' | 'ALREADY_UNDONE' | 'CONFLICT';
      message: MixChatMessage;
    }
  | {
      kind: 'console_undo_response';
      rollbackId: string;
      response: MixActionResponse;
    };

export interface MixChatOrchestratorContext {
  busIndex: number;
  sources: MixSourceInfo[];
  prefs: MixPreferences;
  groupsByBus: CustomGroupsByBus;
  inferredMeSourceIds: string[];
  setPrefs: (next: MixPreferences) => void;
  setGroupsByBus: (next: CustomGroupsByBus) => void;
  sendMixChat: (params: {
    busIndex: number;
    text: string;
    meSourceIds: string[];
    stepSizeDb: number;
    origin: MixOrigin;
  }) => Promise<MixActionResponse>;
  undoConsole: (busIndex: number, rollbackId: string) => Promise<MixActionResponse>;
}

/**
 * Shared client-side orchestrator used by `useMixSession` (for both live bridge and Demo Mode).
 * Intercepts phone-local app settings and their Undo with zero console/bridge writes,
 * translates custom-group mix adjustments into standard `mix_chat` requests, and tracks
 * per-bus ordering between local setting changes and console mix changes for typed "undo".
 */
export class MixChatOrchestrator {
  private readonly localUndoById = new Map<string, LocalSettingUndoRecord>();
  private readonly timelineByBus = new Map<number, ChatTimelineEntry[]>();
  private readonly undoneConsoleIds = new Set<string>();

  recordConsoleAction(busIndex: number, rollbackId: string): void {
    if (!rollbackId || !isValidBusIndex(busIndex)) return;
    const list = this.timelineByBus.get(busIndex) ?? [];
    if (list.some((entry) => entry.kind === 'console' && entry.rollbackId === rollbackId)) {
      return;
    }
    list.push({ kind: 'console', rollbackId });
    this.timelineByBus.set(busIndex, list.slice(-150));
  }

  markConsoleUndone(rollbackId: string): void {
    if (!rollbackId) return;
    this.undoneConsoleIds.add(rollbackId);
  }

  isLocalRollbackId(rollbackId: string): boolean {
    return this.localUndoById.has(rollbackId);
  }

  getLatestNonUndoneAction(busIndex: number): ChatTimelineEntry | null {
    const list = this.timelineByBus.get(busIndex);
    if (!list || list.length === 0) return null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i];
      if (entry.kind === 'local') {
        const rec = this.localUndoById.get(entry.rollbackId);
        if (rec && !rec.undone) return entry;
      } else if (!this.undoneConsoleIds.has(entry.rollbackId)) {
        return entry;
      }
    }
    return null;
  }

  async executePrompt(
    rawText: string,
    origin: MixOrigin,
    ctx: MixChatOrchestratorContext,
  ): Promise<OrchestratedChatResult> {
    const latestAction = this.getLatestNonUndoneAction(ctx.busIndex);
    const intercepted = interceptMixChatCommand(rawText, {
      busIndex: ctx.busIndex,
      sources: ctx.sources,
      prefs: ctx.prefs,
      groupsByBus: ctx.groupsByBus,
      inferredMeSourceIds: ctx.inferredMeSourceIds,
      stepSizeDb: ctx.prefs.quickStepDb,
      origin,
      latestAction,
    });

    const now = new Date().toISOString();

    if (intercepted.kind === 'local_applied') {
      if (intercepted.nextPrefs) {
        ctx.setPrefs(intercepted.nextPrefs);
      }
      if (intercepted.nextGroupsByBus) {
        ctx.setGroupsByBus(intercepted.nextGroupsByBus);
      }
      this.localUndoById.set(intercepted.undoRecord.rollbackId, intercepted.undoRecord);
      const list = this.timelineByBus.get(ctx.busIndex) ?? [];
      list.push({ kind: 'local', rollbackId: intercepted.undoRecord.rollbackId });
      this.timelineByBus.set(ctx.busIndex, list.slice(-150));

      return {
        kind: 'local_message',
        message: {
          id: nextLocalId('con-local'),
          role: 'console',
          timestamp: now,
          busIndex: ctx.busIndex,
          text: intercepted.replyText,
          rollbackId: intercepted.undoRecord.rollbackId,
          canUndo: true,
          undone: false,
        },
      };
    }

    if (intercepted.kind === 'local_noop') {
      return {
        kind: 'local_message',
        message: {
          id: nextLocalId('con-local'),
          role: 'console',
          timestamp: now,
          busIndex: ctx.busIndex,
          text: intercepted.replyText,
        },
      };
    }

    if (intercepted.kind === 'local_error') {
      return {
        kind: 'local_message',
        message: {
          id: nextLocalId('con-local-err'),
          role: 'console',
          timestamp: now,
          busIndex: ctx.busIndex,
          text: intercepted.replyText,
          error: true,
        },
      };
    }

    if (intercepted.kind === 'local_ambiguous') {
      return {
        kind: 'local_message',
        message: {
          id: nextLocalId('con-local-ambig'),
          role: 'console',
          timestamp: now,
          busIndex: ctx.busIndex,
          text: intercepted.prompt,
          clarification: {
            prompt: intercepted.prompt,
            options: intercepted.options,
            resolved: false,
          },
        },
      };
    }

    if (intercepted.kind === 'local_undo') {
      const undoOutcome = await this.executeUndo(intercepted.rollbackId, ctx);
      if (undoOutcome.kind === 'local_undone') {
        return {
          kind: 'local_undone',
          rollbackId: undoOutcome.rollbackId,
          message: undoOutcome.message,
        };
      }
      if (undoOutcome.kind === 'local_undo_error') {
        return {
          kind: 'local_undo_error',
          rollbackId: undoOutcome.rollbackId,
          code: undoOutcome.code,
          message: undoOutcome.message,
        };
      }
      return {
        kind: 'console_response',
        response: undoOutcome.response,
        sentText: rawText.trim(),
      };
    }

    const sentText =
      intercepted.kind === 'translated_mix' ? intercepted.translatedText : rawText.trim();
    const customMe = ctx.prefs.meMappingByBus[ctx.busIndex];
    const effectiveMeSourceIds =
      Array.isArray(customMe) && customMe.length > 0 ? customMe : ctx.inferredMeSourceIds;

    const response = await ctx.sendMixChat({
      busIndex: ctx.busIndex,
      text: sentText,
      meSourceIds: effectiveMeSourceIds,
      stepSizeDb: ctx.prefs.quickStepDb,
      origin,
    });

    if (response.ok && response.historyEntry) {
      if (response.historyEntry.revertsRollbackId) {
        this.markConsoleUndone(response.historyEntry.revertsRollbackId);
      } else if (
        response.historyEntry.rollbackId &&
        response.historyEntry.origin !== 'undo' &&
        response.historyEntry.changes.length > 0
      ) {
        this.recordConsoleAction(ctx.busIndex, response.historyEntry.rollbackId);
      }
    }

    return {
      kind: 'console_response',
      response,
      sentText,
    };
  }

  async executeUndo(
    rollbackId: string,
    ctx: Pick<
      MixChatOrchestratorContext,
      | 'busIndex'
      | 'sources'
      | 'prefs'
      | 'groupsByBus'
      | 'inferredMeSourceIds'
      | 'setPrefs'
      | 'setGroupsByBus'
      | 'undoConsole'
    >,
  ): Promise<OrchestratedUndoResult> {
    const localRecord = this.localUndoById.get(rollbackId);
    if (localRecord) {
      const outcome = applyLocalSettingUndo(localRecord, {
        busIndex: ctx.busIndex,
        sources: ctx.sources,
        prefs: ctx.prefs,
        groupsByBus: ctx.groupsByBus,
        inferredMeSourceIds: ctx.inferredMeSourceIds,
      });

      const now = new Date().toISOString();
      if (outcome.ok) {
        localRecord.undone = true;
        if (outcome.nextPrefs) {
          ctx.setPrefs(outcome.nextPrefs);
        }
        if (outcome.nextGroupsByBus) {
          ctx.setGroupsByBus(outcome.nextGroupsByBus);
        }
        return {
          kind: 'local_undone',
          rollbackId,
          message: {
            id: nextLocalId('con-local-undo'),
            role: 'console',
            timestamp: now,
            busIndex: ctx.busIndex,
            text: outcome.replyText,
          },
        };
      }

      return {
        kind: 'local_undo_error',
        rollbackId,
        code: outcome.code,
        message: {
          id: nextLocalId('con-local-undo-err'),
          role: 'console',
          timestamp: now,
          busIndex: ctx.busIndex,
          text: outcome.replyText,
          error: true,
        },
      };
    }

    const response = await ctx.undoConsole(ctx.busIndex, rollbackId);
    if ((response.ok && response.historyEntry) || (!response.ok && response.code === 'ALREADY_UNDONE')) {
      this.markConsoleUndone(rollbackId);
    }
    return {
      kind: 'console_undo_response',
      rollbackId,
      response,
    };
  }
}
