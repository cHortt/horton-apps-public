import type { LiveMeterReading, LiveMeterStageReading } from '../../../src/schema/live';
import { WING_METER_SIGNAL_THRESHOLD_DB } from '../../protocol/wingCodec';
import type {
  DiagnosticHeadampInfo,
  DiagnosticRootCause,
  DiagnosticSeverity,
  DiagnosticStripInfo,
  SignalFlowTrace,
} from './types';

export const SEVERITY_ORDER: Record<DiagnosticSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
  ok: 3,
};

export interface RootCauseEvaluationInput {
  consoleNodeId: string;
  consoleName: string;
  consoleState: string;
  srcGroup: string;
  srcSlot: number;
  headamp: DiagnosticHeadampInfo | null;
  stripInfo: DiagnosticStripInfo | null;
  stripMeter: LiveMeterReading | undefined;
  sampleCount: number;
  inputStage: LiveMeterStageReading | null;
  preFaderStage: LiveMeterStageReading | null;
  postFaderStage: LiveMeterStageReading | null;
}

export function evaluateTraceRootCauses(input: RootCauseEvaluationInput): DiagnosticRootCause[] {
  const {
    consoleNodeId,
    consoleName,
    consoleState,
    srcGroup,
    srcSlot,
    headamp,
    stripInfo,
    stripMeter,
    sampleCount,
    inputStage,
    preFaderStage,
    postFaderStage,
  } = input;

  const causes: DiagnosticRootCause[] = [];
  const stripRef = stripInfo?.stripRef;

  if (consoleState !== 'live') {
    causes.push({
      code: 'console_disconnected',
      severity: 'critical',
      consoleId: consoleNodeId,
      stripRef,
      title: `${consoleName} is ${consoleState}`,
      explanation: `Bridge connection to ${consoleName} (${consoleNodeId}) is currently "${consoleState}". Live meters and real-time console state cannot be verified until connected.`,
    });
  }

  if (srcGroup === 'OFF' || srcSlot <= 0) {
    causes.push({
      code: 'unrouted_source',
      severity: 'critical',
      consoleId: consoleNodeId,
      stripRef,
      title: 'Channel source is OFF (unrouted)',
      explanation: `${stripRef ?? 'This channel'} on ${consoleName} has no input source patched (in.conn.grp = OFF).`,
    });
  }

  if (headamp?.muted) {
    causes.push({
      code: 'headamp_muted',
      severity: 'critical',
      consoleId: consoleNodeId,
      stripRef,
      title: `Preamp / headamp ${headamp.sourceGroup}.${headamp.sourceSlot} is muted`,
      explanation: `Input source ${headamp.sourceGroup}.${headamp.sourceSlot} on ${consoleName} has headamp mute enabled, blocking audio before the channel strip.`,
    });
  }

  const hasLiveMeterData = Boolean(stripMeter && sampleCount > 0);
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
      consoleId: consoleNodeId,
      stripRef,
      title: `No live audio detected at input ${srcGroup}.${srcSlot}`,
      explanation: `Meters on ${consoleName} ${stripRef ?? ''} show silence at input (${inputStage?.peakDb ?? -90} dBFS peak) and pre-fader (${preFaderStage?.peakDb ?? -90} dBFS). Check stage cabling, instrument output/DI box, phantom power (+48V is ${headamp?.phantom48v ? 'ON' : 'OFF'}), or headamp gain (${headamp?.gainDb ?? 0} dB).`,
    });
  }

  if (stripInfo?.muted) {
    causes.push({
      code: 'channel_muted',
      severity: 'critical',
      consoleId: consoleNodeId,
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
      consoleId: consoleNodeId,
      stripRef,
      title: `Blocked by ${parts.join(', ')}`,
      explanation: `${stripRef ?? 'Channel'} on ${consoleName} is assigned to ${parts.join(', ')}, which suppresses post-fader output.`,
    });
  }

  if (stripInfo && typeof stripInfo.faderDb === 'number' && stripInfo.faderDb <= -140) {
    causes.push({
      code: 'fader_at_infinity',
      severity: 'warning',
      consoleId: consoleNodeId,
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
      consoleId: consoleNodeId,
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
        consoleId: consoleNodeId,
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
        consoleId: consoleNodeId,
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
      consoleId: consoleNodeId,
      stripRef,
      title: `Signal clipping detected on ${stripRef ?? consoleName}`,
      explanation: `Peak meter hit ${Math.max(inputStage?.peakDb ?? -90, preFaderStage?.peakDb ?? -90, postFaderStage?.peakDb ?? -90)} dBFS on ${consoleName} ${stripRef ?? ''}. Check headamp gain or trim.`,
    });
  }

  if (causes.length === 0) {
    causes.push({
      code: 'signal_healthy',
      severity: 'ok',
      consoleId: consoleNodeId,
      stripRef,
      title: `Signal flow healthy on ${consoleName}${stripRef ? ` ${stripRef}` : ''}`,
      explanation: postSignalPresent
        ? `Live audio confirmed end-to-end on ${consoleName} ${stripRef ?? ''}: input ${inputStage?.peakDb ?? preFaderStage?.peakDb ?? 'n/a'} dBFS -> post-fader ${postFaderStage!.peakDb} dBFS peak (${postFaderStage!.rmsDb} dBFS RMS).`
        : `Routing, mute, and fader settings on ${consoleName} ${stripRef ?? ''} look healthy (no blocking mutes or unrouted sources found).`,
    });
  }

  causes.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return causes;
}

export function aggregateRootCauses(traces: SignalFlowTrace[]): DiagnosticRootCause[] {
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
  return allCauses;
}

export function buildDiagnosticSummary(
  query: string,
  traceCount: number,
  allCauses: DiagnosticRootCause[],
): string {
  if (traceCount === 0) {
    return `No matching channels or inputs found for "${query}". Try a channel number (e.g. "ch 12"), input slot (e.g. "A.15"), or scribble strip label.`;
  }
  const actionable = allCauses.filter((c) => c.severity === 'critical' || c.severity === 'warning');
  if (actionable.length === 0) {
    return `Traced ${traceCount} signal path(s) for "${query}": all checked channels appear healthy with no blocking mutes or routing faults.`;
  }
  return `Traced ${traceCount} signal path(s) for "${query}". Top finding: ${actionable[0].title} (${actionable[0].explanation})`;
}
