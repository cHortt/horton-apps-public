import type { LiveConsoleMeters, LiveMeterReading } from '../../../src/schema/live';
import type { ChannelPatch, HardwareNode, RigDocument } from '../../../src/schema/rig';
import { resolveChannelName } from '../../../src/schema/helpers';
import type { ParsedQueryIntent, ScoredDiagnosticCandidate } from './types';

export const STOP_WORDS = new Set([
  'why',
  'isnt',
  "isn't",
  'not',
  'working',
  'work',
  'no',
  'sound',
  'audio',
  'signal',
  'from',
  'on',
  'in',
  'at',
  'the',
  'a',
  'an',
  'is',
  'are',
  'check',
  'diagnose',
  'trace',
  'debug',
  'troubleshoot',
  'getting',
  'hearing',
  'hear',
  'muted',
  'silent',
  'dead',
  'channel',
  'strip',
  'input',
]);

export const AUDIO_SYNONYMS: Record<string, string[]> = {
  keys: ['keys', 'piano', 'synth', 'keyboard', 'pad', 'nord', 'rhodes'],
  keyboard: ['keyboard', 'keys', 'piano', 'synth', 'pad'],
  piano: ['piano', 'keys', 'synth'],
  synth: ['synth', 'keys', 'pad'],
  vocal: ['vocal', 'vox', 'vx', 'lead', 'choir', 'mic'],
  vocals: ['vocal', 'vox', 'vx', 'lead', 'choir'],
  vox: ['vox', 'vx', 'vocal', 'lead'],
  lead: ['lead', 'vox 1', 'vx 1', 'lead vox'],
  guitar: ['guitar', 'gtr', 'acoustic', 'electric'],
  gtr: ['gtr', 'guitar', 'acoustic', 'electric'],
  drums: ['drum', 'drums', 'kick', 'snare', 'kit', 'perc'],
  drum: ['drum', 'drums', 'kick', 'snare', 'kit'],
  pastor: ['pastor', 'preacher', 'lav', 'handheld'],
};

