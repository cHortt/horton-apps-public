import type {
  BridgeControlMode,
  LiveConsoleMeters,
  LiveConsoleStatus,
  LiveMeterReading,
  MeterEntityKind,
} from '../../src/schema/live';
import type { RigDocument } from '../../src/schema/rig';
import { resolveNodeName } from '../../src/schema/helpers';
import {
  diagnoseSignalFlow,
  type SignalFlowDiagnosticReport,
} from './diagnostics';

export interface AgentHealthResponse {
  status: 'ok';
  bridgeVersion: string;
  mode: 'live' | 'simulator';
  controlMode: BridgeControlMode;
  controlModeUpdatedAt?: string;
  readOnlyApi: boolean;
  readOnlyEnforced: boolean;
  uptimeSec: number;
  connectedWsClients: number;
  meterStreaming: {
    active: boolean;
    wsSubscribers: number;
  };
  consoles: Array<{
    consoleNodeId: string;
    name?: string;
    model?: string;
    state: LiveConsoleStatus['state'];
    mode: LiveConsoleStatus['mode'];
    tcpLocked?: boolean;
    lastSyncedAt?: string;
  }>;
}

export interface AgentRigResponse {
  readOnly: true;
  controlMode: BridgeControlMode;
  readOnlyEnforced: boolean;
  timestamp: string;
  consoles: LiveConsoleStatus[];
  rig?: RigDocument;
  summary?: {
    id: string;
    name: string;
    venue: string;
    updatedAt: string;
    consoles: Array<{
      id: string;
      name: string;
      model: string;
      zone: string;
      activeStrips: number;
      mixBuses: number;
      strips: Array<{
        ref: string;
        name: string;
        source: string;
        muted?: boolean;
        faderDb?: number;
      }>;
    }>;
    nodeCount: number;
    trunkCount: number;
  };
}

export interface AgentMetersResponse {
  readOnly: true;
  timestamp: string;
  windowMs: number;
  consoles: LiveConsoleMeters[];
}

export interface AgentServiceBridgeAdapter {
  getBridgeVersion: () => string;
  getMode: () => 'live' | 'simulator';
  getControlMode: () => BridgeControlMode;
  getControlModeUpdatedAt?: () => string | undefined;
  isReadOnlyEnforced: () => boolean;
  getUptimeSec: () => number;
  getConnectedWsClients: () => number;
  getMeterStreamingStatus: () => { active: boolean; wsSubscribers: number };
  getRigDocument: () => RigDocument;
  getConsoleStatuses: () => LiveConsoleStatus[];
  getConsoleAeData: (consoleNodeId: string) => Readonly<Record<string, unknown>> | undefined;
  sampleConsoleMeters: (options: {
    consoleId?: string;
    windowMs: number;
    filter?: (kind: MeterEntityKind, index: number) => boolean;
  }) => Promise<LiveConsoleMeters[]>;
}

/**
 * Parses a channel filter CSV like "1,2,12", "ch1,ch5,bus3,main1", or "ch:1,aux:2".
 */
export function parseChannelFilterCsv(
  csv?: string,
): ((kind: MeterEntityKind, index: number) => boolean) | undefined {
  if (!csv || !csv.trim()) return undefined;
  const allowed = new Set<string>();
  for (const raw of csv.split(',')) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    if (/^\d+$/.test(token)) {
      allowed.add(`ch:${Number.parseInt(token, 10)}`);
      continue;
    }
    const m = /^(ch|aux|bus|main|mtx)[:.\s-]?0*(\d+)$/.exec(token);
    if (m) {
      allowed.add(`${m[1]}:${Number.parseInt(m[2], 10)}`);
    }
  }
  if (allowed.size === 0) return undefined;
  return (kind, index) => allowed.has(`${kind}:${index}`);
}

export function clampSampleWindowMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 350;
  return Math.max(50, Math.min(2000, Math.round(raw)));
}

/**
 * Tier 0 read-only service shared between `/api/v1/*` REST routes and `/mcp` tools.
 * Zero console writes or mutating operations exist on this class.
 */
export class AgentReadOnlyService {
  private readonly bridge: AgentServiceBridgeAdapter;

  constructor(bridge: AgentServiceBridgeAdapter) {
    this.bridge = bridge;
  }

  getV1Health(): AgentHealthResponse {
    const consoles = this.bridge.getConsoleStatuses();
    const controlMode = this.bridge.getControlMode();
    const readOnlyEnforced = this.bridge.isReadOnlyEnforced();
    return {
      status: 'ok',
      bridgeVersion: this.bridge.getBridgeVersion(),
      mode: this.bridge.getMode(),
      controlMode,
      controlModeUpdatedAt: this.bridge.getControlModeUpdatedAt?.(),
      readOnlyApi: readOnlyEnforced || controlMode !== 'rehearsal',
      readOnlyEnforced,
      uptimeSec: this.bridge.getUptimeSec(),
      connectedWsClients: this.bridge.getConnectedWsClients(),
      meterStreaming: this.bridge.getMeterStreamingStatus(),
      consoles: consoles.map((c) => ({
        consoleNodeId: c.consoleNodeId,
        name: c.name ?? c.binding.expectedName,
        model: c.model ?? c.binding.model,
        state: c.state,
        mode: c.mode,
        tcpLocked: c.tcpLocked,
        lastSyncedAt: c.lastSyncedAt,
      })),
    };
  }

