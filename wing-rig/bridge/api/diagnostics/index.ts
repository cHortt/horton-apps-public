import { resolveNodeName } from '../../../src/schema/helpers';
import {
  findInputChannelPatch,
  parseQueryIntent,
  resolveDiagnosticCandidates,
} from './resolver';
import { aggregateRootCauses, buildDiagnosticSummary } from './rootCauses';
import { buildTraceForStrip, summarizeTraceCompact } from './tracer';
import type {
  DiagnoseSignalFlowInput,
  DiagnosticContext,
  SignalFlowDiagnosticReport,
  SignalFlowTrace,
} from './types';

export * from './types';
export * from './resolver';
export * from './rootCauses';
export * from './tracer';

const DEFAULT_COMPACT_MAX_MATCHES = 5;
const MAX_ALLOWED_MATCHES = 20;

export function clampDiagnosticMaxMatches(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_COMPACT_MAX_MATCHES;
  return Math.max(1, Math.min(MAX_ALLOWED_MATCHES, Math.round(raw)));
}

/**
 * Compound cross-console signal-flow diagnostic tracer (strictly read-only).
 * Shared by `/api/v1/diagnose` and MCP tool `diagnose_signal_flow`.
 *
 * Defaults to `compact: true` (`maxMatches: 5`, max `20`) so broad queries stay concise
 * while still returning `totalMatches`, `truncated`, and ranked `candidateRootCauses`.
 */
export function diagnoseSignalFlow(
  ctx: DiagnosticContext,
  input: DiagnoseSignalFlowInput,
): SignalFlowDiagnosticReport {
  const compact = input.compact !== false;
  const maxMatches = clampDiagnosticMaxMatches(input.maxMatches);

  const intent = parseQueryIntent(input.query, input.consoleId);
  const consoleNodes = ctx.rig.nodes.filter((n) => n.kind === 'console');
  const candidateConsoles = intent.consoleFilter
    ? consoleNodes.filter((n) => n.id === intent.consoleFilter)
    : consoleNodes;
  const targetConsoles = candidateConsoles.length > 0 ? candidateConsoles : consoleNodes;

  const consolesChecked = targetConsoles.map((c) => {
    const st = ctx.consoleStatuses.find((s) => s.consoleNodeId === c.id);
    return {
      consoleNodeId: c.id,
      name: resolveNodeName(ctx.rig, c),
      state: st?.state ?? 'disconnected',
      tcpLocked: st?.tcpLocked,
    };
  });

  const allCandidates = resolveDiagnosticCandidates(ctx.rig, targetConsoles, intent);
  const topCandidates = allCandidates.slice(0, MAX_ALLOWED_MATCHES);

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

  const allCauses = aggregateRootCauses(traces);
  const summary = buildDiagnosticSummary(input.query, traces.length, allCauses);

  const totalMatches = traces.length;
  const truncated = compact && totalMatches > maxMatches;
  const returnedMatches = compact
    ? traces.slice(0, maxMatches).map((t) => summarizeTraceCompact(t))
    : traces;

  return {
    query: input.query,
    normalizedQuery: intent.normalized,
    timestamp: new Date().toISOString(),
    windowMs: ctx.windowMs,
    readOnly: true,
    compact,
    totalMatches,
    maxMatches,
    truncated,
    consolesChecked,
    matches: returnedMatches,
    candidateRootCauses: allCauses,
    summary,
  };
}
