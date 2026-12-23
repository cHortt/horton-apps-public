import type {
  ChannelPatch,
  ConsoleChannelStrip,
  HardwareNode,
  PortGroupCode,
  RigDocument,
} from '../../../src/schema/rig';
import {
  resolveBusName,
  resolveChannelName,
  resolveNodeName,
  resolveTrunkName,
} from '../../../src/schema/helpers';
import { WING_METER_CLIP_THRESHOLD_DB } from '../../protocol/wingCodec';
import { findInputChannelPatch, findMeterReading, readAePath } from './resolver';
import { evaluateTraceRootCauses } from './rootCauses';
import type {
  CompactSignalFlowMatch,
  DiagnosticContext,
  DiagnosticDcaInfo,
  DiagnosticHeadampInfo,
  DiagnosticMuteGroupInfo,
  DiagnosticSendInfo,
  DiagnosticStripInfo,
  DiagnosticTransportHop,
  SignalFlowTrace,
} from './types';

export function parseDcaAndMgrpAssignments(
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
        name: (typeof rawDca?.name === 'string' && rawDca.name.trim()) || `DCA ${idx}`,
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
        name: (typeof rawMgrp?.name === 'string' && rawMgrp.name.trim()) || `MGRP ${idx}`,
        muted: Boolean(rawMgrp?.mute),
      });
    }
  }

  return { dcas, muteGroups };
}

export function findTransportHops(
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

  // 2. Check if this console directly passes this input out over a cross-console trunk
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

export function buildTraceForStrip(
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
  const inputClip = Boolean(inputStage && inputStage.peakDb >= WING_METER_CLIP_THRESHOLD_DB);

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
    const stripMuted = Boolean(typeof rawStrip?.mute === 'boolean' ? rawStrip.mute : strip.muted);
    const faderDb =
      typeof rawStrip?.fdr === 'number' ? Math.round(rawStrip.fdr * 10) / 10 : strip.faderDb;
    const rawInSet = (rawStrip?.in as Record<string, unknown> | undefined)?.set as
      | Record<string, unknown>
      | undefined;
    const trimDb =
      typeof rawInSet?.trim === 'number' ? Math.round(rawInSet.trim * 10) / 10 : strip.trimDb;
    const tags =
      typeof rawStrip?.tags === 'string' && rawStrip.tags.trim()
        ? rawStrip.tags.trim()
        : strip.tags;

    const { dcas, muteGroups } = parseDcaAndMgrpAssignments(tags, aeData);

    const busSends: DiagnosticSendInfo[] = strip.busSends.map((bs) => {
      const busObj = consoleNode.mixBuses.find((b) => b.kind === 'bus' && b.index === bs.busIndex);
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
      const mainObj = consoleNode.mixBuses.find((b) => b.kind === 'main' && b.index === mainIdx);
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

  const causes = evaluateTraceRootCauses({
    consoleNodeId: consoleNode.id,
    consoleName,
    consoleState,
    srcGroup,
    srcSlot,
    headamp,
    stripInfo,
    stripMeter,
    sampleCount: consoleMeters?.sampleCount ?? 0,
    inputStage,
    preFaderStage,
    postFaderStage,
  });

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
 * Projects a full SignalFlowTrace into a compact, token-efficient summary for agent queries.
 */
export function summarizeTraceCompact(trace: SignalFlowTrace): CompactSignalFlowMatch {
  const source =
    trace.headamp
      ? `${trace.headamp.sourceGroup}.${trace.headamp.sourceSlot}`
      : trace.strip && trace.strip.sourceGroup !== 'OFF'
        ? `${trace.strip.sourceGroup}.${trace.strip.sourceSlot}`
        : 'OFF';

  return {
    consoleNodeId: trace.consoleNodeId,
    consoleName: trace.consoleName,
    consoleState: trace.consoleState,
    displayLabel: trace.displayLabel,
    matchReason: trace.matchReason,
    matchScore: trace.matchScore,
    stripRef: trace.strip?.stripRef ?? null,
    source,
    muted: Boolean(trace.strip?.muted || trace.headamp?.muted),
    faderDb: trace.strip?.faderDb,
    gainDb: trace.headamp?.gainDb,
    phantom48v: trace.headamp?.phantom48v,
    meters: {
      inputPeakDb: trace.meters.input?.peakDb ?? null,
      preFaderPeakDb: trace.meters.preFader?.peakDb ?? null,
      postFaderPeakDb: trace.meters.postFader?.peakDb ?? null,
      postFaderRmsDb: trace.meters.postFader?.rmsDb ?? null,
      signalPresent: trace.meters.signalPresent,
      clip: trace.meters.clip,
    },
    transportSummary: trace.transport.map(
      (h) => `${h.fromNodeName} ${h.fromPort} -> ${h.toNodeName} ${h.toPort} (${h.protocol})`,
    ),
    rootCauses: trace.rootCauses,
  };
}
