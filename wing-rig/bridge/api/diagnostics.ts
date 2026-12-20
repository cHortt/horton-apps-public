import type {
  LiveConsoleMeters,
  LiveConsoleStatus,
  LiveMeterReading,
  LiveMeterStageReading,
} from '../../src/schema/live';
import type {
  ChannelPatch,
  ConsoleChannelStrip,
  HardwareNode,
  PortGroupCode,
  RigDocument,
} from '../../src/schema/rig';
import {
  resolveBusName,
  resolveChannelName,
  resolveNodeName,
  resolveTrunkName,
} from '../../src/schema/helpers';
import {
  WING_METER_CLIP_THRESHOLD_DB,
  WING_METER_SIGNAL_THRESHOLD_DB,
} from '../protocol/wingCodec';

export type DiagnosticCauseCode =
  | 'console_disconnected'
  | 'unrouted_source'
  | 'headamp_muted'
  | 'no_input_signal'
  | 'channel_muted'
  | 'dca_or_mute_group_muted'
  | 'fader_at_infinity'
  | 'bus_send_off'
  | 'bus_muted'
  | 'main_muted'
  | 'input_clipping'
  | 'signal_healthy';

export type DiagnosticSeverity = 'critical' | 'warning' | 'info' | 'ok';

export interface DiagnosticRootCause {
  code: DiagnosticCauseCode;
  severity: DiagnosticSeverity;
  consoleId: string;
  stripRef?: string;
  title: string;
  explanation: string;
}

export interface DiagnosticTransportHop {
  direction: 'upstream' | 'cross-console' | 'downstream';
  fromNodeId: string;
  fromNodeName: string;
  fromPort: string;
  toNodeId: string;
  toNodeName: string;
  toPort: string;
  trunkId: string;
  trunkName: string;
  protocol: string;
}

export interface DiagnosticHeadampInfo {
  sourceGroup: string;
  sourceSlot: number;
  rawName?: string;
  friendlyName?: string;
  cableTag?: string;
  notes?: string;
  gainDb?: number;
  phantom48v?: boolean;
  polarityInverted?: boolean;
  muted: boolean;
  clip: boolean;
  ownerConsoleId: string;
  ownerConsoleName: string;
}

export interface DiagnosticDcaInfo {
  index: number;
  name: string;
  muted: boolean;
  faderDb?: number;
}

export interface DiagnosticMuteGroupInfo {
  index: number;
  name: string;
  muted: boolean;
}

export interface DiagnosticSendInfo {
  kind: 'bus' | 'main';
  index: number;
  name: string;
  on: boolean;
  levelDb?: number;
  mode?: string;
  destinationMuted: boolean;
  destinationFaderDb?: number;
  destinationPeakDb?: number;
  destinationRmsDb?: number;
  destinationSignalPresent?: boolean;
}

export interface DiagnosticStripInfo {
  kind: 'ch' | 'aux';
  index: number;
  stripRef: string;
  resolvedName: string;
  rawName: string;
  sourceGroup: string;
  sourceSlot: number;
  altSourceGroup?: string;
  altSourceSlot?: number;
  trimDb?: number;
  hpfOn?: boolean;
  hpfFreqHz?: number;
  gateOn?: boolean;
  gateModel?: string;
  compOn?: boolean;
  compModel?: string;
  preInsert?: string;
  postInsert?: string;
  faderDb?: number;
  muted: boolean;
  dcaAssignments: DiagnosticDcaInfo[];
  muteGroupAssignments: DiagnosticMuteGroupInfo[];
  busSends: DiagnosticSendInfo[];
  mainSends: DiagnosticSendInfo[];
}

export interface SignalFlowTrace {
  consoleNodeId: string;
  consoleName: string;
  consoleState: string;
  matchReason: string;
  matchScore: number;
  displayLabel: string;
  headamp: DiagnosticHeadampInfo | null;
  transport: DiagnosticTransportHop[];
  strip: DiagnosticStripInfo | null;
  meters: {
    windowMs: number;
    sampleCount: number;
    input: LiveMeterStageReading | null;
    preFader: LiveMeterStageReading | null;
    postFader: LiveMeterStageReading | null;
    signalPresent: boolean;
    clip: boolean;
    destinations: Array<{
      kind: 'bus' | 'main';
      index: number;
      name: string;
      peakDb: number;
      rmsDb: number;
      signalPresent: boolean;
      muted: boolean;
    }>;
  };
  rootCauses: DiagnosticRootCause[];
}

export interface SignalFlowDiagnosticReport {
  query: string;
  normalizedQuery: string;
  timestamp: string;
  windowMs: number;
  readOnly: true;
  consolesChecked: Array<{
    consoleNodeId: string;
    name: string;
    state: string;
    tcpLocked?: boolean;
  }>;
  matches: SignalFlowTrace[];
  candidateRootCauses: DiagnosticRootCause[];
  summary: string;
}