export function readAePath(
  aeData: Readonly<Record<string, unknown>> | undefined,
  dottedPath: string,
): unknown {
  if (!aeData) return undefined;
  let cur: unknown = aeData;
  for (const part of dottedPath.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function normalizeQueryText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[?!.,;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractConsoleHint(
  normalized: string,
  explicitConsoleId?: string,
): { consoleFilter?: string; remaining: string } {
  if (explicitConsoleId && explicitConsoleId.trim()) {
    return { consoleFilter: explicitConsoleId.trim(), remaining: normalized };
  }
  if (/\bstage-wing\b/.test(normalized)) {
    return {
      consoleFilter: 'stage-wing',
      remaining: normalized.replace(/\bstage-wing\b/g, '').trim(),
    };
  }
  if (/\bfoh-wing\b/.test(normalized)) {
    return {
      consoleFilter: 'foh-wing',
      remaining: normalized.replace(/\bfoh-wing\b/g, '').trim(),
    };
  }
  if (/^\bfoh\b/.test(normalized)) {
    return {
      consoleFilter: 'foh-wing',
      remaining: normalized.replace(/^\bfoh\b/, '').trim(),
    };
  }
  if (/^\bstage\b/.test(normalized)) {
    return {
      consoleFilter: 'stage-wing',
      remaining: normalized.replace(/^\bstage\b/, '').trim(),
    };
  }
  return { remaining: normalized };
}

export function parseQueryIntent(query: string, explicitConsoleId?: string): ParsedQueryIntent {
  const normalized = normalizeQueryText(query);
  const { consoleFilter, remaining } = extractConsoleHint(normalized, explicitConsoleId);

  let explicitStrip: { kind: 'ch' | 'aux'; index: number } | undefined;
  const stripMatch = /\b(ch|channel|aux)\s*0*(\d{1,2})\b/i.exec(remaining);
  if (stripMatch) {
    const rawKind = stripMatch[1].toLowerCase();
    const index = Number.parseInt(stripMatch[2], 10);
    if (index >= 1) {
      explicitStrip = { kind: rawKind === 'aux' ? 'aux' : 'ch', index };
    }
  }

  let explicitPort: { group: string; slot: number } | undefined;
  const portMatch = /\b(lcl|aux|a|b|c|sc|usb|crd|mod|aes|usr)[.\s]+0*(\d{1,2})\b/i.exec(remaining);
  if (portMatch && !explicitStrip) {
    explicitPort = {
      group: portMatch[1].toUpperCase(),
      slot: Number.parseInt(portMatch[2], 10),
    };
  }

  const rawWords = remaining.split(/\s+/).filter(Boolean);
  const keywords = rawWords.filter((w) => !STOP_WORDS.has(w));
  const effectiveKeywords = keywords.length > 0 ? keywords : rawWords;

  const expanded = new Set<string>(effectiveKeywords);
  for (const kw of effectiveKeywords) {
    const syns = AUDIO_SYNONYMS[kw];
    if (syns) {
      for (const s of syns) expanded.add(s);
    }
  }

  return {
    raw: query,
    normalized,
    consoleFilter,
    explicitStrip,
    explicitPort,
    keywords: effectiveKeywords,
    expandedKeywords: Array.from(expanded),
  };
}

export function findInputChannelPatch(
  consoleNode: HardwareNode,
  group: string,
  slot: number,
): ChannelPatch | undefined {
  for (const pg of consoleNode.portGroups) {
    if (pg.direction === 'output') continue;
    if (pg.code.toUpperCase() === group.toUpperCase()) {
      const ch = pg.channels.find((c) => c.slot === slot);
      if (ch) return ch;
    }
  }
  return undefined;
}

export function findMeterReading(
  consoleMeters: LiveConsoleMeters | undefined,
  kind: 'ch' | 'aux' | 'bus' | 'main' | 'mtx',
  index: number,
): LiveMeterReading | undefined {
  return consoleMeters?.readings.find((r) => r.kind === kind && r.index === index);
}

/**
 * Resolves and ranks candidate strips/inputs across target console nodes for a parsed query intent.
 */
export function resolveDiagnosticCandidates(
  rig: RigDocument,
  targetConsoles: HardwareNode[],
  intent: ParsedQueryIntent,
): ScoredDiagnosticCandidate[] {
  const scored = new Map<string, ScoredDiagnosticCandidate>();
  const addCandidate = (cand: ScoredDiagnosticCandidate) => {
    const existing = scored.get(cand.key);
    if (!existing || cand.score > existing.score) {
      scored.set(cand.key, cand);
    }
  };

  for (const consoleNode of targetConsoles) {
    const strips = consoleNode.channelStrips ?? [];

    // 1. Explicit strip match (e.g. "ch 12", "aux 2", "stage-wing ch 5")
    if (intent.explicitStrip) {
      const foundStrip = strips.find(
        (s) => s.kind === intent.explicitStrip!.kind && s.index === intent.explicitStrip!.index,
      );
      if (foundStrip) {
        const inputPatch =
          foundStrip.sourceGroup !== 'OFF' && foundStrip.sourceSlot > 0
            ? findInputChannelPatch(consoleNode, foundStrip.sourceGroup, foundStrip.sourceSlot) ?? null
            : null;
        addCandidate({
          consoleNode,
          strip: foundStrip,
          inputPatch,
          reason: `Direct strip match (${foundStrip.kind.toUpperCase()} ${foundStrip.index})`,
          score: 100,
          key: `${consoleNode.id}:${foundStrip.kind}:${foundStrip.index}`,
        });
      } else {
        // Synthesize an unpatched strip entry so the diagnostic explicitly reports unrouted_source
        addCandidate({
          consoleNode,
          strip: {
            id: `${consoleNode.id}:strip:${intent.explicitStrip.kind}:${intent.explicitStrip.index}`,
            kind: intent.explicitStrip.kind,
            index: intent.explicitStrip.index,
            rawName: '',
            resolvedName: `${intent.explicitStrip.kind.toUpperCase()} ${intent.explicitStrip.index}`,
            clink: false,
            sourceGroup: 'OFF',
            sourceSlot: 0,
            busSends: [],
            mainSends: [],
          },
          inputPatch: null,
          reason: `Explicit strip lookup (${intent.explicitStrip.kind.toUpperCase()} ${intent.explicitStrip.index})`,
          score: 95,
          key: `${consoleNode.id}:${intent.explicitStrip.kind}:${intent.explicitStrip.index}`,
        });
      }
      continue;
    }

    // 2. Explicit port slot match (e.g. "A.15", "LCL.1")
    if (intent.explicitPort) {
      const patch =
        findInputChannelPatch(consoleNode, intent.explicitPort.group, intent.explicitPort.slot) ??
        null;
      const consumingStrip =
        strips.find(
          (s) =>
            s.sourceGroup.toUpperCase() === intent.explicitPort!.group &&
            s.sourceSlot === intent.explicitPort!.slot,
        ) ?? null;
      if (patch || consumingStrip) {
        addCandidate({
          consoleNode,
          strip: consumingStrip,
          inputPatch: patch,
          reason: `Direct input slot match (${intent.explicitPort.group}.${intent.explicitPort.slot})`,
          score: 95,
          key: consumingStrip
            ? `${consoleNode.id}:${consumingStrip.kind}:${consumingStrip.index}`
            : `${consoleNode.id}:in:${intent.explicitPort.group}:${intent.explicitPort.slot}`,
        });
      }
      continue;
    }

    // 3. Semantic / text matching against strips, input preamps, and Layer 2 annotations
    for (const strip of strips) {
      const inputPatch =
        strip.sourceGroup !== 'OFF' && strip.sourceSlot > 0
          ? findInputChannelPatch(consoleNode, strip.sourceGroup, strip.sourceSlot) ?? null
          : null;
      const ann = inputPatch ? rig.annotations.channels[inputPatch.id] : undefined;

      const haystackParts = [
        strip.resolvedName,
        strip.rawName,
        inputPatch?.rawName ?? '',
        ann?.friendlyName ?? '',
        ann?.notes ?? '',
        ann?.cableTag ?? '',
        `${strip.kind} ${strip.index}`,
      ]
        .join(' ')
        .toLowerCase();

      const primaryName = (ann?.friendlyName || strip.resolvedName || strip.rawName).toLowerCase();

      let score = 0;
      let reason = '';

      if (intent.keywords.length > 0) {
        const phrase = intent.keywords.join(' ');
        if (primaryName === phrase) {
          score = 96;
          reason = `Exact label match ("${strip.resolvedName}")`;
        } else if (primaryName.includes(phrase)) {
          score = 86;
          reason = `Label match ("${strip.resolvedName}")`;
        } else if (haystackParts.includes(phrase)) {
          score = 78;
          reason = ann?.friendlyName
            ? `Layer 2 annotation match ("${ann.friendlyName}")`
            : `Channel/metadata match ("${strip.resolvedName}")`;
        }
      }

      if (score === 0 && intent.keywords.length > 0) {
        const hits = intent.keywords.filter((kw) => kw.length >= 2 && haystackParts.includes(kw));
        if (hits.length > 0) {
          score = 60 + Math.min(25, hits.length * 12);
          reason = `Matched keyword(s): ${hits.join(', ')}`;
        }
      }

      if (score === 0 && intent.expandedKeywords.length > 0) {
        const synHits = intent.expandedKeywords.filter(
          (kw) => kw.length >= 2 && haystackParts.includes(kw),
        );
        if (synHits.length > 0) {
          score = 45 + Math.min(15, synHits.length * 5);
          reason = `Audio alias match ("${strip.resolvedName}" via ${synHits[0]})`;
        }
      }

      if (score > 0) {
        addCandidate({
          consoleNode,
          strip,
          inputPatch,
          reason,
          score,
          key: `${consoleNode.id}:${strip.kind}:${strip.index}`,
        });
      }
    }

    // 4. Unstripped input patches with Layer 2 annotations or names
    for (const pg of consoleNode.portGroups) {
      if (pg.direction === 'output') continue;
      for (const ch of pg.channels) {
        const ann = rig.annotations.channels[ch.id];
        const text = [ch.rawName, ann?.friendlyName ?? '', ann?.notes ?? '', ann?.cableTag ?? '']
          .join(' ')
          .toLowerCase();
        const phrase = intent.keywords.join(' ');
        if (phrase.length >= 2 && text.includes(phrase)) {
          const alreadyStrip = strips.find(
            (s) => s.sourceGroup.toUpperCase() === pg.code && s.sourceSlot === ch.slot,
          );
          if (!alreadyStrip) {
            addCandidate({
              consoleNode,
              strip: null,
              inputPatch: ch,
              reason: `Input slot match (${pg.code}.${ch.slot} "${resolveChannelName(rig, ch)}")`,
              score: 65,
              key: `${consoleNode.id}:in:${pg.code}:${ch.slot}`,
            });
          }
        }
      }
    }
  }

  return Array.from(scored.values()).sort((a, b) => b.score - a.score);
}
