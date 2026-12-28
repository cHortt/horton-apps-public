import {
  MIX_EAR_SAFETY_MAX_DB,
  MIX_INFINITY_DB,
  MIX_MAX_REQUEST_DELTA_DB,
  MIX_MIN_LEVEL_DB,
  computeSafeTargetSendLevel,
} from './sandbox';
import type {
  MixClarificationOption,
  MixIntentAction,
  MixIntentContext,
  MixIntentResolver,
  MixResolveResult,
  MixSourceInfo,
} from './types';

export function normalizeMixText(input: string): string {
  return input
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9.+\-\s/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const normalizeText = normalizeMixText;

/**
 * Alias definitions mapping spoken/typed stage shorthand to matching channel name patterns.
 */
const SOURCE_ALIAS_RULES: Array<{
  terms: string[];
  /** Matches against normalized source name */
  matchPatterns: RegExp[];
  /** Friendly group name for ambiguity prompts */
  categoryLabel: string;
}> = [
  {
    terms: ['click', 'metronome', 'tempo', 'click track'],
    matchPatterns: [/\bclick\b/],
    categoryLabel: 'click',
  },
  {
    terms: ['guide', 'cue', 'cues', 'md guide'],
    matchPatterns: [/\bguide\b/, /\bcue\b/],
    categoryLabel: 'guide',
  },
  {
    terms: ['talkback', 'tb', 'md', 'music director', 'comms'],
    matchPatterns: [/\btalkback\b/, /\bmd\b/, /\btb\b/],
    categoryLabel: 'talkback',
  },
  {
    terms: ['piano', 'grand', 'grand piano', 'nord', 'stage piano'],
    matchPatterns: [/\bpiano\b/, /\bkeys\b/, /\bnord\b/, /\brhodes\b/],
    categoryLabel: 'piano',
  },
  {
    terms: ['keys', 'keyboard', 'keyboards', 'key', 'kb'],
    matchPatterns: [/\bkeys?\b/, /\bpiano\b/, /\bsynth\b/, /\borgan\b/, /\brhodes\b/],
    categoryLabel: 'keys',
  },
  {
    terms: ['synth', 'pad', 'pads', 'synthesizer'],
    matchPatterns: [/\bsynth\b/, /\bpad\b/],
    categoryLabel: 'synth',
  },
  {
    terms: ['organ', 'b3', 'hammond'],
    matchPatterns: [/\borgan\b/, /\bb3\b/],
    categoryLabel: 'organ',
  },
  {
    terms: ['acoustic', 'acoustic guitar', 'acoustic gtr', 'ac gtr', 'ag'],
    matchPatterns: [/\bacoustic\b/, /\bac\s*gtr\b/, /\bag\b/],
    categoryLabel: 'acoustic guitar',
  },
  {
    terms: ['electric', 'electric guitar', 'electric gtr', 'el gtr', 'eg', 'lead guitar', 'lead gtr'],
    matchPatterns: [/\belectric\b/, /\bel\s*gtr\b/, /\beg\b/, /\blead\s*gtr\b/],
    categoryLabel: 'electric guitar',
  },
  {
    terms: ['guitar', 'guitars', 'gtr', 'gtrs'],
    matchPatterns: [/\bguitar\b/, /\bgtr\b/, /\bacoustic\b/, /\belectric\b/, /\bbaritone\b/],
    categoryLabel: 'guitar',
  },
  {
    terms: ['bass', 'bass guitar', 'sub bass', 'bass gtr'],
    matchPatterns: [/\bbass\b/],
    categoryLabel: 'bass',
  },
  {
    terms: ['kick', 'kick drum', 'bd', 'bass drum'],
    matchPatterns: [/\bkick\b/, /\bbd\b/],
    categoryLabel: 'kick',
  },
  {
    terms: ['snare', 'snare drum', 'sd'],
    matchPatterns: [/\bsnare\b/, /\bsd\b/],
    categoryLabel: 'snare',
  },
  {
    terms: ['hi hat', 'hihat', 'hat', 'hats', 'hh'],
    matchPatterns: [/\bhi[\s-]?hat\b/, /\bhat\b/],
    categoryLabel: 'hi-hat',
  },
  {
    terms: ['overhead', 'overheads', 'oh', 'cymbals'],
    matchPatterns: [/\boverhead\b/, /\boh\b/, /\bcymbal\b/],
    categoryLabel: 'overheads',
  },
  {
    terms: ['tom', 'toms'],
    matchPatterns: [/\btom\b/],
    categoryLabel: 'toms',
  },
  {
    terms: ['percussion', 'perc', 'shaker', 'cajon'],
    matchPatterns: [/\bperc/, /\bshaker\b/, /\bcajon\b/],
    categoryLabel: 'percussion',
  },
  {
    terms: ['drums', 'drum', 'kit', 'drum kit'],
    matchPatterns: [/\bdrum/, /\bkick\b/, /\bsnare\b/, /\boverhead\b/, /\bhi[\s-]?hat\b/, /\btom\b/],
    categoryLabel: 'drums',
  },
  {
    terms: ['lead', 'lead vocal', 'lead vox', 'worship leader', 'wl'],
    matchPatterns: [/\blead\s*(voc|vox)\b/, /\bworship\s*lead/],
    categoryLabel: 'lead vocal',
  },
  {
    terms: ['bgv', 'bgvs', 'harmony', 'harmonies', 'backing vocals', 'background vocals'],
    matchPatterns: [/\bbgv\b/, /\bbgv\s*\d/, /\bharmony\b/, /\bbacking\b/],
    categoryLabel: 'BGVs',
  },
  {
    terms: ['choir'],
    matchPatterns: [/\bchoir\b/],
    categoryLabel: 'choir',
  },
  {
    terms: ['vocal', 'vocals', 'vox', 'singers', 'voices'],
    matchPatterns: [/\bvocal\b/, /\bvox\b/, /\bbgv\b/, /\bchoir\b/, /\bhost\s*mic\b/],
    categoryLabel: 'vocal',
  },
  {
    terms: ['tracks', 'track', 'loop', 'loops', 'multitracks', 'ableton'],
    matchPatterns: [/\btracks?\b/, /\bloop\b/, /\bableton\b/],
    categoryLabel: 'tracks',
  },
  {
    terms: ['playback', 'media', 'house music', 'propresenter'],
    matchPatterns: [/\bplayback\b/, /\bmedia\b/],
    categoryLabel: 'playback',
  },
  {
    terms: ['ambient', 'room', 'room mics', 'crowd', 'audience'],
    matchPatterns: [/\bambient\b/, /\broom\b/, /\bcrowd\b/, /\baudience\b/],
    categoryLabel: 'ambient mics',
  },
];

export interface LogicalSourceGroup {
  key: string;
  label: string;
  sources: MixSourceInfo[];
}

/**
 * Collapses stereo-paired sources (e.g. Keys L + Keys R via stereoPairId or L/R naming)
 * into a single logical source so "more piano" adjusts both sides together without triggering ambiguity.
 */
export function groupStereoPairs(sources: MixSourceInfo[]): LogicalSourceGroup[] {
  const visited = new Set<string>();
  const byId = new Map(sources.map((s) => [s.id, s]));
  const groups: LogicalSourceGroup[] = [];

  for (const src of sources) {
    if (visited.has(src.id)) continue;
    visited.add(src.id);

    // 1. Explicit stereoPairId match
    if (src.stereoPairId && byId.has(src.stereoPairId) && !visited.has(src.stereoPairId)) {
      const partner = byId.get(src.stereoPairId)!;
      visited.add(partner.id);
      const baseLabel = src.name.replace(/\s+(L|R|Left|Right)$/i, '').trim() || src.name;
      groups.push({
        key: `${src.id}+${partner.id}`,
        label: `${baseLabel} L/R`,
        sources: [src, partner],
      });
      continue;
    }

    // 2. Implicit adjacent L/R pair (e.g. "Piano L" & "Piano R")
    const lMatch = /^(.+?)\s+(L|Left)$/i.exec(src.name.trim());
    if (lMatch) {
      const stem = lMatch[1].trim().toLowerCase();
      const partner = sources.find(
        (cand) =>
          !visited.has(cand.id) &&
          cand.kind === src.kind &&
          /^(.+?)\s+(R|Right)$/i.test(cand.name.trim()) &&
          cand.name
            .trim()
            .replace(/\s+(R|Right)$/i, '')
            .trim()
            .toLowerCase() === stem,
      );
      if (partner) {
        visited.add(partner.id);
        groups.push({
          key: `${src.id}+${partner.id}`,
          label: `${lMatch[1].trim()} L/R`,
          sources: [src, partner],
        });
        continue;
      }
    }

    groups.push({
      key: src.id,
      label: src.name,
      sources: [src],
    });
  }

  return groups;
}

export interface ParsedMixDirective {
  kind: 'delta' | 'absolute' | 'mute' | 'unmute';
  deltaDb?: number;
  targetDb?: number;
  targetText: string;
  includeAllMatches: boolean;
  verbPhrase: string;
}

type ParsedDirective = ParsedMixDirective;

export function parseMixDirectiveClause(
  rawClause: string,
  defaultStepDb: number,
): ParsedMixDirective | null {
  return parseSingleClause(rawClause, defaultStepDb);
}

function parseSingleClause(rawClause: string, defaultStepDb: number): ParsedDirective | null {
  const norm = normalizeText(rawClause);
  if (!norm) return null;

  // Check if musician explicitly said "both" or "all"
  const includeAllMatches = /\b(both|all)\b/.test(norm);

  // 1. Unmute / turn on / bring back
  const unmuteRe = /\b(unmute|turn\s+on|enable|bring\s+back|restore|put\s+back)\b/;
  if (unmuteRe.test(norm)) {
    const targetText = norm
      .replace(/\b(please|can\s+i\s+get|can\s+you|i\s+need|in\s+my\s+(ears|mix|iem|monitors?)|my\s+mix)\b/g, ' ')
      .replace(unmuteRe, ' ')
      .replace(/\b(the|on|back|both|all)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!targetText) return null;
    return {
      kind: 'unmute',
      targetText,
      includeAllMatches,
      verbPhrase: 'unmute',
    };
  }

  // 2. Mute / turn off / kill / remove
  const muteRe = /\b(mute|turn\s+off|shut\s+off|kill|disable|no\s+more|take\s+out|cut\s+out)\b/;
  if (muteRe.test(norm)) {
    const targetText = norm
      .replace(/\b(please|can\s+i\s+get|can\s+you|i\s+need|in\s+my\s+(ears|mix|iem|monitors?)|my\s+mix)\b/g, ' ')
      .replace(muteRe, ' ')
      .replace(/\b(the|off|out|of|both|all)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!targetText) return null;
    return {
      kind: 'mute',
      targetText,
      includeAllMatches,
      verbPhrase: 'mute',
    };
  }

  // 3. Explicit absolute level: "set click to -6 dB", "put bass at -4"
  const absRe = /\b(?:set|put)\s+(.+?)\s+(?:to|at)\s+([+-]?\d+(?:\.\d+)?)\s*(?:db)?\b/;
  const absMatch = absRe.exec(norm);
  if (absMatch) {
    const targetDb = Number.parseFloat(absMatch[2]);
    const targetText = absMatch[1]
      .replace(/\b(the|my|please)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (targetText && Number.isFinite(targetDb)) {
      return {
        kind: 'absolute',
        targetDb,
        targetText,
        includeAllMatches,
        verbPhrase: `set to ${targetDb} dB`,
      };
    }
  }

  // 4. Relative dB adjustment (explicit numeric or qualitative step)
  const upSignal =
    /\b(more|up|louder|higher|boost|raise|increase|bring\s+up|turn\s+up|push|crank|bump|add)\b/;
  const downSignal =
    /\b(less|down|quieter|softer|lower|cut|drop|reduce|bring\s+down|turn\s+down|pull\s+back|back\s+off|bury|tuck)\b/;

  // Check explicit signed or unsigned dB value: "+3 dB", "-4 db", "up 5 dB", "by 2.5 dB"
  const explicitSignedRe = /([+-]\s*\d+(?:\.\d+)?)\s*(?:db)?\b/;
  const explicitMagnitudeRe = /\b(?:by\s+)?(\d+(?:\.\d+)?)\s*db\b|\b(?:up|down|more|less|boost|cut|drop|raise|lower)\s+(\d+(?:\.\d+)?)\b/;

  let direction: 1 | -1 | null = null;
  let magnitude: number | null = null;

  const signedMatch = explicitSignedRe.exec(norm);
  if (signedMatch) {
    const val = Number.parseFloat(signedMatch[1].replace(/\s+/g, ''));
    if (Number.isFinite(val) && val !== 0) {
      direction = val > 0 ? 1 : -1;
      magnitude = Math.abs(val);
    }
  }

  if (direction === null) {
    const hasUp = upSignal.test(norm);
    const hasDown = downSignal.test(norm);
    if (hasUp && !hasDown) direction = 1;
    else if (hasDown && !hasUp) direction = -1;
    else if (hasUp && hasDown) {
      // e.g. "a little more" vs "a little less"
      direction = norm.lastIndexOf('less') > norm.lastIndexOf('more') ? -1 : 1;
    }
  }

  if (direction === null) return null;

  if (magnitude === null) {
    const magMatch = explicitMagnitudeRe.exec(norm);
    if (magMatch) {
      const parsed = Number.parseFloat(magMatch[1] ?? magMatch[2] ?? '');
      if (Number.isFinite(parsed) && parsed > 0) {
        magnitude = parsed;
      }
    }
  }

  if (magnitude === null) {
    // Qualitative step sizes:
    // ±1 dB: a touch / a little / a bit / slightly / hair / tad / tiny bit
    // ±4 dB: a lot / way more / way less / much more / much less / crank / bury / big
    // ±2 dB: default ("more" / "less")
    if (/\b(a\s+lot|way\s+(?:more|less|up|down|louder|quieter)|much\s+(?:more|less|louder|quieter)|crank|bury|big\s+(?:boost|cut)|tons?\s+of)\b/.test(norm)) {
      magnitude = 4;
    } else if (/\b(a\s+touch|touch\s+of|a\s+little|little\s+bit|a\s+bit|slightly|slight|tiny\s+bit|a\s+hair|a\s+tad|just\s+a\s+bit|nudge)\b/.test(norm)) {
      magnitude = 1;
    } else {
      magnitude = defaultStepDb;
    }
  }

  const deltaDb = direction * magnitude;

  // Strip command/filler words to isolate the target source phrase
  let targetText = norm
    .replace(explicitSignedRe, ' ')
    .replace(explicitMagnitudeRe, ' ')
    .replace(/\b(please|can\s+i\s+get|can\s+i\s+have|could\s+i\s+get|can\s+you|i\s+need|give\s+me|send\s+me|in\s+my\s+(ears|mix|iem|monitors?)|my\s+ears|my\s+mix)\b/g, ' ')
    .replace(/\b(a\s+lot\s+of|a\s+lot|a\s+touch\s+of|a\s+touch|a\s+little\s+bit\s+of|a\s+little\s+bit|a\s+little|a\s+bit\s+of|a\s+bit|just\s+a\s+bit|tiny\s+bit|a\s+hair|a\s+tad|slightly|slight|way|much|big|tons?\s+of)\b/g, ' ')
    .replace(/\b(bring\s+up|turn\s+up|bring\s+down|turn\s+down|pull\s+back|back\s+off)\b/g, ' ')
    .replace(/\b(more|less|up|down|louder|quieter|softer|higher|lower|boost|raise|increase|push|crank|bump|add|cut|drop|reduce|bury|tuck|nudge)\b/g, ' ')
    .replace(/\b(the|of|by|db|some|both|all|please|thanks|thank\s+you)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Keep "me" / "myself" / "my voice" / "my mic" intact
  if (!targetText && /\b(me|myself|my\s+voice|my\s+mic)\b/.test(norm)) {
    targetText = 'me';
  }

  if (!targetText) return null;

  const verbPhrase =
    direction > 0
      ? magnitude >= 4
        ? 'a lot more'
        : magnitude <= 1
          ? 'a little more'
          : 'more'
      : magnitude >= 4
        ? 'a lot less'
        : magnitude <= 1
          ? 'a little less'
          : 'less';

  return {
    kind: 'delta',
    deltaDb,
    targetText,
    includeAllMatches,
    verbPhrase,
  };
}

export interface SourceQueryMatch {
  groups: LogicalSourceGroup[];
  categoryLabel: string;
  isMe?: boolean;
  matchedBy: 'me' | 'direct' | 'exact' | 'alias' | 'token' | 'none';
  aliasCategoryLabel?: string;
}

/**
 * Shared channel & category matcher reused by both LocalRuleResolver and phone-local
 * /mix chat commands (Me mapping, custom group creation/editing).
 * Excludes unused channels except when referenced explicitly by direct index (e.g. "ch 14").
 */
export function resolveSourceQuery(
  rawQuery: string,
  sources: MixSourceInfo[],
  options?: {
    meSourceIds?: string[];
    allowMe?: boolean;
    /**
     * When true (used by category-based custom group chat commands), exact alias categories
     * take precedence over single substring matches and exclude talkback stems unless requested.
     * Defaults to false so LocalRuleResolver preserves its original matching order and rules.
     */
    preferAliasCategory?: boolean;
  },
): SourceQueryMatch {
  const targetText = normalizeText(rawQuery);
  if (!targetText) {
    return { groups: [], categoryLabel: '', matchedBy: 'none' };
  }

  const preferAliasCategory = options?.preferAliasCategory === true;
  const activeSources = sources.filter((s) => !s.isUnused);
  const allSources = activeSources.length > 0 ? activeSources : sources;
  const groups = groupStereoPairs(allSources);

  // 1. "me" / "myself" / "my voice" / "my mic"
  if (
    options?.allowMe !== false &&
    /^(me|myself|my\s+voice|my\s+mic|my\s+vocal|my\s+instrument)$/.test(targetText)
  ) {
    const meSet = new Set(options?.meSourceIds ?? []);
    let meGroups = groups.filter((g) => g.sources.some((s) => meSet.has(s.id)));
    if (meGroups.length === 0 && meSet.size > 0) {
      meGroups = groupStereoPairs(sources.filter((s) => meSet.has(s.id)));
    }
    return { groups: meGroups, categoryLabel: 'Me', isMe: true, matchedBy: 'me' };
  }

  // 2. Direct channel/aux reference: "ch 12", "channel 12", "aux 2"
  const directIdxMatch = /^(ch|channel|aux)\s*([1-9]\d*)$/.exec(targetText);
  if (directIdxMatch) {
    const kind = directIdxMatch[1] === 'aux' ? 'aux' : 'ch';
    const idx = Number.parseInt(directIdxMatch[2], 10);
    const id = `${kind}:${idx}`;
    const matched = sources.find((s) => s.id === id);
    if (matched) {
      return {
        groups: [{ key: matched.id, label: matched.name, sources: [matched] }],
        categoryLabel: matched.name,
        matchedBy: 'direct',
      };
    }
  }

  // 3. Exact full-label match (case-insensitive, ignoring L/R suffix)
  const exactMatches = groups.filter((g) => {
    const cleanLabel = normalizeText(g.label.replace(/\bl\/r\b/i, ''));
    const fullLabel = normalizeText(g.label);
    return (
      fullLabel === targetText ||
      cleanLabel === targetText ||
      g.sources.some((s) => normalizeText(s.name) === targetText)
    );
  });
  if (exactMatches.length > 0) {
    return { groups: exactMatches, categoryLabel: targetText, matchedBy: 'exact' };
  }

  // 4. Token-exact / substring match against channel labels (e.g. "bgv 1", "electric gtr 2", "keys l/r")
  // Preserves original LocalRuleResolver priority over alias categories unless preferAliasCategory is set.
  const tokens = targetText.split(' ').filter((t) => t.length > 0);
  const tokenMatches = groups.filter((g) => {
    const normLabel = normalizeText(g.label);
    return tokens.every((tok) => normLabel.includes(tok));
  });
  if (!preferAliasCategory && tokenMatches.length === 1) {
    return { groups: tokenMatches, categoryLabel: targetText, matchedBy: 'token' };
  }

  // 5. Alias dictionary lookup (longest matching alias term wins)
  let bestAlias: (typeof SOURCE_ALIAS_RULES)[number] | null = null;
  let bestTermLen = 0;
  for (const rule of SOURCE_ALIAS_RULES) {
    for (const term of rule.terms) {
      if (targetText === term && term.length > bestTermLen) {
        bestAlias = rule;
        bestTermLen = term.length;
      }
    }
  }

  if (bestAlias) {
    // Special preference: if the musician asked specifically for "piano" and there is a channel with "piano" or "keys",
    // prefer an exact pattern hit before broader fallback patterns.
    let matchedByPattern = groups.filter((g) => {
      const normLabel = normalizeText(g.label);
      return bestAlias!.matchPatterns.some((rx) => rx.test(normLabel));
    });

    // If the musician didn't ask for tracks/backup, prefer live instrument channels over Tracks/Backup stems
    if (
      matchedByPattern.length > 1 &&
      bestAlias.categoryLabel !== 'tracks' &&
      !/\b(track|tracks|backup|spare|alt)\b/.test(targetText)
    ) {
      const livePrimary = matchedByPattern.filter(
        (g) => !/\b(tracks?|backup|spare|alt)\b/i.test(g.label),
      );
      if (livePrimary.length > 0) {
        matchedByPattern = livePrimary;
      }
    }

    // For category-based app-setting commands, exclude talkback mics (e.g. "Drums TB") unless talkback was requested
    if (
      preferAliasCategory &&
      matchedByPattern.length > 1 &&
      bestAlias.categoryLabel !== 'talkback' &&
      !/\b(tb|talkback|comms)\b/.test(targetText)
    ) {
      const nonTalkback = matchedByPattern.filter(
        (g) => !/\b(tb|talkback)\b/i.test(g.label),
      );
      if (nonTalkback.length > 0) {
        matchedByPattern = nonTalkback;
      }
    }

    if (matchedByPattern.length > 0) {
      return {
        groups: matchedByPattern,
        categoryLabel: bestAlias.categoryLabel,
        matchedBy: 'alias',
        aliasCategoryLabel: bestAlias.categoryLabel,
      };
    }
  }

  // 6. Fallback to token matches if any
  if (tokenMatches.length > 0) {
    return { groups: tokenMatches, categoryLabel: targetText, matchedBy: 'token' };
  }

  return { groups: [], categoryLabel: targetText, matchedBy: 'none' };
}

function resolveTargetGroups(
  targetText: string,
  ctx: MixIntentContext,
): { groups: LogicalSourceGroup[]; categoryLabel: string; isMe?: boolean } {
  return resolveSourceQuery(targetText, ctx.sources, {
    meSourceIds: ctx.meSourceIds,
    allowMe: true,
  });
}

function buildClarificationPrompt(
  directive: ParsedDirective,
  groups: LogicalSourceGroup[],
  categoryLabel: string,
): MixResolveResult {
  const shown = groups.slice(0, 5);
  const makePrompt = (label: string) => {
    if (directive.kind === 'mute') return `mute ${label}`;
    if (directive.kind === 'unmute') return `unmute ${label}`;
    if (directive.kind === 'absolute' && directive.targetDb !== undefined) {
      return `set ${label} to ${directive.targetDb} dB`;
    }
    const delta = directive.deltaDb ?? 2;
    const sign = delta > 0 ? '+' : '';
    return `${label} ${sign}${delta} dB`;
  };

  const options: MixClarificationOption[] = shown.map((g) => ({
    label: g.label,
    sourceIds: g.sources.map((s) => s.id),
    resolvedPrompt: makePrompt(g.label),
  }));

  const allLabel = shown.length === 2 ? 'Both' : 'All';
  options.push({
    label: allLabel,
    sourceIds: shown.flatMap((g) => g.sources.map((s) => s.id)),
    resolvedPrompt:
      directive.kind === 'mute'
        ? `mute all ${categoryLabel}`
        : directive.kind === 'unmute'
          ? `unmute all ${categoryLabel}`
          : directive.kind === 'absolute' && directive.targetDb !== undefined
            ? `set all ${categoryLabel} to ${directive.targetDb} dB`
            : `${directive.deltaDb && directive.deltaDb > 0 ? '+' : ''}${directive.deltaDb ?? 2} dB all ${categoryLabel}`,
  });

  return {
    status: 'ambiguous',
    prompt: `Which ${categoryLabel}?`,
    options,
    resolver: 'local',
  };
}

/**
 * Enforces hard per-request ±6 dB cap and +3 dB ear-safety ceiling on any resolved
 * list of MixIntentActions (whether from LocalRuleResolver, WebhookLlmResolver, or LocalLlmResolver).
 */
export function enforceIntentSafetyCaps(
  actions: MixIntentAction[],
  ctx: MixIntentContext,
): { actions: MixIntentAction[]; notes: string[] } {
  const safeActions: MixIntentAction[] = [];
  const notes: string[] = [];
  const validSourceIds = new Set(ctx.sources.map((s) => s.id));

  for (const action of actions) {
    if (action.type === 'undo' || action.type === 'reset_session') {
      safeActions.push(action);
      continue;
    }

    if (!validSourceIds.has(action.sourceId)) {
      continue;
    }

    const currentSend = ctx.sends[action.sourceId];
    const currentLevel = currentSend?.levelDb ?? MIX_INFINITY_DB;

    if (action.type === 'adjust_send') {
      const calc = computeSafeTargetSendLevel(currentLevel, action.deltaDb);
      if (calc.wasDeltaCapped) {
        notes.push(`Capped change to ±${MIX_MAX_REQUEST_DELTA_DB} dB per request.`);
      }
      if (calc.wasCeilingCapped) {
        notes.push(`Applied +${MIX_EAR_SAFETY_MAX_DB} dB ear-safety ceiling.`);
      }
      safeActions.push({
        type: 'set_send',
        sourceId: action.sourceId,
        kind: action.kind,
        index: action.index,
        levelDb: calc.targetLevelDb,
        // Turning something UP while its send is OFF turns the send ON so the musician hears it
        ...(action.deltaDb > 0 && currentSend && !currentSend.on ? { on: true } : {}),
      });
      continue;
    }

    if (action.type === 'set_send') {
      let safeLevel = action.levelDb;
      if (typeof safeLevel === 'number') {
        if (!Number.isFinite(safeLevel)) {
          safeLevel = undefined;
        } else {
          // Enforce ±6 dB max jump from current level when setting an explicit level via chat/LLM
          const base = currentLevel > MIX_MIN_LEVEL_DB ? currentLevel : -18;
          const requestedDelta = safeLevel - base;
          const calc = computeSafeTargetSendLevel(currentLevel, requestedDelta);
          if (calc.wasDeltaCapped) {
            notes.push(`Capped change to ±${MIX_MAX_REQUEST_DELTA_DB} dB per request.`);
          }
          if (calc.wasCeilingCapped) {
            notes.push(`Applied +${MIX_EAR_SAFETY_MAX_DB} dB ear-safety ceiling.`);
          }
          safeLevel = calc.targetLevelDb;
        }
      }
      safeActions.push({
        type: 'set_send',
        sourceId: action.sourceId,
        kind: action.kind,
        index: action.index,
        ...(safeLevel !== undefined ? { levelDb: safeLevel } : {}),
        ...(typeof action.on === 'boolean' ? { on: action.on } : {}),
      });
    }
  }

  return {
    actions: safeActions,
    notes: Array.from(new Set(notes)),
  };
}

const TYPED_UNDO_RE =
  /^(undo(\s+(that|last|it|my\s+last(\s+change)?))?|never\s*mind|go\s+back|revert(\s+that)?)$/;

export function isTypedUndoRequest(rawText: string): boolean {
  const norm = normalizeText(rawText);
  return Boolean(norm) && TYPED_UNDO_RE.test(norm);
}

/**
 * Deterministic ~1 ms local rule-based resolver for stage IEM requests.
 * Supports source aliases, stereo pairs, ±1/±2/±4 dB steps, ±6 dB per-request cap,
 * +3 dB ear-safety ceiling, mute/unmute, ambiguity prompts, undo, and reset.
 */
export class LocalRuleResolver implements MixIntentResolver {
  readonly name = 'local' as const;

  async resolve(requestText: string, ctx: MixIntentContext): Promise<MixResolveResult> {
    const trimmed = requestText.trim();
    const norm = normalizeText(trimmed);
    if (!norm) {
      return {
        status: 'unresolved',
        message: 'Ask for a mix change like "more piano", "less bass", or "mute click".',
        resolver: 'local',
      };
    }

    // 1. Undo command
    if (TYPED_UNDO_RE.test(norm)) {
      return {
        status: 'resolved',
        actions: [{ type: 'undo' }],
        explanation: 'Undo last change',
        resolver: 'local',
      };
    }

    // 2. Reset to session start command
    if (
      /^(reset(\s+(my\s+)?(mix|ears|bus|all|to\s+start|to\s+session\s+start|to\s+start\s+of\s+session))?|start\s+over|back\s+to\s+(the\s+)?start)$/.test(
        norm,
      )
    ) {
      return {
        status: 'resolved',
        actions: [{ type: 'reset_session' }],
        explanation: 'Reset bus to start of session',
        resolver: 'local',
      };
    }

    // 3. Split compound clauses ("more piano and less bass", "more keys, less click")
    const rawClauses = trimmed
      .split(/\s*(?:,|\band\b|&)\s*/i)
      .map((c) => c.trim())
      .filter(Boolean);

    const clauses = rawClauses.length > 1 ? rawClauses : [trimmed];
    const defaultStep = ctx.stepSizeDb ?? 2;

    const collectedActions: MixIntentAction[] = [];
    const explanations: string[] = [];

    for (const clause of clauses) {
      const directive = parseSingleClause(clause, defaultStep);
      if (!directive) {
        return {
          status: 'unresolved',
          message: `Could not parse "${trimmed}" with local rules.`,
          resolver: 'local',
        };
      }

      const resolved = resolveTargetGroups(directive.targetText, ctx);
      if (resolved.groups.length === 0) {
        if (resolved.isMe) {
          return {
            status: 'unresolved',
            message:
              'No "Me" channel is mapped for this bus yet. Open Options to choose your channel(s).',
            resolver: 'local',
          };
        }
        return {
          status: 'unresolved',
          message: `No channel matching "${directive.targetText}" was found on the console.`,
          resolver: 'local',
        };
      }

      // Ambiguity check: >1 distinct logical group and musician didn't say "me", "both", or "all"
      if (resolved.groups.length > 1 && !resolved.isMe && !directive.includeAllMatches) {
        return buildClarificationPrompt(directive, resolved.groups, resolved.categoryLabel);
      }

      const targetSources = resolved.groups.flatMap((g) => g.sources);
      for (const src of targetSources) {
        if (directive.kind === 'mute') {
          collectedActions.push({
            type: 'set_send',
            sourceId: src.id,
            kind: src.kind,
            index: src.index,
            on: false,
          });
        } else if (directive.kind === 'unmute') {
          collectedActions.push({
            type: 'set_send',
            sourceId: src.id,
            kind: src.kind,
            index: src.index,
            on: true,
          });
        } else if (directive.kind === 'absolute' && directive.targetDb !== undefined) {
          collectedActions.push({
            type: 'set_send',
            sourceId: src.id,
            kind: src.kind,
            index: src.index,
            levelDb: directive.targetDb,
          });
        } else if (directive.kind === 'delta' && directive.deltaDb !== undefined) {
          collectedActions.push({
            type: 'adjust_send',
            sourceId: src.id,
            kind: src.kind,
            index: src.index,
            deltaDb: directive.deltaDb,
          });
        }
      }

      explanations.push(`${directive.verbPhrase} ${resolved.groups.map((g) => g.label).join(', ')}`);
    }

    const { actions: safeActions, notes } = enforceIntentSafetyCaps(collectedActions, ctx);
    if (safeActions.length === 0) {
      return {
        status: 'unresolved',
        message: `Could not map "${trimmed}" to a valid send on Bus ${ctx.busIndex}.`,
        resolver: 'local',
      };
    }

    return {
      status: 'resolved',
      actions: safeActions,
      explanation: explanations.join('; '),
      resolver: 'local',
      ...(notes.length > 0 ? { notes } : {}),
    };
  }
}

/**
 * Future slot for an on-device / LAN local LLM resolver behind the same MixIntentResolver interface.
 */
export class LocalLlmResolver implements MixIntentResolver {
  readonly name = 'local-llm' as const;
  private readonly handler?: (
    requestText: string,
    ctx: MixIntentContext,
  ) => Promise<MixResolveResult>;

  constructor(options?: {
    handler?: (requestText: string, ctx: MixIntentContext) => Promise<MixResolveResult>;
  }) {
    this.handler = options?.handler;
  }

  async resolve(requestText: string, ctx: MixIntentContext): Promise<MixResolveResult> {
    if (!this.handler) {
      return {
        status: 'unresolved',
        message: 'Local LLM resolver is not configured.',
        resolver: 'local-llm',
      };
    }
    const raw = await this.handler(requestText, ctx);
    if (raw.status === 'resolved') {
      const capped = enforceIntentSafetyCaps(raw.actions, ctx);
      return {
        ...raw,
        actions: capped.actions,
        notes: [...(raw.notes ?? []), ...capped.notes],
      };
    }
    return raw;
  }
}

/**
 * Simulated webhook fallback strictly for Offline / Demo Mode on GitHub Pages.
 * Demonstrates natural-language fallback handling for requests that LocalRuleResolver
 * cannot parse, clearly tagged with `simulated: true`.
 */
export class SimulatedWebhookResolver implements MixIntentResolver {
  readonly name = 'simulated-webhook' as const;

  async resolve(requestText: string, ctx: MixIntentContext): Promise<MixResolveResult> {
    const norm = normalizeText(requestText);
    const active = ctx.sources.filter((s) => !s.isUnused);
    const findFirst = (rx: RegExp) => active.find((s) => rx.test(s.name.toLowerCase()));

    const rawActions: MixIntentAction[] = [];
    let explanation = '';

    if (/\b(muddy|boomy|too\s+much\s+low|cluttered|boxy)\b/.test(norm)) {
      const bass = findFirst(/\bbass\b/);
      const kick = findFirst(/\bkick\b/);
      if (bass) {
        rawActions.push({ type: 'adjust_send', sourceId: bass.id, kind: bass.kind, index: bass.index, deltaDb: -2 });
      }
      if (kick) {
        rawActions.push({ type: 'adjust_send', sourceId: kick.id, kind: kick.kind, index: kick.index, deltaDb: -1.5 });
      }
      explanation = 'Simulated AI suggestion: trimmed low-end sources (Bass / Kick) to clear up muddiness.';
    } else if (/\b(groove|pocket|rhythm|tighter|tempo|time)\b/.test(norm)) {
      const click = findFirst(/\bclick\b/);
      const kick = findFirst(/\bkick\b/);
      const bass = findFirst(/\bbass\b/);
      if (click) rawActions.push({ type: 'adjust_send', sourceId: click.id, kind: click.kind, index: click.index, deltaDb: 1.5 });
      if (kick) rawActions.push({ type: 'adjust_send', sourceId: kick.id, kind: kick.kind, index: kick.index, deltaDb: 2 });
      if (bass) rawActions.push({ type: 'adjust_send', sourceId: bass.id, kind: bass.kind, index: bass.index, deltaDb: 1.5 });
      explanation = 'Simulated AI suggestion: brought up Click, Kick, and Bass to lock in the pocket.';
    } else if (/\b(pitch|tune|flat|sharp|hear\s+notes|chord|harmony)\b/.test(norm)) {
      const keys = findFirst(/\bkeys\b|\bpiano\b/);
      const lead = findFirst(/\blead\s*vocal\b/);
      if (keys) rawActions.push({ type: 'adjust_send', sourceId: keys.id, kind: keys.kind, index: keys.index, deltaDb: 2 });
      if (lead) rawActions.push({ type: 'adjust_send', sourceId: lead.id, kind: lead.kind, index: lead.index, deltaDb: 1 });
      explanation = 'Simulated AI suggestion: lifted Keys and Lead Vocal for pitch reference.';
    } else if (/\b(too\s+loud|everything\s+down|tuck\s+the\s+band|less\s+band|hear\s+myself\s+better)\b/.test(norm)) {
      const meSet = new Set(ctx.meSourceIds);
      for (const id of meSet) {
        const src = active.find((s) => s.id === id);
        if (src) {
          rawActions.push({ type: 'adjust_send', sourceId: src.id, kind: src.kind, index: src.index, deltaDb: 2 });
        }
      }
      explanation = 'Simulated AI suggestion: boosted your mapped "Me" channel (+2 dB) so you cut through.';
    }

    if (rawActions.length > 0) {
      const capped = enforceIntentSafetyCaps(rawActions, ctx);
      return {
        status: 'resolved',
        actions: capped.actions,
        explanation,
        resolver: 'simulated-webhook',
        simulated: true,
        notes: [
          'Simulated webhook AI fallback (Demo Mode — no external API called).',
          ...capped.notes,
        ],
      };
    }

    return {
      status: 'unresolved',
      message:
        'Simulated AI fallback could not map that request. Try phrasing like "a little more piano", "less bass", "more guitar", or "feels muddy".',
      resolver: 'simulated-webhook',
      simulated: true,
    };
  }
}

/**
 * Orchestrates multiple MixIntentResolvers in priority order (e.g. LocalRuleResolver ->
 * optional LocalLlmResolver -> optional WebhookLlmResolver) and guarantees that
 * every resolved action passes safety caps.
 */
export class CompositeMixIntentResolver implements MixIntentResolver {
  readonly name = 'local' as const;
  private readonly resolvers: MixIntentResolver[];

  constructor(resolvers: MixIntentResolver[]) {
    this.resolvers = resolvers;
  }

  async resolve(requestText: string, ctx: MixIntentContext): Promise<MixResolveResult> {
    let lastUnresolved: MixResolveResult | null = null;
    for (const resolver of this.resolvers) {
      const result = await resolver.resolve(requestText, ctx);
      if (result.status === 'resolved') {
        const capped = enforceIntentSafetyCaps(result.actions, ctx);
        return {
          ...result,
          actions: capped.actions,
          notes: Array.from(new Set([...(result.notes ?? []), ...capped.notes])),
        };
      }
      if (result.status === 'ambiguous') {
        return result;
      }
      lastUnresolved = result;
    }

    return (
      lastUnresolved ?? {
        status: 'unresolved',
        message: 'Could not resolve mix request.',
        resolver: 'local',
      }
    );
  }
}