export interface DiagnosticContext {
  rig: RigDocument;
  consoleStatuses: LiveConsoleStatus[];
  metersByConsole: Map<string, LiveConsoleMeters>;
  aeDataByConsole: Map<string, Readonly<Record<string, unknown>>>;
  windowMs: number;
}

const STOP_WORDS = new Set([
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

const AUDIO_SYNONYMS: Record<string, string[]> = {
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

const SEVERITY_ORDER: Record<DiagnosticSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
  ok: 3,
};

function readAePath(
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

function normalizeQueryText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[?!.,;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractConsoleHint(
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

interface ParsedQueryIntent {
  raw: string;
  normalized: string;
  consoleFilter?: string;
  explicitStrip?: { kind: 'ch' | 'aux'; index: number };
  explicitPort?: { group: string; slot: number };
  keywords: string[];
  expandedKeywords: string[];
}

function parseQueryIntent(query: string, explicitConsoleId?: string): ParsedQueryIntent {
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

function findInputChannelPatch(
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

function findMeterReading(
  consoleMeters: LiveConsoleMeters | undefined,
  kind: 'ch' | 'aux' | 'bus' | 'main' | 'mtx',
  index: number,
): LiveMeterReading | undefined {
  return consoleMeters?.readings.find((r) => r.kind === kind && r.index === index);
}

function parseDcaAndMgrpAssignments(
  tags: string | undefined,
  aeData: Readonly<Record<string, unknown>> | undefined,
): { dcas: DiagnosticDcaInfo[]; muteGroups: DiagnosticMuteGroupInfo[] } {
  const dcas: DiagnosticDcaInfo[] = [];
  const muteGroups: DiagnosticMuteGroupInfo[] = [];
  if (!tags || !tags.trim()) return { dcas, muteGroups };

  for (const part of tags.split(',')) {
    const token = part.trim().toUpperCase();
    const dcaMatch = /^#D(\d+)$/.exec(token);
    if (dcaMatch) {
      const idx = Number.parseInt(dcaMatch[1], 10);
      const rawDca = readAePath(aeData, `dca.${idx}`) as Record<string, unknown> | undefined;
      dcas.push({
        index: idx,
        name:
          (typeof rawDca?.name === 'string' && rawDca.name.trim()) || `DCA ${idx}`,
        muted: Boolean(rawDca?.mute),
        faderDb: typeof rawDca?.fdr === 'number' ? Math.round(rawDca.fdr * 10) / 10 : undefined,
      });
    }
    const mgrpMatch = /^#M(\d+)$/.exec(token);
    if (mgrpMatch) {
      const idx = Number.parseInt(mgrpMatch[1], 10);
      const rawMgrp = readAePath(aeData, `mgrp.${idx}`) as Record<string, unknown> | undefined;
      muteGroups.push({
        index: idx,
        name:
          (typeof rawMgrp?.name === 'string' && rawMgrp.name.trim()) || `MGRP ${idx}`,
        muted: Boolean(rawMgrp?.mute),
      });
    }
  }

  return { dcas, muteGroups };
}

function findTransportHops(
  rig: RigDocument,
  consoleNode: HardwareNode,
  sourceGroup: string,
  sourceSlot: number,
): {
  hops: DiagnosticTransportHop[];
  crossConsoleLinks: Array<{ peerConsoleId: string; peerGroup: PortGroupCode; peerSlot: number }>;
  headampOwnerConsoleId: string;
} {
  const hops: DiagnosticTransportHop[] = [];
  const crossConsoleLinks: Array<{
    peerConsoleId: string;
    peerGroup: PortGroupCode;
    peerSlot: number;
  }> = [];
  const nodeById = new Map(rig.nodes.map((n) => [n.id, n]));
  const nodeName = (id: string) => {
    const n = nodeById.get(id);
    return n ? resolveNodeName(rig, n) : id;
  };
  let headampOwnerConsoleId = consoleNode.id;

  const grpCode = sourceGroup.toUpperCase() as PortGroupCode;

  // 1. Check upstream trunk feeding this console input slot
  for (const trunk of rig.trunks) {
    let peerNodeId: string | null = null;
    let peerGroup: PortGroupCode | null = null;
    let matchedChannel: ChannelPatch | undefined;

    if (trunk.targetNodeId === consoleNode.id && trunk.targetPortGroup === grpCode) {
      matchedChannel = trunk.channels.find((c) => c.slot === sourceSlot);
      if (matchedChannel) {
        peerNodeId = trunk.sourceNodeId;
        peerGroup = trunk.sourcePortGroup;
      }
    } else if (trunk.sourceNodeId === consoleNode.id && trunk.sourcePortGroup === grpCode) {
      matchedChannel = trunk.returnChannels.find((c) => c.slot === sourceSlot);
      if (matchedChannel) {
        peerNodeId = trunk.targetNodeId;
        peerGroup = trunk.targetPortGroup;
      }
    }

    if (peerNodeId && peerGroup) {
      const peerNode = nodeById.get(peerNodeId);
      const isConsolePeer = peerNode?.kind === 'console';
      hops.push({
        direction: isConsolePeer ? 'cross-console' : 'upstream',
        fromNodeId: peerNodeId,
        fromNodeName: nodeName(peerNodeId),
        fromPort: `${peerGroup}.${sourceSlot}`,
        toNodeId: consoleNode.id,
        toNodeName: resolveNodeName(rig, consoleNode),
        toPort: `${grpCode}.${sourceSlot}`,
        trunkId: trunk.id,
        trunkName: resolveTrunkName(rig, trunk),
        protocol: trunk.protocol,
      });

      if (isConsolePeer && peerNode) {
        // Trace peer console's pass-through output slot back to its own input source!
        headampOwnerConsoleId = peerNode.id;
        const peerOutPg = peerNode.portGroups.find(
          (pg) => pg.direction !== 'input' && pg.code === peerGroup,
        );
        const peerOutCh = peerOutPg?.channels.find((c) => c.slot === sourceSlot);
        if (peerOutCh?.passthroughFrom) {
          crossConsoleLinks.push({
            peerConsoleId: peerNode.id,
            peerGroup: peerOutCh.passthroughFrom.group as PortGroupCode,
            peerSlot: peerOutCh.passthroughFrom.slot,
          });
        }
      }
    }
  }

  // 2. Check if this console directly passes this input out over a cross-console trunk (e.g., Stage out.C -> FOH in.C)
  for (const pg of consoleNode.portGroups) {
    if (pg.direction === 'input') continue;
    for (const outCh of pg.channels) {
      if (
        outCh.passthroughFrom &&
        outCh.passthroughFrom.nodeId === consoleNode.id &&
        outCh.passthroughFrom.group.toUpperCase() === grpCode &&
        outCh.passthroughFrom.slot === sourceSlot
      ) {
        for (const trunk of rig.trunks) {
          let targetNodeId: string | null = null;
          let targetGroup: PortGroupCode | null = null;
          if (trunk.sourceNodeId === consoleNode.id && trunk.sourcePortGroup === pg.code) {
            targetNodeId = trunk.targetNodeId;
            targetGroup = trunk.targetPortGroup;
          } else if (trunk.targetNodeId === consoleNode.id && trunk.targetPortGroup === pg.code) {
            targetNodeId = trunk.sourceNodeId;
            targetGroup = trunk.sourcePortGroup;
          }
          if (targetNodeId && targetGroup) {
            const targetNode = nodeById.get(targetNodeId);
            hops.push({
              direction: targetNode?.kind === 'console' ? 'cross-console' : 'downstream',
              fromNodeId: consoleNode.id,
              fromNodeName: resolveNodeName(rig, consoleNode),
              fromPort: `${pg.code}.${outCh.slot}`,
              toNodeId: targetNodeId,
              toNodeName: nodeName(targetNodeId),
              toPort: `${targetGroup}.${outCh.slot}`,
              trunkId: trunk.id,
              trunkName: resolveTrunkName(rig, trunk),
              protocol: trunk.protocol,
            });
            if (targetNode?.kind === 'console') {
              crossConsoleLinks.push({
                peerConsoleId: targetNode.id,
                peerGroup: targetGroup,
                peerSlot: outCh.slot,
              });
            }
          }
        }
      }
    }
  }

  return { hops, crossConsoleLinks, headampOwnerConsoleId };
}

function buildTraceForStrip(
  ctx: DiagnosticContext,
  consoleNode: HardwareNode,
  strip: ConsoleChannelStrip | null,
  inputPatch: ChannelPatch | null,
  matchReason: string,
  matchScore: number,
): {
  trace: SignalFlowTrace;
  crossConsoleLinks: Array<{ peerConsoleId: string; peerGroup: PortGroupCode; peerSlot: number }>;
} {
  const status = ctx.consoleStatuses.find((s) => s.consoleNodeId === consoleNode.id);
  const consoleState = status?.state ?? 'disconnected';
  const consoleName = resolveNodeName(ctx.rig, consoleNode);
  const aeData = ctx.aeDataByConsole.get(consoleNode.id);
  const consoleMeters = ctx.metersByConsole.get(consoleNode.id);
  const nodeById = new Map(ctx.rig.nodes.map((n) => [n.id, n]));

  const srcGroup = strip?.sourceGroup ?? (inputPatch ? inputPatch.id.split(':')[2] ?? 'OFF' : 'OFF');
  const srcSlot = strip?.sourceSlot ?? inputPatch?.slot ?? 0;

  const resolvedInputPatch =
    inputPatch ??
    (srcGroup !== 'OFF' && srcSlot > 0 ? findInputChannelPatch(consoleNode, srcGroup, srcSlot) : undefined) ??
    null;

  const transportInfo =
    srcGroup !== 'OFF' && srcSlot > 0
      ? findTransportHops(ctx.rig, consoleNode, srcGroup, srcSlot)
      : { hops: [], crossConsoleLinks: [], headampOwnerConsoleId: consoleNode.id };

  const ownerNode = nodeById.get(transportInfo.headampOwnerConsoleId);
  const ownerName = ownerNode ? resolveNodeName(ctx.rig, ownerNode) : consoleName;

  // Live strip & preamp values (prefer live aeData mirror over parsed RigDocument if available)
  const rawPreamp =
    srcGroup !== 'OFF' && srcSlot > 0
      ? (readAePath(aeData, `io.in.${srcGroup}.${srcSlot}`) as Record<string, unknown> | undefined)
      : undefined;
  const rawStrip = strip
    ? (readAePath(aeData, `${strip.kind}.${strip.index}`) as Record<string, unknown> | undefined)
    : undefined;

  const stripMeter = strip ? findMeterReading(consoleMeters, strip.kind, strip.index) : undefined;
  const inputStage = stripMeter?.stages?.input ?? null;
  const preFaderStage = stripMeter?.stages?.preFader ?? null;
  const postFaderStage = stripMeter?.stages?.postFader ?? null;

  const headampMuted = Boolean(
    typeof rawPreamp?.mute === 'boolean' ? rawPreamp.mute : resolvedInputPatch?.muted,
  );
  const headampGain =
    typeof rawPreamp?.g === 'number'
      ? Math.round(rawPreamp.g * 10) / 10
      : resolvedInputPatch?.gainDb;
  const headamp48v =
    typeof rawPreamp?.vph === 'boolean' ? rawPreamp.vph : resolvedInputPatch?.phantom48v;
  const headampPol =
    typeof rawPreamp?.pol === 'boolean' ? rawPreamp.pol : resolvedInputPatch?.polarityInverted;
  const inputClip = Boolean(
    inputStage && inputStage.peakDb >= WING_METER_CLIP_THRESHOLD_DB,
  );

  const channelAnn = resolvedInputPatch
    ? ctx.rig.annotations.channels[resolvedInputPatch.id]
    : undefined;

  const headamp: DiagnosticHeadampInfo | null =
    srcGroup !== 'OFF' && srcSlot > 0
      ? {
          sourceGroup: srcGroup,
          sourceSlot: srcSlot,
          rawName: resolvedInputPatch?.rawName,
          friendlyName: channelAnn?.friendlyName,
          cableTag: channelAnn?.cableTag,
          notes: channelAnn?.notes,
          gainDb: headampGain,
          phantom48v: headamp48v,
          polarityInverted: headampPol,
          muted: headampMuted,
          clip: inputClip,
          ownerConsoleId: transportInfo.headampOwnerConsoleId,
          ownerConsoleName: ownerName,
        }
      : null;

  let stripInfo: DiagnosticStripInfo | null = null;
  const destinationMeters: SignalFlowTrace['meters']['destinations'] = [];

  if (strip) {
    const stripMuted = Boolean(
      typeof rawStrip?.mute === 'boolean' ? rawStrip.mute : strip.muted,
    );
    const faderDb =
      typeof rawStrip?.fdr === 'number'
        ? Math.round(rawStrip.fdr * 10) / 10
        : strip.faderDb;
    const rawInSet = (rawStrip?.in as Record<string, unknown> | undefined)?.set as
      | Record<string, unknown>
      | undefined;
    const trimDb =
      typeof rawInSet?.trim === 'number'
        ? Math.round(rawInSet.trim * 10) / 10
        : strip.trimDb;
    const tags =
      typeof rawStrip?.tags === 'string' && rawStrip.tags.trim()
        ? rawStrip.tags.trim()
        : strip.tags;

    const { dcas, muteGroups } = parseDcaAndMgrpAssignments(tags, aeData);

    const busSends: DiagnosticSendInfo[] = strip.busSends.map((bs) => {
      const busObj = consoleNode.mixBuses.find(
        (b) => b.kind === 'bus' && b.index === bs.busIndex,
      );
      const liveBus = readAePath(aeData, `bus.${bs.busIndex}`) as Record<string, unknown> | undefined;
      const busMuted = Boolean(
        typeof liveBus?.mute === 'boolean' ? liveBus.mute : busObj?.muted,
      );
      const busFader =
        typeof liveBus?.fdr === 'number'
          ? Math.round(liveBus.fdr * 10) / 10
          : busObj?.faderDb;
      const busMeter = findMeterReading(consoleMeters, 'bus', bs.busIndex);
      const busName = busObj ? resolveBusName(ctx.rig, busObj) : `Bus ${bs.busIndex}`;

      if (busMeter) {
        destinationMeters.push({
          kind: 'bus',
          index: bs.busIndex,
          name: busName,
          peakDb: busMeter.peakDb,
          rmsDb: busMeter.rmsDb,
          signalPresent: busMeter.signalPresent,
          muted: busMuted,
        });
      }

      return {
        kind: 'bus',
        index: bs.busIndex,
        name: busName,
        on: true,
        levelDb: bs.levelDb,
        mode: bs.mode,
        destinationMuted: busMuted,
        destinationFaderDb: busFader,
        destinationPeakDb: busMeter?.peakDb,
        destinationRmsDb: busMeter?.rmsDb,
        destinationSignalPresent: busMeter?.signalPresent,
      };
    });

    const mainSends: DiagnosticSendInfo[] = strip.mainSends.map((mainIdx) => {
      const mainObj = consoleNode.mixBuses.find(
        (b) => b.kind === 'main' && b.index === mainIdx,
      );
      const liveMain = readAePath(aeData, `main.${mainIdx}`) as Record<string, unknown> | undefined;
      const mainMuted = Boolean(
        typeof liveMain?.mute === 'boolean' ? liveMain.mute : mainObj?.muted,
      );
      const mainFader =
        typeof liveMain?.fdr === 'number'
          ? Math.round(liveMain.fdr * 10) / 10
          : mainObj?.faderDb;
      const mainSendRaw = readAePath(aeData, `${strip.kind}.${strip.index}.main.${mainIdx}`) as
        | Record<string, unknown>
        | undefined;
      const mainMeter = findMeterReading(consoleMeters, 'main', mainIdx);
      const mainName = mainObj ? resolveBusName(ctx.rig, mainObj) : `Main ${mainIdx}`;

      if (mainMeter) {
        destinationMeters.push({
          kind: 'main',
          index: mainIdx,
          name: mainName,
          peakDb: mainMeter.peakDb,
          rmsDb: mainMeter.rmsDb,
          signalPresent: mainMeter.signalPresent,
          muted: mainMuted,
        });
      }

      return {
        kind: 'main',
        index: mainIdx,
        name: mainName,
        on: true,
        levelDb: typeof mainSendRaw?.lvl === 'number' ? mainSendRaw.lvl : 0,
        destinationMuted: mainMuted,
        destinationFaderDb: mainFader,
        destinationPeakDb: mainMeter?.peakDb,
        destinationRmsDb: mainMeter?.rmsDb,
        destinationSignalPresent: mainMeter?.signalPresent,
      };
    });

    stripInfo = {
      kind: strip.kind,
      index: strip.index,
      stripRef: `${strip.kind.toUpperCase()} ${strip.index}`,
      resolvedName: strip.resolvedName,
      rawName: strip.rawName,
      sourceGroup: strip.sourceGroup,
      sourceSlot: strip.sourceSlot,
      altSourceGroup: strip.altSourceGroup,
      altSourceSlot: strip.altSourceSlot,
      trimDb,
      hpfOn: strip.hpfOn,
      hpfFreqHz: strip.hpfFreqHz,
      gateOn: strip.gateOn,
      gateModel: strip.gateModel,
      compOn: strip.compOn,
      compModel: strip.compModel,
      preInsert: strip.preInsert,
      postInsert: strip.postInsert,
      faderDb,
      muted: stripMuted,
      dcaAssignments: dcas,
      muteGroupAssignments: muteGroups,
      busSends,
      mainSends,
    };
  }

  // Evaluate candidate root causes for this trace
  const causes: DiagnosticRootCause[] = [];
  const stripRef = stripInfo?.stripRef;

  if (consoleState !== 'live') {
    causes.push({
      code: 'console_disconnected',
      severity: 'critical',
      consoleId: consoleNode.id,
      stripRef,
      title: `${consoleName} is ${consoleState}`,
      explanation: `Bridge connection to ${consoleName} (${consoleNode.id}) is currently "${consoleState}". Live meters and real-time console state cannot be verified until connected.`,
    });
  }

  if (srcGroup === 'OFF' || srcSlot <= 0) {
    causes.push({
      code: 'unrouted_source',
      severity: 'critical',
      consoleId: consoleNode.id,
      stripRef,
      title: 'Channel source is OFF (unrouted)',
      explanation: `${stripRef ?? 'This channel'} on ${consoleName} has no input source patched (in.conn.grp = OFF).`,
    });
  }

  if (headamp?.muted) {
    causes.push({
      code: 'headamp_muted',
      severity: 'critical',
      consoleId: consoleNode.id,
      stripRef,
      title: `Preamp / headamp ${headamp.sourceGroup}.${headamp.sourceSlot} is muted`,
      explanation: `Input source ${headamp.sourceGroup}.${headamp.sourceSlot} on ${consoleName} has headamp mute enabled, blocking audio before the channel strip.`,
    });
  }

  const hasLiveMeterData = Boolean(stripMeter && (consoleMeters?.sampleCount ?? 0) > 0);
  const preSignalPresent = Boolean(
    preFaderStage && preFaderStage.peakDb > WING_METER_SIGNAL_THRESHOLD_DB,
  );
  const inputSignalPresent = Boolean(
    inputStage && inputStage.peakDb > WING_METER_SIGNAL_THRESHOLD_DB,
  );
  const postSignalPresent = Boolean(
    postFaderStage && postFaderStage.peakDb > WING_METER_SIGNAL_THRESHOLD_DB,
  );

  if (
    hasLiveMeterData &&
    srcGroup !== 'OFF' &&
    srcSlot > 0 &&
    !headamp?.muted &&
    !inputSignalPresent &&
    !preSignalPresent
  ) {
    causes.push({
      code: 'no_input_signal',
      severity: 'critical',
      consoleId: consoleNode.id,
      stripRef,
      title: `No live audio detected at input ${srcGroup}.${srcSlot}`,
      explanation: `Meters on ${consoleName} ${stripRef ?? ''} show silence at input (${inputStage?.peakDb ?? -90} dBFS peak) and pre-fader (${preFaderStage?.peakDb ?? -90} dBFS). Check stage cabling, instrument output/DI box, phantom power (+48V is ${headamp?.phantom48v ? 'ON' : 'OFF'}), or headamp gain (${headamp?.gainDb ?? 0} dB).`,
    });
  }

  if (stripInfo?.muted) {
    causes.push({
      code: 'channel_muted',
      severity: 'critical',
      consoleId: consoleNode.id,
      stripRef,
      title: `${stripInfo.stripRef} (${stripInfo.resolvedName}) is MUTED`,
      explanation: preSignalPresent
        ? `${stripInfo.stripRef} on ${consoleName} is muted! Live audio IS arriving pre-fader (${preFaderStage!.peakDb} dBFS peak / ${preFaderStage!.rmsDb} dBFS RMS), while post-fader is silent (${postFaderStage?.peakDb ?? -90} dBFS).`
        : `${stripInfo.stripRef} on ${consoleName} has channel mute engaged.`,
    });
  }

  const mutedDcas =
    stripInfo?.dcaAssignments.filter(
      (d) => d.muted || (typeof d.faderDb === 'number' && d.faderDb <= -140),
    ) ?? [];
  const mutedMgrps = stripInfo?.muteGroupAssignments.filter((m) => m.muted) ?? [];
  if (mutedDcas.length > 0 || mutedMgrps.length > 0) {
    const parts = [
      ...mutedDcas.map((d) => `${d.name}${d.muted ? ' (muted)' : ' (fader -oo)'}`),
      ...mutedMgrps.map((m) => `${m.name} (muted)`),
    ];
    causes.push({
      code: 'dca_or_mute_group_muted',
      severity: 'critical',
      consoleId: consoleNode.id,
      stripRef,
      title: `Blocked by ${parts.join(', ')}`,
      explanation: `${stripRef ?? 'Channel'} on ${consoleName} is assigned to ${parts.join(', ')}, which suppresses post-fader output.`,
    });
  }

  if (stripInfo && typeof stripInfo.faderDb === 'number' && stripInfo.faderDb <= -140) {
    causes.push({
      code: 'fader_at_infinity',
      severity: 'warning',
      consoleId: consoleNode.id,
      stripRef,
      title: `${stripInfo.stripRef} fader is at -oo (${stripInfo.faderDb} dB)`,
      explanation: preSignalPresent
        ? `Fader on ${consoleName} ${stripInfo.stripRef} is pulled all the way down (-oo). Pre-fader audio is present (${preFaderStage!.peakDb} dBFS peak), but post-fader output is silent.`
        : `Fader on ${consoleName} ${stripInfo.stripRef} is at -oo (${stripInfo.faderDb} dB).`,
    });
  }

  if (stripInfo && stripInfo.busSends.length === 0 && stripInfo.mainSends.length === 0) {
    causes.push({
      code: 'bus_send_off',
      severity: 'warning',
      consoleId: consoleNode.id,
      stripRef,
      title: `${stripInfo.stripRef} has no active bus or main sends`,
      explanation: `${stripInfo.stripRef} on ${consoleName} is not routed to any mix bus or main L/R output.`,
    });
  }

  if (stripInfo) {
    const mutedBuses = stripInfo.busSends.filter(
      (b) => b.destinationMuted || (typeof b.destinationFaderDb === 'number' && b.destinationFaderDb <= -140),
    );
    for (const mb of mutedBuses) {
      causes.push({
        code: 'bus_muted',
        severity: 'warning',
        consoleId: consoleNode.id,
        stripRef,
        title: `Destination Bus ${mb.index} (${mb.name}) is muted or down`,
        explanation: `${stripInfo.stripRef} sends to Bus ${mb.index} (${mb.name}) on ${consoleName}, but that bus is ${mb.destinationMuted ? 'muted' : `at ${mb.destinationFaderDb} dB`}.`,
      });
    }

    const mutedMains = stripInfo.mainSends.filter(
      (m) => m.destinationMuted || (typeof m.destinationFaderDb === 'number' && m.destinationFaderDb <= -140),
    );
    for (const mm of mutedMains) {
      causes.push({
        code: 'main_muted',
        severity: 'warning',
        consoleId: consoleNode.id,
        stripRef,
        title: `Destination Main ${mm.index} (${mm.name}) is muted or down`,
        explanation: `${stripInfo.stripRef} feeds Main ${mm.index} (${mm.name}) on ${consoleName}, which is currently ${mm.destinationMuted ? 'muted' : `at ${mm.destinationFaderDb} dB`}.`,
      });
    }
  }

  if (stripMeter?.clip) {
    causes.push({
      code: 'input_clipping',
      severity: 'warning',
      consoleId: consoleNode.id,
      stripRef,
      title: `Signal clipping detected on ${stripRef ?? consoleName}`,
      explanation: `Peak meter hit ${Math.max(inputStage?.peakDb ?? -90, preFaderStage?.peakDb ?? -90, postFaderStage?.peakDb ?? -90)} dBFS on ${consoleName} ${stripRef ?? ''}. Check headamp gain or trim.`,
    });
  }

  if (causes.length === 0) {
    causes.push({
      code: 'signal_healthy',
      severity: 'ok',
      consoleId: consoleNode.id,
      stripRef,
      title: `Signal flow healthy on ${consoleName}${stripRef ? ` ${stripRef}` : ''}`,
      explanation: postSignalPresent
        ? `Live audio confirmed end-to-end on ${consoleName} ${stripRef ?? ''}: input ${inputStage?.peakDb ?? preFaderStage?.peakDb ?? 'n/a'} dBFS -> post-fader ${postFaderStage!.peakDb} dBFS peak (${postFaderStage!.rmsDb} dBFS RMS).`
        : `Routing, mute, and fader settings on ${consoleName} ${stripRef ?? ''} look healthy (no blocking mutes or unrouted sources found).`,
    });
  }

  causes.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  const displayLabel =
    channelAnn?.friendlyName ||
    strip?.resolvedName ||
    (resolvedInputPatch ? resolveChannelName(ctx.rig, resolvedInputPatch) : `${srcGroup}.${srcSlot}`);

  return {
    trace: {
      consoleNodeId: consoleNode.id,
      consoleName,
      consoleState,
      matchReason,
      matchScore,
      displayLabel,
      headamp,
      transport: transportInfo.hops,
      strip: stripInfo,
      meters: {
        windowMs: consoleMeters?.windowMs ?? ctx.windowMs,
        sampleCount: consoleMeters?.sampleCount ?? 0,
        input: inputStage,
        preFader: preFaderStage,
        postFader: postFaderStage,
        signalPresent: stripMeter?.signalPresent ?? false,
        clip: stripMeter?.clip ?? false,
        destinations: destinationMeters,
      },
      rootCauses: causes,
    },
    crossConsoleLinks: transportInfo.crossConsoleLinks,
  };
}

/**
 * Compound cross-console signal-flow diagnostic tracer (strictly read-only).
 * Shared by `/api/v1/diagnose` and MCP tool `diagnose_signal_flow`.
 */
export function diagnoseSignalFlow(
  ctx: DiagnosticContext,
  input: { query: string; consoleId?: string },
): SignalFlowDiagnosticReport {
  const intent = parseQueryIntent(input.query, input.consoleId);
  const consoleNodes = ctx.rig.nodes.filter((n) => n.kind === 'console');
  const candidateConsoles = intent.consoleFilter
    ? consoleNodes.filter((n) => n.id === intent.consoleFilter)
    : consoleNodes;

  const consolesChecked = (candidateConsoles.length > 0 ? candidateConsoles : consoleNodes).map(
    (c) => {
      const st = ctx.consoleStatuses.find((s) => s.consoleNodeId === c.id);
      return {
        consoleNodeId: c.id,
        name: resolveNodeName(ctx.rig, c),
        state: st?.state ?? 'disconnected',
        tcpLocked: st?.tcpLocked,
      };
    },
  );

  interface ScoredCandidate {
    consoleNode: HardwareNode;
    strip: ConsoleChannelStrip | null;
    inputPatch: ChannelPatch | null;
    reason: string;
    score: number;
    key: string;
  }

  const scored = new Map<string, ScoredCandidate>();
  const addCandidate = (cand: ScoredCandidate) => {
    const existing = scored.get(cand.key);
    if (!existing || cand.score > existing.score) {
      scored.set(cand.key, cand);
    }
  };

  for (const consoleNode of candidateConsoles.length > 0 ? candidateConsoles : consoleNodes) {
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
      const ann = inputPatch ? ctx.rig.annotations.channels[inputPatch.id] : undefined;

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

      // Full remaining phrase match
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

      // Direct keyword hits
      if (score === 0 && intent.keywords.length > 0) {
        const hits = intent.keywords.filter((kw) => kw.length >= 2 && haystackParts.includes(kw));
        if (hits.length > 0) {
          score = 60 + Math.min(25, hits.length * 12);
          reason = `Matched keyword(s): ${hits.join(', ')}`;
        }
      }

      // Audio domain synonym hits (e.g. "keys" -> Piano / Synth)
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

    // Also search unstripped input patches with Layer 2 annotations or names
    for (const pg of consoleNode.portGroups) {
      if (pg.direction === 'output') continue;
      for (const ch of pg.channels) {
        const ann = ctx.rig.annotations.channels[ch.id];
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
              reason: `Input slot match (${pg.code}.${ch.slot} "${resolveChannelName(ctx.rig, ch)}")`,
              score: 65,
              key: `${consoleNode.id}:in:${pg.code}:${ch.slot}`,
            });
          }
        }
      }
    }
  }

  // Build traces for top matches and expand cross-console linked peers (stage-wing <-> foh-wing)
  const topCandidates = Array.from(scored.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  const traces: SignalFlowTrace[] = [];
  const emittedKeys = new Set<string>();

  for (const cand of topCandidates) {
    if (emittedKeys.has(cand.key)) continue;
    emittedKeys.add(cand.key);

    const { trace, crossConsoleLinks } = buildTraceForStrip(
      ctx,
      cand.consoleNode,
      cand.strip,
      cand.inputPatch,
      cand.reason,
      cand.score,
    );
    traces.push(trace);

    // Follow cross-console tie-line split to peer console (unless user pinned a single consoleId)
    if (!intent.consoleFilter) {
      for (const link of crossConsoleLinks) {
        const peerConsole = consoleNodes.find((n) => n.id === link.peerConsoleId);
        if (!peerConsole) continue;
        const peerStrip =
          (peerConsole.channelStrips ?? []).find(
            (s) =>
              s.sourceGroup.toUpperCase() === link.peerGroup.toUpperCase() &&
              s.sourceSlot === link.peerSlot,
          ) ?? null;
        const peerInput =
          findInputChannelPatch(peerConsole, link.peerGroup, link.peerSlot) ?? null;
        const peerKey = peerStrip
          ? `${peerConsole.id}:${peerStrip.kind}:${peerStrip.index}`
          : `${peerConsole.id}:in:${link.peerGroup}:${link.peerSlot}`;

        if (emittedKeys.has(peerKey) || (!peerStrip && !peerInput)) continue;
        emittedKeys.add(peerKey);

        const peerBuilt = buildTraceForStrip(
          ctx,
          peerConsole,
          peerStrip,
          peerInput,
          `Cross-console split link from ${resolveNodeName(ctx.rig, cand.consoleNode)} (${link.peerGroup}.${link.peerSlot})`,
          Math.max(50, cand.score - 5),
        );
        traces.push(peerBuilt.trace);
      }
    }
  }

  // Aggregate and rank candidate root causes across all matched traces
  const allCauses: DiagnosticRootCause[] = [];
  const seenCauseKeys = new Set<string>();
  for (const t of traces) {
    for (const c of t.rootCauses) {
      const k = `${c.code}|${c.consoleId}|${c.stripRef ?? ''}`;
      if (!seenCauseKeys.has(k)) {
        seenCauseKeys.add(k);
        allCauses.push(c);
      }
    }
  }
  allCauses.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  let summary: string;
  if (traces.length === 0) {
    summary = `No matching channels or inputs found for "${input.query}". Try a channel number (e.g. "ch 12"), input slot (e.g. "A.15"), or scribble strip label.`;
  } else {
    const actionable = allCauses.filter((c) => c.severity === 'critical' || c.severity === 'warning');
    if (actionable.length === 0) {
      summary = `Traced ${traces.length} signal path(s) for "${input.query}": all checked channels appear healthy with no blocking mutes or routing faults.`;
    } else {
      summary = `Traced ${traces.length} signal path(s) for "${input.query}". Top finding: ${actionable[0].title} (${actionable[0].explanation})`;
    }
  }

  return {
    query: input.query,
    normalizedQuery: intent.normalized,
    timestamp: new Date().toISOString(),
    windowMs: ctx.windowMs,
    readOnly: true,
    consolesChecked,
    matches: traces,
    candidateRootCauses: allCauses,
    summary,
  };
}