  getRig(options?: { compact?: boolean }): AgentRigResponse {
    const rig = this.bridge.getRigDocument();
    const consoles = this.bridge.getConsoleStatuses();
    const controlMode = this.bridge.getControlMode();
    const readOnlyEnforced = this.bridge.isReadOnlyEnforced();

    if (options?.compact) {
      const consoleNodes = rig.nodes.filter((n) => n.kind === 'console');
      return {
        readOnly: true,
        controlMode,
        readOnlyEnforced,
        timestamp: new Date().toISOString(),
        consoles,
        summary: {
          id: rig.id,
          name: rig.name,
          venue: rig.venue,
          updatedAt: rig.updatedAt,
          nodeCount: rig.nodes.length,
          trunkCount: rig.trunks.length,
          consoles: consoleNodes.map((c) => ({
            id: c.id,
            name: resolveNodeName(rig, c),
            model: c.model,
            zone: c.zone,
            activeStrips: c.channelStrips?.length ?? 0,
            mixBuses: c.mixBuses.length,
            strips: (c.channelStrips ?? []).map((s) => ({
              ref: `${s.kind.toUpperCase()} ${s.index}`,
              name: s.resolvedName,
              source: s.sourceGroup === 'OFF' ? 'OFF' : `${s.sourceGroup}.${s.sourceSlot}`,
              muted: s.muted,
              faderDb: s.faderDb,
            })),
          })),
        },
      };
    }

    return {
      readOnly: true,
      controlMode,
      readOnlyEnforced,
      timestamp: new Date().toISOString(),
      consoles,
      rig,
    };
  }

  async getMeters(options?: {
    consoleId?: string;
    channels?: string;
    windowMs?: number;
  }): Promise<AgentMetersResponse> {
    const windowMs = clampSampleWindowMs(options?.windowMs);
    const filter = parseChannelFilterCsv(options?.channels);
    const consoles = await this.bridge.sampleConsoleMeters({
      consoleId: options?.consoleId?.trim() || undefined,
      windowMs,
      filter,
    });

    // When no channel filter is given, keep active/named or non-silent readings plus all active strips
    const rig = this.bridge.getRigDocument();
    const trimmedConsoles: LiveConsoleMeters[] = filter
      ? consoles
      : consoles.map((cm) => {
          const consoleNode = rig.nodes.find((n) => n.id === cm.consoleNodeId);
          const activeKeys = new Set<string>();
          if (consoleNode) {
            for (const s of consoleNode.channelStrips ?? []) {
              activeKeys.add(`${s.kind}:${s.index}`);
            }
            for (const b of consoleNode.mixBuses) {
              if (b.kind === 'bus' || b.kind === 'main' || b.kind === 'mtx') {
                activeKeys.add(`${b.kind}:${b.index}`);
              }
            }
          }
          const filteredReadings: LiveMeterReading[] =
            activeKeys.size > 0
              ? cm.readings.filter(
                  (r) =>
                    activeKeys.has(`${r.kind}:${r.index}`) ||
                    r.signalPresent ||
                    (r.stages?.preFader.peakDb ?? -90) > -60,
                )
              : cm.readings;
          return {
            ...cm,
            readings: filteredReadings,
          };
        });

    return {
      readOnly: true,
      timestamp: new Date().toISOString(),
      windowMs,
      consoles: trimmedConsoles,
    };
  }

  async diagnose(options: {
    query: string;
    consoleId?: string;
    windowMs?: number;
    compact?: boolean;
    maxMatches?: number;
  }): Promise<SignalFlowDiagnosticReport> {
    const windowMs = clampSampleWindowMs(options.windowMs);
    const rig = this.bridge.getRigDocument();
    const consoleStatuses = this.bridge.getConsoleStatuses();
    const sampled = await this.bridge.sampleConsoleMeters({
      consoleId: options.consoleId?.trim() || undefined,
      windowMs,
    });

    const metersByConsole = new Map<string, LiveConsoleMeters>();
    for (const cm of sampled) {
      metersByConsole.set(cm.consoleNodeId, cm);
    }

    const aeDataByConsole = new Map<string, Readonly<Record<string, unknown>>>();
    for (const node of rig.nodes) {
      if (node.kind !== 'console') continue;
      const ae = this.bridge.getConsoleAeData(node.id);
      if (ae) aeDataByConsole.set(node.id, ae);
    }

    return diagnoseSignalFlow(
      {
        rig,
        consoleStatuses,
        metersByConsole,
        aeDataByConsole,
        windowMs,
      },
      {
        query: options.query,
        consoleId: options.consoleId?.trim() || undefined,
        compact: options.compact,
        maxMatches: options.maxMatches,
      },
    );
  }
}
