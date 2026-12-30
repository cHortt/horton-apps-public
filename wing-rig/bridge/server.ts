import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BridgeAuditChange,
  BridgeClientMessage,
  BridgeControlMode,
  BridgeServerMessage,
  ConsoleBinding,
  LiveBridgeHealth,
  LiveChangeEvent,
  LiveConsoleConnectionState,
  LiveConsoleMeters,
  LiveConsoleStatus,
  LiveDriftConflict,
  LivePushConfirmations,
  LivePushConsolePlan,
  LivePushPreview,
  LiveRollbackRecord,
  MeterEntityKind,
  MixMeterReading,
  WingDiscoveryInfo,
  WingPrimitiveValue,
} from '../src/schema/live';
import type { StagedPatchEntry } from '../src/schema/patch';
import { compileStagedEntriesToWingBatches } from '../src/parser/wingPatchCompiler';
import { WING_DEFAULT_PORT } from './protocol/wingCodec';
import { discoverWingConsoles } from './protocol/wingDiscovery';
import { WingTcpClient, type WingParamChange } from './protocol/wingTcpClient';
import { MinimalWsServer, type WsClient } from './protocol/wsServer';
import { AgentAuthManager } from './security/agentAuth';
import { PinAuthManager, createPinHash } from './security/pinAuth';
import { AgentReadOnlyService } from './api/agentService';
import {
  BridgeWriteService,
  type Tier1BusSendInput,
  type Tier1FaderInput,
  type Tier1MuteInput,
  type Tier1ProcessingInput,
  type Tier2ConfirmInput,
  type Tier2StageInput,
} from './api/writeService';
import { handleMcpStreamableHttpRequest } from './api/mcpHandler';
import { MusicianMixService } from './api/musicianService';
import { AuditLogStore } from './store/auditLog';
import { BridgeStore } from './store/bridgeStore';
import { MockWingServer } from './simulator/mockWingServer';
import { isValidBusIndex } from '../src/mix/sandbox';
import type {
  MixBusSnapshot,
  MixHistoryEntry,
  MixIntentResolver,
  MixOrigin,
  MixSourceKind,
} from '../src/mix/types';

export const BRIDGE_VERSION = '0.5.0-phase3-mix';
const MAX_RECENT_CHANGES = 60;
const MAX_ROLLBACK_RECORDS = 20;
const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MB safety limit for /api/v1 & /mcp POST bodies

type WsClientProfile = 'operator' | 'mix';

interface WsClientSession {
  client: WsClient;
  profile: WsClientProfile;
  /** Currently selected monitor bus (1..16) for musician `/mix` clients; null until selected */
  selectedBusIndex: number | null;
}

/**
 * Explicit allowlist of server->client WebSocket message types permitted for `/mix` musician clients.
 * Ensures operator-only broadcasts (hello, rig_state, health, live_change, audit_*, control_mode, full meters)
 * can never accidentally leak to musician connections.
 */
const MUSICIAN_ALLOWED_SERVER_MESSAGE_TYPES: ReadonlySet<BridgeServerMessage['type']> = new Set([
  'pong',
  'mix_catalog',
  'mix_bus_state',
  'mix_bus_updated',
  'mix_action_result',
  'mix_meters',
  'error',
]);

/**
 * Explicit allowlist of client->server WebSocket commands permitted on `/mix` musician connections.
 * Prevents musician connections from invoking operator/FOH control, audit, or rig-mutation commands.
 */
const MUSICIAN_ALLOWED_CLIENT_MESSAGE_TYPES: ReadonlySet<BridgeClientMessage['type']> = new Set([
  'ping',
  'subscribe_meters',
  'unsubscribe_meters',
  'mix_get_catalog',
  'mix_get_bus',
  'mix_set_send',
  'mix_set_master',
  'mix_chat',
  'mix_undo',
  'mix_reset',
]);

function parseWsClientHandshake(searchParams: URLSearchParams): {
  profile: WsClientProfile;
  selectedBusIndex: number | null;
} {
  const rawProfile = (searchParams.get('client') ?? searchParams.get('profile') ?? '')
    .trim()
    .toLowerCase();
  if (rawProfile !== 'mix' && rawProfile !== 'musician') {
    return { profile: 'operator', selectedBusIndex: null };
  }
  const rawBus = searchParams.get('bus');
  const parsedBus = rawBus ? Number.parseInt(rawBus, 10) : Number.NaN;
  return {
    profile: 'mix',
    selectedBusIndex: isValidBusIndex(parsedBus) ? parsedBus : null,
  };
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export interface WingBridgeServerOptions {
  host?: string;
  port?: number;
  distDir?: string;
  dataDir?: string;
  mode?: 'live' | 'simulator';
  /** When true, enforces strict read-only mode (disables PIN arming and all console writes) */
  readOnly?: boolean;
  /** Optional initial PIN (hashed in memory; never persisted in plaintext) */
  initialPin?: string;
  /** Optional explicit bearer credential for /api/v1/* and /mcp (hashed in memory; never logged in live mode) */
  agentToken?: string;
  /** Session auto-lock timeout in milliseconds (default 15 minutes) */
  autoLockMs?: number;
  /** Optional override for Tier 2 confirmToken TTL in milliseconds (default 5 minutes) */
  confirmTokenTtlMs?: number;
  /** Throttled meter broadcast interval for subscribed WS clients in ms (default 100ms / 10 Hz) */
  meterBroadcastIntervalMs?: number;
  initialBindings?: ConsoleBinding[];
  initialStaticTargets?: Array<{ host: string; port?: number }>;
  /** Optional simulated WING servers (attached in simulator mode / tests) */
  simulators?: Array<{ consoleNodeId: string; server: MockWingServer }>;
  /** Skip broadcast UDP discovery (used in simulator-only mode and tests) */
  skipBroadcastDiscovery?: boolean;
  /** Discovery poll interval in ms (0 disables periodic discovery) */
  discoveryIntervalMs?: number;
  /** Optional private signed webhook fallback URL for Phase 3 /mix (never committed) */
  mixWebhookUrl?: string;
  /** Optional HMAC-SHA256 signing secret for /mix webhook fallback (never committed) */
  mixWebhookSecret?: string;
  /** Optional custom MixIntentResolver chain (for tests or custom LocalLlmResolver injection) */
  mixResolvers?: MixIntentResolver[];
}

interface ManagedConsoleRuntime {
  binding: ConsoleBinding;
  client: WingTcpClient | null;
  status: LiveConsoleStatus;
  connectedIp?: string;
  connectedPort?: number;
}

interface StoredRollback {
  record: LiveRollbackRecord;
  restoreByConsole: Map<string, Array<{ path: string; value: string | number | boolean }>>;
}

function valuesDiffer(a: WingPrimitiveValue, b: WingPrimitiveValue): boolean {
  if (a === b) return false;
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) > 0.001;
  }
  return true;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request body exceeds 1 MB limit.');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

/**
 * Always-on LAN Bridge for WING Rig Visualizer:
 * - Serves wing-rig static build (wing-rig/dist/) over HTTP on LAN
 * - Connects to bound Behringer WING consoles over Native TCP 2222 (Ch 2 control + Ch 3 meters)
 * - Exposes /ws WebSocket with opt-in throttled live meter streaming
 * - Exposes bearer-token authenticated, strictly read-only /api/v1/* and Streamable HTTP /mcp
 */
export class WingBridgeServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly distDir?: string;
  private readonly mode: 'live' | 'simulator';
  private readonly readOnlyEnforced: boolean;
  private readonly skipBroadcastDiscovery: boolean;
  private readonly discoveryIntervalMs: number;
  private readonly meterBroadcastIntervalMs: number;
  private readonly startedAtMs = Date.now();

  readonly store: BridgeStore;
  readonly auditLog: AuditLogStore;
  readonly pinAuth: PinAuthManager;
  readonly agentAuth: AgentAuthManager;
  readonly agentService: AgentReadOnlyService;
  readonly writeService: BridgeWriteService;
  readonly musicianService: MusicianMixService;
  private readonly wsServer: MinimalWsServer;
  private httpServer: http.Server | null = null;
  private actualPort = 0;

  private readonly simulatorsByNodeId = new Map<string, MockWingServer>();
  private readonly runtimes = new Map<string, ManagedConsoleRuntime>();
  private readonly clientSessions = new Map<string, WsClientSession>();
  private readonly meterSubscribers = new Map<string, WsClient>();
  private meterPollIntervalMs: number;
  private meterBroadcastTimer: ReturnType<typeof setInterval> | null = null;
  private discoveredBySerial = new Map<string, WingDiscoveryInfo>();
  private recentChanges: LiveChangeEvent[] = [];
  private rollbacks: StoredRollback[] = [];
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private changeSeq = 1;
  private rollbackSeq = 1;
  private previewSeq = 1;

  constructor(options: WingBridgeServerOptions = {}) {
    this.host = options.host ?? '0.0.0.0';
    this.requestedPort = options.port ?? 8765;
    this.distDir = options.distDir;
    this.mode = options.mode ?? 'live';
    this.readOnlyEnforced = options.readOnly === true;
    this.skipBroadcastDiscovery = options.skipBroadcastDiscovery ?? this.mode === 'simulator';
    this.discoveryIntervalMs = options.discoveryIntervalMs ?? 30_000;
    this.meterBroadcastIntervalMs = Math.max(
      65,
      Math.min(500, options.meterBroadcastIntervalMs ?? 100),
    );
    this.meterPollIntervalMs = this.meterBroadcastIntervalMs;

    this.store = new BridgeStore({
      dataDir: options.dataDir,
      initialBindings: options.initialBindings,
      initialStaticTargets: options.initialStaticTargets,
    });

    this.auditLog = new AuditLogStore({
      dataDir: options.dataDir,
    });

    const initialHash =
      options.initialPin && options.initialPin.trim().length >= 4
        ? createPinHash(options.initialPin.trim())
        : this.store.getPinHash();

    this.pinAuth = new PinAuthManager({
      readOnlyEnforced: this.readOnlyEnforced,
      autoLockMs: options.autoLockMs,
      initialPinHash: initialHash,
      onPinHashChanged: (hash) => {
        this.store.setPinHash(hash);
      },
    });

    this.agentAuth = new AgentAuthManager({
      mode: this.mode,
      explicitCredential: options.agentToken,
      persistedHash: this.store.getAgentTokenHash(),
      onHashUpdated: (hash) => {
        if (options.dataDir) {
          this.store.setAgentTokenHash(hash);
        }
      },
    });

    this.writeService = new BridgeWriteService({
      isReadOnlyEnforced: () => this.readOnlyEnforced,
      getRigDocument: () => this.store.getRig(),
      getConsoleHandle: (consoleNodeId) => {
        const rt = this.runtimes.get(consoleNodeId);
        if (!rt || !rt.client) return undefined;
        const client = rt.client;
        return {
          consoleNodeId,
          consoleName: rt.status.name ?? rt.binding.expectedName ?? consoleNodeId,
          state: rt.status.state,
          isSynced: client.isSynced,
          isTcpLocked: client.isTcpLocked,
          getParameterValue: (p) => client.getParameterValue(p),
          writeParametersAndConfirm: (writes) => client.writeParametersAndConfirm(writes),
        };
      },
      auditLog: this.auditLog,
      confirmTokenTtlMs: options.confirmTokenTtlMs,
      onControlModeChanged: (info) => {
        this.broadcastToOperators({ type: 'control_mode', controlMode: info });
        this.broadcastHealth();
      },
      onAuditEntryAppended: (entry) => {
        this.broadcastToOperators({ type: 'audit_entry', entry });
        this.broadcastToOperators({ type: 'audit_history', entries: this.auditLog.getRecent(60) });
        this.broadcastHealth();
      },
    });

    this.agentService = new AgentReadOnlyService({
      getBridgeVersion: () => BRIDGE_VERSION,
      getMode: () => this.mode,
      getControlMode: () => this.writeService.getControlMode(),
      getControlModeUpdatedAt: () => this.writeService.getControlModeInfo().updatedAt,
      isReadOnlyEnforced: () => this.readOnlyEnforced,
      getUptimeSec: () => Math.floor((Date.now() - this.startedAtMs) / 1000),
      getConnectedWsClients: () => this.wsServer.clientCount,
      getMeterStreamingStatus: () => ({
        active: this.meterSubscribers.size > 0,
        wsSubscribers: this.meterSubscribers.size,
      }),
      getRigDocument: () => this.store.getRig(),
      getConsoleStatuses: () => Array.from(this.runtimes.values()).map((r) => ({ ...r.status })),
      getConsoleAeData: (consoleNodeId) => this.runtimes.get(consoleNodeId)?.client?.getAeData(),
      sampleConsoleMeters: (opts) => this.sampleConsoleMeters(opts),
    });

    this.musicianService = new MusicianMixService({
      isReadOnlyEnforced: () => this.readOnlyEnforced,
      getBridgeMode: () => this.mode,
      getControlMode: () => this.writeService.getControlMode(),
      getMonitorConsoleHandle: () => this.resolveMonitorConsoleHandle(),
      auditLog: this.auditLog,
      resolvers: options.mixResolvers,
      webhookUrl: options.mixWebhookUrl,
      webhookSecret: options.mixWebhookSecret,
      onAuditEntryAppended: (entry) => {
        this.broadcastToOperators({ type: 'audit_entry', entry });
        this.broadcastToOperators({ type: 'audit_history', entries: this.auditLog.getRecent(60) });
        this.broadcastHealth();
      },
      onBusUpdated: (busIndex, snapshot, historyEntry) => {
        this.broadcastBusUpdate(busIndex, snapshot, historyEntry);
      },
    });

    if (options.simulators) {
      for (const sim of options.simulators) {
        this.simulatorsByNodeId.set(sim.consoleNodeId, sim.server);
      }
    }

    this.wsServer = new MinimalWsServer({
      path: '/ws',
      onConnection: (client) => this.handleWsConnect(client),
      onMessage: (client, text) => {
        void this.handleWsMessage(client, text);
      },
      onClose: (client) => {
        this.clientSessions.delete(client.id);
        this.pinAuth.removeClient(client.id);
        this.removeMeterSubscriber(client.id);
        this.broadcastHealth();
      },
    });
  }

  get port(): number {
    return this.actualPort;
  }

  /**
   * Resolves the bound Monitor Console runtime strictly (never FOH).
   */
  private resolveMonitorConsoleRuntime(): ManagedConsoleRuntime | undefined {
    const all = Array.from(this.runtimes.values()).filter(
      (rt) =>
        rt.binding.role !== 'foh' && !/(^|[-_])foh($|[-_])/i.test(rt.binding.consoleNodeId),
    );
    return (
      all.find((rt) => rt.binding.role === 'stage' || rt.binding.consoleNodeId === 'stage-wing') ??
      all[0]
    );
  }

  /**
   * Resolves the bound Monitor Console strictly (never FOH).
   */
  private resolveMonitorConsoleHandle() {
    const chosen = this.resolveMonitorConsoleRuntime();
    if (!chosen || !chosen.client) return undefined;
    const client = chosen.client;
    return {
      consoleNodeId: chosen.binding.consoleNodeId,
      consoleName: 'Monitor Console',
      role: chosen.binding.role,
      state: chosen.status.state,
      isSynced: client.isSynced,
      isTcpLocked: client.isTcpLocked,
      getAeData: () => client.getAeData(),
      getParameterValue: (p: string) => client.getParameterValue(p),
      writeParametersAndConfirm: (writes: Array<{ path: string; value: string | number | boolean }>) =>
        client.writeParametersAndConfirm(writes),
    };
  }

  getHealth(): LiveBridgeHealth {
    const modeInfo = this.writeService.getControlModeInfo();
    return {
      bridgeVersion: BRIDGE_VERSION,
      mode: this.mode,
      controlMode: modeInfo.mode,
      controlModeUpdatedAt: modeInfo.updatedAt,
      controlModeReason: modeInfo.reason,
      readOnlyEnforced: this.readOnlyEnforced,
      pinConfigured: this.pinAuth.isPinConfigured,
      uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
      connectedClients: this.wsServer.clientCount,
      meterSubscribers: this.meterSubscribers.size,
      meterStreamingActive: this.meterSubscribers.size > 0,
      consoles: Array.from(this.runtimes.values()).map((r) => ({ ...r.status })),
      discoveredConsoles: Array.from(this.discoveredBySerial.values()),
      recentChanges: [...this.recentChanges],
      rollbacks: this.rollbacks.map((r) => ({ ...r.record })),
      auditEntries: this.auditLog.getRecent(60),
    };
  }

  /**
   * Samples short-window peak & RMS dBFS meters from bound consoles on demand.
   */
  async sampleConsoleMeters(options?: {
    consoleId?: string;
    windowMs?: number;
    filter?: (kind: MeterEntityKind, index: number) => boolean;
  }): Promise<LiveConsoleMeters[]> {
    const windowMs = Math.max(50, Math.min(2000, options?.windowMs ?? 350));
    const targets = Array.from(this.runtimes.values()).filter(
      (rt) => !options?.consoleId || rt.binding.consoleNodeId === options.consoleId,
    );

    const results = await Promise.all(
      targets.map(async (rt): Promise<LiveConsoleMeters> => {
        if (!rt.client || !rt.client.isConnected) {
          return {
            consoleNodeId: rt.binding.consoleNodeId,
            timestamp: new Date().toISOString(),
            windowMs,
            sampleCount: 0,
            readings: [],
          };
        }
        const snap = await rt.client.sampleMeters({ windowMs, filter: options?.filter });
        return {
          consoleNodeId: rt.binding.consoleNodeId,
          timestamp: snap.timestamp,
          windowMs: snap.windowMs,
          sampleCount: snap.sampleCount,
          readings: snap.readings,
        };
      }),
    );

    return results;
  }

  async start(): Promise<{ host: string; port: number }> {
    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              error: 'Internal Server Error',
              message: err instanceof Error ? err.message : 'Unexpected bridge error.',
            }),
          );
        }
      });
    });
    this.wsServer.attach(server);

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.actualPort = addr.port;
        }
        this.httpServer = server;
        resolve();
      });
    });

    this.reconcileBindings();
    await this.runDiscovery();

    if (this.discoveryIntervalMs > 0) {
      this.discoveryTimer = setInterval(() => {
        void this.runDiscovery();
      }, this.discoveryIntervalMs);
      this.discoveryTimer.unref?.();
    }

    return { host: this.host, port: this.actualPort };
  }

  async stop(): Promise<void> {
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    if (this.meterBroadcastTimer) {
      clearInterval(this.meterBroadcastTimer);
      this.meterBroadcastTimer = null;
    }
    this.meterSubscribers.clear();
    this.clientSessions.clear();

    for (const rt of this.runtimes.values()) {
      rt.client?.stop();
    }
    this.runtimes.clear();
    this.wsServer.closeAll();

    await new Promise<void>((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
      this.httpServer = null;
    });
  }

  async runDiscovery(): Promise<WingDiscoveryInfo[]> {
    const unicastTargets: Array<{ host: string; port?: number; simulated?: boolean }> = [];

    for (const t of this.store.getStaticTargets()) {
      unicastTargets.push({ host: t.host, port: t.port ?? WING_DEFAULT_PORT });
    }
    for (const b of this.store.getBindings()) {
      if (b.staticIp) {
        unicastTargets.push({ host: b.staticIp, port: b.port ?? WING_DEFAULT_PORT });
      }
    }
    for (const sim of this.simulatorsByNodeId.values()) {
      if (sim.udpPort > 0) {
        unicastTargets.push({ host: sim.address, port: sim.udpPort, simulated: true });
      }
    }

    const found = await discoverWingConsoles({
      unicastTargets,
      skipBroadcast: this.skipBroadcastDiscovery,
      timeoutMs: this.mode === 'simulator' ? 350 : 1200,
    });

    for (const info of found) {
      const matchedSim = Array.from(this.simulatorsByNodeId.values()).find(
        (s) => s.serial === info.serial,
      );
      if (matchedSim) {
        info.port = matchedSim.tcpPort;
        info.simulated = true;
      }
      this.discoveredBySerial.set(info.serial, info);
    }

    this.reconcileBindings();
    this.broadcastHealth();
    return Array.from(this.discoveredBySerial.values());
  }

  /**
   * Compiles staged Patch Studio entries against live console mirrors, verifying readiness,
   * $syscfg.tcplock status, high-risk safety gates, and external desk drift conflicts.
   */
  previewPush(
    entries: StagedPatchEntry[],
    headampOwnerConsoleId?: string,
    expectedValues?: Record<string, Record<string, WingPrimitiveValue>>,
  ): LivePushPreview {
    const batches = compileStagedEntriesToWingBatches(entries);
    const consoles: LivePushConsolePlan[] = [];
    const conflicts: LiveDriftConflict[] = [];
    const blockers: string[] = [];

    let touchesPhantom48v = false;
    let touchesOutputRouting = false;
    let touchesNonHeadampOwner = false;
    let totalWrites = 0;

    if (this.readOnlyEnforced) {
      blockers.push('Bridge was started with --read-only; console writes are disabled.');
    } else if (this.writeService.getControlMode() !== 'rehearsal') {
      const m = this.writeService.getControlMode();
      blockers.push(
        m === 'service-lock'
          ? 'Bridge is in Service Lock mode; unlock Service Lock and switch to Rehearsal mode before pushing.'
          : 'Bridge is in Read-Only mode; switch to Rehearsal mode (PIN-armed) in the TopBar before pushing.',
      );
    }

    if (batches.length === 0) {
      blockers.push('No staged Patch Studio changes to push.');
    }

    for (const batch of batches) {
      const rt = this.runtimes.get(batch.consoleNodeId);
      const consoleName = rt?.status.name ?? batch.consoleNodeId;
      let ready = true;
      let blocker: string | undefined;

      if (!rt || !rt.client) {
        ready = false;
        blocker = `Console "${consoleName}" is not bound to a discovered WING on the bridge.`;
      } else if (rt.status.state !== 'live' || !rt.client.isSynced) {
        ready = false;
        blocker = `Console "${consoleName}" is currently ${rt.status.state} (must be live & synced before pushing).`;
      } else if (rt.client.isTcpLocked) {
        ready = false;
        blocker = `Console "${consoleName}" has $syscfg.tcplock ON (desk is blocking remote writes).`;
      }

      if (blocker) {
        blockers.push(blocker);
      }

      if (batch.touchesPhantom48v) touchesPhantom48v = true;
      if (batch.touchesOutputRouting) touchesOutputRouting = true;
      if (
        batch.touchesHeadampParams &&
        headampOwnerConsoleId &&
        batch.consoleNodeId !== headampOwnerConsoleId
      ) {
        touchesNonHeadampOwner = true;
      }

      const expectedMap = expectedValues?.[batch.consoleNodeId];
      const enrichedWrites = batch.writes.map((w) => {
        const liveValue = rt?.client ? rt.client.getParameterValue(w.path) : undefined;
        let drifted = false;
        if (
          expectedMap &&
          Object.prototype.hasOwnProperty.call(expectedMap, w.path) &&
          liveValue !== undefined &&
          valuesDiffer(expectedMap[w.path], liveValue)
        ) {
          drifted = true;
          conflicts.push({
            consoleNodeId: batch.consoleNodeId,
            consoleName,
            path: w.path,
            expectedValue: expectedMap[w.path],
            liveValue,
            stagedValue: w.value,
            summary: w.summary,
          });
        }
        return {
          ...w,
          liveValue,
          drifted: drifted || undefined,
        };
      });

      totalWrites += enrichedWrites.length;
      consoles.push({
        consoleNodeId: batch.consoleNodeId,
        consoleName,
        ready,
        blocker,
        tcpLocked: rt?.client?.isTcpLocked,
        writes: enrichedWrites,
      });
    }

    return {
      previewId: `prev-${Date.now().toString(36)}-${this.previewSeq++}`,
      createdAt: new Date().toISOString(),
      canPush: blockers.length === 0 && totalWrites > 0,
      blockers,
      consoles,
      conflicts,
      risks: {
        touchesPhantom48v,
        touchesOutputRouting,
        touchesNonHeadampOwner,
        hasDriftConflicts: conflicts.length > 0,
      },
      totalWrites,
    };
  }

  private async executePush(
    clientId: string,
    entries: StagedPatchEntry[],
    confirmations: LivePushConfirmations,
    headampOwnerConsoleId?: string,
    expectedValues?: Record<string, Record<string, WingPrimitiveValue>>,
  ): Promise<{
    ok: boolean;
    error?: string;
    pushedConsoleIds?: string[];
    totalWrites?: number;
    rollback?: LiveRollbackRecord;
  }> {
    if (this.readOnlyEnforced) {
      return { ok: false, error: 'Bridge is running in strict read-only mode; console writes are disabled.' };
    }
    if (this.writeService.getControlMode() !== 'rehearsal') {
      const m = this.writeService.getControlMode();
      return {
        ok: false,
        error:
          m === 'service-lock'
            ? 'Bridge is in Service Lock mode; unlock and switch to Rehearsal mode before pushing.'
            : 'Bridge is in Read-Only mode; switch to Rehearsal mode before pushing.',
      };
    }
    if (!this.pinAuth.isArmed(clientId)) {
      return { ok: false, error: 'Session is not armed. Unlock with PIN before pushing live.' };
    }

    const preview = this.previewPush(entries, headampOwnerConsoleId, expectedValues);
    if (!preview.canPush) {
      return { ok: false, error: preview.blockers[0] ?? 'Push blocked by pre-flight checks.' };
    }

    if (preview.risks.touchesPhantom48v && !confirmations.phantom48v) {
      return { ok: false, error: 'Explicit +48V phantom power confirmation is required before pushing.' };
    }
    if (preview.risks.touchesOutputRouting && !confirmations.outputRouting) {
      return { ok: false, error: 'Explicit output routing confirmation is required before pushing.' };
    }
    if (preview.risks.touchesNonHeadampOwner && !confirmations.headampOwnership) {
      return {
        ok: false,
        error: 'Explicit headamp ownership confirmation is required (preamp edit targets a non-owner console).',
      };
    }
    if (preview.risks.hasDriftConflicts && !confirmations.acknowledgeDrift) {
      return {
        ok: false,
        error: `External desk drift detected on ${preview.conflicts.length} parameter(s). Review and acknowledge drift before pushing.`,
      };
    }

    // 1. Capture exact pre-push live values for automatic 1-click rollback & audit before writing
    const restoreByConsole = new Map<
      string,
      Array<{ path: string; value: string | number | boolean }>
    >();
    const auditChanges: BridgeAuditChange[] = [];
    let totalRestorableWrites = 0;

    for (const plan of preview.consoles) {
      const rt = this.runtimes.get(plan.consoleNodeId);
      if (!rt?.client) {
        return { ok: false, error: `Console "${plan.consoleNodeId}" disconnected prior to push.` };
      }
      const restoreList: Array<{ path: string; value: string | number | boolean }> = [];
      for (const w of plan.writes) {
        const cur = rt.client.getParameterValue(w.path);
        auditChanges.push({
          consoleNodeId: plan.consoleNodeId,
          path: w.path,
          before: cur,
          after: w.value,
          summary: w.summary,
        });
        if (typeof cur === 'string' || typeof cur === 'number' || typeof cur === 'boolean') {
          restoreList.push({ path: w.path, value: cur });
        }
      }
      if (restoreList.length > 0) {
        restoreByConsole.set(plan.consoleNodeId, restoreList);
        totalRestorableWrites += restoreList.length;
      }
    }

    // 2. Transmit verified writes to each target console over Native TCP 2222
    const pushedConsoleIds: string[] = [];
    let totalWrites = 0;

    for (const plan of preview.consoles) {
      const rt = this.runtimes.get(plan.consoleNodeId);
      if (!rt?.client) continue;
      const res = await rt.client.writeParametersAndConfirm(
        plan.writes.map((w) => ({ path: w.path, value: w.value })),
      );
      if (!res.ok) {
        return {
          ok: false,
          error: `Write failed on ${plan.consoleName}: ${res.error}`,
        };
      }
      pushedConsoleIds.push(plan.consoleNodeId);
      totalWrites += res.written;
    }

    // 3. Record rollback snapshot & append persistent audit entry
    const summaryParts = entries.slice(0, 3).map((e) => e.summary);
    const summary =
      entries.length > 3
        ? `${summaryParts.join('; ')} (+${entries.length - 3} more)`
        : summaryParts.join('; ') || `${totalWrites} parameter write(s)`;

    const rollbackId = `rb-${Date.now().toString(36)}-${this.rollbackSeq++}`;
    const rollbackRecord: LiveRollbackRecord = {
      id: rollbackId,
      pushedAt: new Date().toISOString(),
      summary,
      consoleNodeIds: pushedConsoleIds,
      totalRestorableWrites,
    };

    this.rollbacks = [
      { record: rollbackRecord, restoreByConsole },
      ...this.rollbacks,
    ].slice(0, MAX_ROLLBACK_RECORDS);

    const auditEntry = this.auditLog.append({
      actor: 'booth-ui',
      tier: 2,
      mode: this.writeService.getControlMode(),
      action: 'booth.patch_push',
      reason: summary,
      consoleNodeId: pushedConsoleIds.length === 1 ? pushedConsoleIds[0] : 'multi',
      changes: auditChanges,
      rollbackId,
    });
    this.broadcastToOperators({ type: 'audit_entry', entry: auditEntry });
    this.broadcastToOperators({ type: 'audit_history', entries: this.auditLog.getRecent(60) });

    this.pinAuth.touch(clientId);
    this.broadcastHealth();

    return {
      ok: true,
      pushedConsoleIds,
      totalWrites,
      rollback: rollbackRecord,
    };
  }

  private async executeRollback(
    clientId: string,
    rollbackId: string,
    reason?: string,
  ): Promise<{
    ok: boolean;
    error?: string;
    restoredWrites?: number;
    newRollbackId?: string;
    auditEntry?: import('../src/schema/live').BridgeAuditEntry;
  }> {
    const res = await this.writeService.undoAction({
      rollbackId,
      reason,
      actorSource: 'booth-ui',
      isPinArmed: this.pinAuth.isArmed(clientId),
    });

    if (!res.ok) {
      return { ok: false, error: res.error };
    }

    const stored = this.rollbacks.find((r) => r.record.id === rollbackId);
    if (stored) {
      stored.record.rolledBackAt = new Date().toISOString();
    }

    this.pinAuth.touch(clientId);
    this.broadcastHealth();

    return {
      ok: true,
      restoredWrites: res.restoredWrites,
      newRollbackId: res.rollbackId,
      auditEntry: res.auditEntry,
    };
  }

  private reconcileBindings(): void {
    const bindings = this.store.getBindings();
    const activeIds = new Set(bindings.map((b) => b.consoleNodeId));

    for (const [nodeId, rt] of Array.from(this.runtimes.entries())) {
      if (!activeIds.has(nodeId)) {
        rt.client?.stop();
        this.runtimes.delete(nodeId);
      }
    }

    for (const binding of bindings) {
      const discovered = this.discoveredBySerial.get(binding.serial);
      const sim = this.simulatorsByNodeId.get(binding.consoleNodeId);
      const targetIp = discovered?.ip ?? binding.staticIp ?? sim?.address;
      const targetPort =
        discovered?.port ?? binding.port ?? (sim ? sim.tcpPort : WING_DEFAULT_PORT);

      let rt = this.runtimes.get(binding.consoleNodeId);
      if (!rt) {
        rt = {
          binding,
          client: null,
          status: {
            consoleNodeId: binding.consoleNodeId,
            binding,
            state: 'disconnected',
            mode: sim || discovered?.simulated ? 'simulator' : 'real',
            ip: targetIp,
            port: targetPort,
            name: discovered?.name ?? binding.expectedName,
            model: discovered?.model ?? binding.model,
            serial: binding.serial,
            firmware: discovered?.firmware,
          },
        };
        this.runtimes.set(binding.consoleNodeId, rt);
      } else {
        rt.binding = binding;
        rt.status.binding = binding;
        if (discovered) {
          rt.status.name = discovered.name;
          rt.status.model = discovered.model;
          rt.status.firmware = discovered.firmware;
        }
      }

      if (!targetIp || !targetPort) {
        continue;
      }

      const endpointChanged = rt.connectedIp !== targetIp || rt.connectedPort !== targetPort;
      if (rt.client && !endpointChanged) {
        continue;
      }

      rt.client?.stop();
      rt.connectedIp = targetIp;
      rt.connectedPort = targetPort;
      rt.status.ip = targetIp;
      rt.status.port = targetPort;

      const client = new WingTcpClient({
        host: targetIp,
        port: targetPort,
        consoleName: rt.status.name ?? binding.expectedName,
        consoleModel: rt.status.model ?? binding.model ?? 'wing',
        firmware: rt.status.firmware ?? '3.x',
        allowWrites: !this.readOnlyEnforced,
      });
      rt.client = client;

      const runtimeRef = rt;
      client.on('state', (state: LiveConsoleConnectionState) => {
        runtimeRef.status.state = state;
        if (state === 'live') {
          runtimeRef.status.error = undefined;
        }
        this.broadcastHealth();
        if (state === 'live' && this.resolveMonitorConsoleRuntime() === runtimeRef) {
          this.broadcastMusicianMonitorSync(true);
        }
      });

      client.on('tcplock', (locked: boolean) => {
        runtimeRef.status.tcpLocked = locked;
        this.broadcastHealth();
        if (this.resolveMonitorConsoleRuntime() === runtimeRef) {
          this.broadcastMusicianMonitorSync(false);
        }
      });

      client.on('error', (err: Error) => {
        runtimeRef.status.state = 'error';
        runtimeRef.status.error = err.message;
        this.broadcastHealth();
      });

      client.on('change', (evt: WingParamChange) => {
        const changeEvent: LiveChangeEvent = {
          id: `chg-${Date.now().toString(36)}-${this.changeSeq++}`,
          timestamp: evt.timestamp,
          consoleNodeId: runtimeRef.binding.consoleNodeId,
          consoleName: runtimeRef.status.name ?? runtimeRef.binding.expectedName,
          path: evt.path,
          previousValue: evt.previousValue,
          value: evt.value,
        };
        runtimeRef.status.lastChangeAt = evt.timestamp;
        this.recentChanges = [changeEvent, ...this.recentChanges].slice(0, MAX_RECENT_CHANGES);
        this.broadcastToOperators({ type: 'live_change', event: changeEvent });
      });

      client.on('snapshot', (rawSnapJson: string) => {
        try {
          const result = this.store.applyLiveConsoleSnapshot(
            runtimeRef.binding.consoleNodeId,
            rawSnapJson,
            `${runtimeRef.status.name ?? runtimeRef.binding.consoleNodeId}-live.snap`,
          );
          runtimeRef.status.tcpLocked = client.isTcpLocked;
          runtimeRef.status.lastSyncedAt = new Date().toISOString();
          runtimeRef.status.stats = result.stats;
          this.broadcastToOperators({
            type: 'rig_state',
            rig: result.rig,
            source: 'live-console',
            consoleNodeId: runtimeRef.binding.consoleNodeId,
            updatedAt: runtimeRef.status.lastSyncedAt,
          });
          this.broadcastHealth();
        } catch (err) {
          runtimeRef.status.error =
            err instanceof Error ? err.message : 'Failed to parse live console state';
          this.broadcastHealth();
        }
      });

      client.start();
    }

    this.syncConsoleMeterStreaming();
  }

  private syncConsoleMeterStreaming(intervalMs = this.meterPollIntervalMs): void {
    let hasOperator = false;
    let hasMusician = false;

    for (const [id, client] of Array.from(this.meterSubscribers.entries())) {
      if (!client.isOpen()) {
        this.meterSubscribers.delete(id);
        continue;
      }
      const session = this.clientSessions.get(id);
      if (session?.profile === 'mix') {
        hasMusician = true;
      } else {
        hasOperator = true;
      }
    }

    const monitorRuntime = this.resolveMonitorConsoleRuntime();
    for (const rt of this.runtimes.values()) {
      if (!rt.client) continue;
      const shouldStream = hasOperator || (hasMusician && rt === monitorRuntime);
      if (shouldStream) {
        if (!rt.client.isMeterStreaming) {
          rt.client.setMeterStreaming(true, intervalMs);
        }
      } else if (rt.client.isMeterStreaming) {
        rt.client.setMeterStreaming(false);
      }
    }

    if (hasOperator || hasMusician) {
      if (!this.meterBroadcastTimer) {
        this.startMeterBroadcastLoop();
      }
    } else if (this.meterBroadcastTimer) {
      clearInterval(this.meterBroadcastTimer);
      this.meterBroadcastTimer = null;
    }
  }

  private addMeterSubscriber(client: WsClient, requestedIntervalMs?: number): void {
    const wasSubscribed = this.meterSubscribers.has(client.id);
    this.meterSubscribers.set(client.id, client);

    if (typeof requestedIntervalMs === 'number' && Number.isFinite(requestedIntervalMs)) {
      this.meterPollIntervalMs = Math.max(65, Math.min(500, Math.round(requestedIntervalMs)));
    }

    this.syncConsoleMeterStreaming(this.meterPollIntervalMs);
    if (!wasSubscribed) {
      this.broadcastHealth();
    }
  }

  private removeMeterSubscriber(clientId: string): void {
    if (!this.meterSubscribers.delete(clientId)) return;
    this.syncConsoleMeterStreaming();
    this.broadcastHealth();
  }

  private startMeterBroadcastLoop(): void {
    if (this.meterBroadcastTimer) {
      clearInterval(this.meterBroadcastTimer);
      this.meterBroadcastTimer = null;
    }
    this.meterBroadcastTimer = setInterval(() => {
      if (this.meterSubscribers.size === 0) return;

      const operatorClients: WsClient[] = [];
      const musicianClients: WsClient[] = [];
      let removedClosed = false;

      for (const [id, client] of Array.from(this.meterSubscribers.entries())) {
        if (!client.isOpen()) {
          this.meterSubscribers.delete(id);
          removedClosed = true;
          continue;
        }
        const session = this.clientSessions.get(id);
        if (session?.profile === 'mix') {
          musicianClients.push(client);
        } else {
          operatorClients.push(client);
        }
      }

      if (removedClosed) {
        this.syncConsoleMeterStreaming();
        this.broadcastHealth();
      }

      if (operatorClients.length === 0 && musicianClients.length === 0) return;

      const monitorRuntime = this.resolveMonitorConsoleRuntime();
      let monitorOperatorMeters: LiveConsoleMeters | undefined;

      if (operatorClients.length > 0) {
        const consoles: LiveConsoleMeters[] = [];
        for (const rt of this.runtimes.values()) {
          if (!rt.client || !rt.client.isConnected) continue;
          const snap = rt.client.getMeterSnapshot({ windowMs: 250 });
          if (snap.readings.length === 0) continue;
          const entry: LiveConsoleMeters = {
            consoleNodeId: rt.binding.consoleNodeId,
            timestamp: snap.timestamp,
            windowMs: snap.windowMs,
            sampleCount: snap.sampleCount,
            readings: snap.readings,
          };
          consoles.push(entry);
          if (rt === monitorRuntime) {
            monitorOperatorMeters = entry;
          }
        }

        if (consoles.length > 0) {
          const operatorPayload = JSON.stringify({
            type: 'meters',
            consoles,
          } satisfies BridgeServerMessage);

          for (const client of operatorClients) {
            client.sendText(operatorPayload);
          }
        }
      }

      if (musicianClients.length > 0 && monitorRuntime?.client && monitorRuntime.client.isConnected) {
        let timestamp: string;
        let readings: MixMeterReading[];

        if (monitorOperatorMeters) {
          timestamp = monitorOperatorMeters.timestamp;
          readings = [];
          for (const r of monitorOperatorMeters.readings) {
            if (r.kind === 'ch' || r.kind === 'aux') {
              readings.push({
                kind: r.kind,
                index: r.index,
                preFaderDb: r.preFaderDb,
                postFaderDb: r.postFaderDb,
              });
            }
          }
        } else {
          const trimmed = monitorRuntime.client.getMixInputMeters({ windowMs: 250 });
          timestamp = trimmed.timestamp;
          readings = trimmed.readings;
        }

        if (readings.length > 0) {
          const musicianPayload = JSON.stringify({
            type: 'mix_meters',
            consoleNodeId: monitorRuntime.binding.consoleNodeId,
            timestamp,
            readings,
          } satisfies BridgeServerMessage);

          for (const client of musicianClients) {
            client.sendText(musicianPayload);
          }
        }
      }
    }, this.meterBroadcastIntervalMs);
    this.meterBroadcastTimer.unref?.();
  }

  private handleWsConnect(client: WsClient): void {
    const { profile, selectedBusIndex } = parseWsClientHandshake(client.searchParams);
    this.clientSessions.set(client.id, {
      client,
      profile,
      selectedBusIndex,
    });

    if (profile === 'mix') {
      const catRes = this.musicianService.getCatalog();
      if (catRes.ok) {
        this.sendToClient(client, {
          type: 'mix_catalog',
          catalog: catRes.catalog,
        });
        if (selectedBusIndex !== null) {
          const busRes = this.musicianService.getBusState(selectedBusIndex);
          if (busRes.ok) {
            this.sendToClient(client, {
              type: 'mix_bus_state',
              busIndex: selectedBusIndex,
              snapshot: busRes.snapshot,
              history: busRes.history,
            });
          }
        }
      } else {
        this.sendToClient(client, {
          type: 'error',
          code: catRes.code,
          message: catRes.error,
        });
      }
      this.broadcastHealth();
      return;
    }

    const auditEntries = this.auditLog.getRecent(60);
    const hello: BridgeServerMessage = {
      type: 'hello',
      health: this.getHealth(),
      rig: this.store.getRig(),
      session: this.pinAuth.getSessionStatus(client.id),
      auditEntries,
    };
    this.sendToClient(client, hello);
    this.broadcastHealth();
  }

  private async handleWsMessage(client: WsClient, rawText: string): Promise<void> {
    let msg: BridgeClientMessage;
    try {
      msg = JSON.parse(rawText) as BridgeClientMessage;
    } catch {
      this.sendToClient(client, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'WebSocket payload must be valid JSON.',
      });
      return;
    }

    const session = this.clientSessions.get(client.id);
    if (session?.profile === 'mix' && !MUSICIAN_ALLOWED_CLIENT_MESSAGE_TYPES.has(msg.type)) {
      this.sendToClient(client, {
        type: 'error',
        code: 'MUSICIAN_OP_FORBIDDEN',
        message: 'This command is not permitted on a musician /mix connection.',
      });
      return;
    }

    switch (msg.type) {
      case 'ping':
        this.sendToClient(client, { type: 'pong', ts: msg.ts });
        break;

      case 'discover':
        void this.runDiscovery();
        break;

      case 'sync_now': {
        for (const rt of this.runtimes.values()) {
          if (!msg.consoleNodeId || rt.binding.consoleNodeId === msg.consoleNodeId) {
            rt.client?.requestFullSync();
          }
        }
        break;
      }

      case 'subscribe_meters': {
        this.addMeterSubscriber(client, msg.intervalMs);
        break;
      }

      case 'unsubscribe_meters': {
        this.removeMeterSubscriber(client.id);
        break;
      }

      case 'mix_get_catalog': {
        const res = this.musicianService.getCatalog();
        if (!res.ok) {
          this.sendToClient(client, {
            type: 'error',
            code: res.code,
            message: res.error,
          });
          return;
        }
        this.sendToClient(client, {
          type: 'mix_catalog',
          requestId: msg.requestId,
          catalog: res.catalog,
        });
        break;
      }

      case 'mix_get_bus': {
        if (session?.profile === 'mix' && isValidBusIndex(msg.busIndex)) {
          session.selectedBusIndex = msg.busIndex;
        }
        const res = this.musicianService.getBusState(msg.busIndex);
        if (!res.ok) {
          this.sendToClient(client, {
            type: 'error',
            code: res.code,
            message: res.error,
          });
          return;
        }
        this.sendToClient(client, {
          type: 'mix_bus_state',
          requestId: msg.requestId,
          busIndex: msg.busIndex,
          snapshot: res.snapshot,
          history: res.history,
        });
        break;
      }

      case 'mix_set_send': {
        const res = await this.musicianService.setSend(msg.busIndex, {
          kind: msg.kind,
          index: msg.index,
          levelDb: msg.levelDb,
          on: msg.on,
          pan: msg.pan,
          mode: msg.mode,
          path: msg.path,
          commit: msg.commit,
          dragStartLevelDb: msg.dragStartLevelDb,
          origin: msg.origin,
          requestText: msg.requestText,
        });
        if (msg.requestId) {
          this.sendToClient(client, {
            type: 'mix_action_result',
            requestId: msg.requestId,
            result: {
              ok: res.ok,
              busIndex: res.busIndex,
              code: res.code,
              error: res.error,
              historyEntry: res.historyEntry,
              snapshot: res.snapshot,
              history: res.history,
            },
          });
        } else if (!res.ok) {
          this.sendToClient(client, {
            type: 'error',
            code: res.code ?? 'MIX_WRITE_DENIED',
            message: res.error ?? 'Musician send write rejected.',
          });
        }
        break;
      }

      case 'mix_set_master': {
        const res = await this.musicianService.setMaster(msg.busIndex, {
          levelDb: msg.levelDb,
          path: msg.path,
        });
        if (msg.requestId) {
          this.sendToClient(client, {
            type: 'mix_action_result',
            requestId: msg.requestId,
            result: {
              ok: res.ok,
              busIndex: res.busIndex,
              code: res.code,
              error: res.error,
              snapshot: res.snapshot,
              history: res.history,
            },
          });
        } else if (!res.ok) {
          this.sendToClient(client, {
            type: 'error',
            code: res.code ?? 'MIX_WRITE_DENIED',
            message: res.error ?? 'Musician bus master write rejected.',
          });
        }
        break;
      }

      case 'mix_chat': {
        const res = await this.musicianService.handleChat(msg.busIndex, {
          text: msg.text,
          meSourceIds: msg.meSourceIds,
          stepSizeDb: msg.stepSizeDb,
          origin: msg.origin,
        });
        this.sendToClient(client, {
          type: 'mix_action_result',
          requestId: msg.requestId,
          result: {
            ok: res.ok,
            busIndex: res.busIndex,
            code: res.code,
            error: res.error,
            resolveResult: res.resolveResult,
            historyEntry: res.historyEntry,
            snapshot: res.snapshot,
            history: res.history,
          },
        });
        break;
      }

      case 'mix_undo': {
        const res = await this.musicianService.undoBusAction(msg.busIndex, msg.rollbackId);
        this.sendToClient(client, {
          type: 'mix_action_result',
          requestId: msg.requestId,
          result: {
            ok: res.ok,
            busIndex: res.busIndex,
            code: res.code,
            error: res.error,
            historyEntry: res.historyEntry,
            snapshot: res.snapshot,
            history: res.history,
          },
        });
        break;
      }

      case 'mix_reset': {
        const res = await this.musicianService.resetBusToSessionStart(msg.busIndex);
        this.sendToClient(client, {
          type: 'mix_action_result',
          requestId: msg.requestId,
          result: {
            ok: res.ok,
            busIndex: res.busIndex,
            code: res.code,
            error: res.error,
            historyEntry: res.historyEntry,
            snapshot: res.snapshot,
            history: res.history,
          },
        });
        break;
      }

      case 'bind_console': {
        this.store.upsertBinding(msg.binding);
        this.reconcileBindings();
        this.broadcastHealth();
        break;
      }

      case 'unbind_console': {
        this.store.removeBinding(msg.consoleNodeId);
        this.reconcileBindings();
        this.broadcastHealth();
        break;
      }

      case 'update_layer2_rig': {
        const res = this.store.updateRigFromClient(msg.rig);
        if (!res.ok) {
          this.sendToClient(client, {
            type: 'error',
            code: 'INVALID_RIG',
            message: res.error,
          });
          return;
        }
        this.broadcastToOperators({
          type: 'rig_state',
          rig: res.rig,
          source: 'layer2-edit',
          updatedAt: res.rig.updatedAt,
        });
        break;
      }

      case 'setup_pin': {
        const res = this.pinAuth.setupPin(client.id, msg.newPin, msg.currentPin);
        this.sendToClient(client, {
          type: 'arm_status',
          session: res.session,
          message: res.ok ? 'Bridge live-control PIN updated and session armed.' : res.error,
        });
        if (res.ok) {
          this.broadcastHealth();
        }
        break;
      }

      case 'arm_session': {
        const res = this.pinAuth.arm(client.id, msg.pin);
        this.sendToClient(client, {
          type: 'arm_status',
          session: res.session,
          message: res.ok ? 'Live console control armed for this browser session.' : res.error,
        });
        break;
      }

      case 'disarm_session': {
        const armSession = this.pinAuth.disarm(client.id);
        this.sendToClient(client, {
          type: 'arm_status',
          session: armSession,
          message: 'Session returned to Read-Only mode.',
        });
        break;
      }

      case 'set_control_mode': {
        // Optional inline PIN arming when escalating from an unarmed booth UI session
        if (msg.pin && !this.pinAuth.isArmed(client.id)) {
          const armRes = this.pinAuth.arm(client.id, msg.pin);
          this.sendToClient(client, {
            type: 'arm_status',
            session: armRes.session,
            message: armRes.ok ? 'Session PIN-armed.' : armRes.error,
          });
          if (!armRes.ok) {
            if (msg.requestId) {
              this.sendToClient(client, {
                type: 'mode_result',
                requestId: msg.requestId,
                ok: false,
                error: armRes.error,
                controlMode: this.writeService.getControlModeInfo(),
              });
            }
            return;
          }
        }

        const modeRes = this.writeService.setControlModeByBoothUi(
          msg.mode,
          this.pinAuth.isArmed(client.id),
          msg.reason,
        );
        if (modeRes.ok && this.pinAuth.isArmed(client.id)) {
          this.pinAuth.touch(client.id);
        }
        if (msg.requestId) {
          this.sendToClient(client, {
            type: 'mode_result',
            requestId: msg.requestId,
            ok: modeRes.ok,
            error: modeRes.error,
            controlMode: modeRes.controlMode,
          });
        } else if (!modeRes.ok) {
          this.sendToClient(client, {
            type: 'error',
            code: 'MODE_CHANGE_DENIED',
            message: modeRes.error ?? 'Control mode change denied.',
          });
        }
        break;
      }

      case 'get_audit_history': {
        this.sendToClient(client, {
          type: 'audit_history',
          entries: this.auditLog.getRecent(msg.limit ?? 60),
        });
        break;
      }

      case 'undo_audit': {
        const res = await this.executeRollback(client.id, msg.rollbackId, msg.reason);
        this.sendToClient(client, {
          type: 'undo_result',
          requestId: msg.requestId,
          ok: res.ok,
          error: res.error,
          rollbackId: res.newRollbackId,
          revertedRollbackId: msg.rollbackId,
          restoredWrites: res.restoredWrites,
          auditEntry: res.auditEntry,
        });
        this.sendToClient(client, {
          type: 'arm_status',
          session: this.pinAuth.getSessionStatus(client.id),
        });
        break;
      }

      case 'preview_push': {
        const preview = this.previewPush(
          msg.entries,
          msg.headampOwnerConsoleId,
          msg.expectedValues,
        );
        this.sendToClient(client, {
          type: 'push_preview',
          requestId: msg.requestId,
          preview,
        });
        break;
      }

      case 'execute_push': {
        const res = await this.executePush(
          client.id,
          msg.entries,
          msg.confirmations ?? {},
          msg.headampOwnerConsoleId,
          msg.expectedValues,
        );
        this.sendToClient(client, {
          type: 'push_result',
          requestId: msg.requestId,
          ok: res.ok,
          error: res.error,
          pushedConsoleIds: res.pushedConsoleIds,
          totalWrites: res.totalWrites,
          rollback: res.rollback,
        });
        this.sendToClient(client, {
          type: 'arm_status',
          session: this.pinAuth.getSessionStatus(client.id),
        });
        break;
      }

      case 'rollback_push': {
        const res = await this.executeRollback(client.id, msg.rollbackId);
        this.sendToClient(client, {
          type: 'rollback_result',
          requestId: msg.requestId,
          ok: res.ok,
          error: res.error,
          rollbackId: msg.rollbackId,
          restoredWrites: res.restoredWrites,
        });
        this.sendToClient(client, {
          type: 'arm_status',
          session: this.pinAuth.getSessionStatus(client.id),
        });
        break;
      }

      case 'sim_mutate': {
        if (this.mode !== 'simulator') {
          this.sendToClient(client, {
            type: 'error',
            code: 'READ_ONLY_ENFORCED',
            message: 'sim_mutate is only available in --sim simulator mode.',
          });
          return;
        }
        const sim = this.simulatorsByNodeId.get(msg.consoleNodeId);
        if (!sim) {
          this.sendToClient(client, {
            type: 'error',
            code: 'SIM_NOT_FOUND',
            message: `No simulator running for consoleNodeId "${msg.consoleNodeId}".`,
          });
          return;
        }
        sim.mutatePath(msg.path, msg.value);
        break;
      }

      default:
        this.sendToClient(client, {
          type: 'error',
          code: 'UNSUPPORTED_OP',
          message: 'Unsupported bridge client command.',
        });
        break;
    }
  }

  private sendToClient(client: WsClient, message: BridgeServerMessage): void {
    if (!client.isOpen()) return;
    const session = this.clientSessions.get(client.id);
    if (session?.profile === 'mix') {
      if (!MUSICIAN_ALLOWED_SERVER_MESSAGE_TYPES.has(message.type)) {
        return;
      }
      if (message.type === 'mix_bus_updated' && session.selectedBusIndex !== message.busIndex) {
        return;
      }
    }
    client.sendJson(message);
  }

  private getOpenOperatorClients(): WsClient[] {
    const out: WsClient[] = [];
    for (const session of this.clientSessions.values()) {
      if (session.profile === 'operator' && session.client.isOpen()) {
        out.push(session.client);
      }
    }
    return out;
  }

  private broadcastToOperators(message: BridgeServerMessage): void {
    const recipients = this.getOpenOperatorClients();
    if (recipients.length === 0) return;
    const text = JSON.stringify(message);
    for (const client of recipients) {
      client.sendText(text);
    }
  }

  private broadcastBusUpdate(
    busIndex: number,
    snapshot: MixBusSnapshot,
    historyEntry?: MixHistoryEntry,
  ): void {
    const recipients: WsClient[] = [];
    for (const session of this.clientSessions.values()) {
      if (!session.client.isOpen()) continue;
      if (session.profile === 'operator' || session.selectedBusIndex === busIndex) {
        recipients.push(session.client);
      }
    }
    if (recipients.length === 0) return;
    const text = JSON.stringify({
      type: 'mix_bus_updated',
      busIndex,
      snapshot,
      ...(historyEntry ? { historyEntry } : {}),
    } satisfies BridgeServerMessage);
    for (const client of recipients) {
      client.sendText(text);
    }
  }

  private broadcastMusicianMonitorSync(includeBusSnapshots: boolean): void {
    const musicians: WsClientSession[] = [];
    for (const session of this.clientSessions.values()) {
      if (session.profile === 'mix' && session.client.isOpen()) {
        musicians.push(session);
      }
    }
    if (musicians.length === 0) return;

    const catRes = this.musicianService.getCatalog();
    if (!catRes.ok) return;

    const catalogText = JSON.stringify({
      type: 'mix_catalog',
      catalog: catRes.catalog,
    } satisfies BridgeServerMessage);
    for (const m of musicians) {
      m.client.sendText(catalogText);
    }

    if (!includeBusSnapshots) return;

    const byBus = new Map<number, WsClient[]>();
    for (const m of musicians) {
      if (m.selectedBusIndex === null) continue;
      let group = byBus.get(m.selectedBusIndex);
      if (!group) {
        group = [];
        byBus.set(m.selectedBusIndex, group);
      }
      group.push(m.client);
    }

    for (const [busIndex, clients] of byBus.entries()) {
      const busRes = this.musicianService.getBusState(busIndex);
      if (!busRes.ok) continue;
      const busText = JSON.stringify({
        type: 'mix_bus_state',
        busIndex,
        snapshot: busRes.snapshot,
        history: busRes.history,
      } satisfies BridgeServerMessage);
      for (const client of clients) {
        client.sendText(busText);
      }
    }
  }

  private broadcastHealth(): void {
    const recipients = this.getOpenOperatorClients();
    if (recipients.length === 0) return;
    const text = JSON.stringify({
      type: 'health',
      health: this.getHealth(),
    } satisfies BridgeServerMessage);
    for (const client of recipients) {
      client.sendText(text);
    }
  }

  private sendJsonResponse(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload, null, 2));
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = (req.method ?? 'GET').toUpperCase();

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Accept, Mcp-Session-Id',
    );
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Public non-sensitive liveness check (no secrets, no full rig dump)
    if (reqUrl.pathname === '/api/health' && method === 'GET') {
      this.sendJsonResponse(res, 200, this.getHealth());
      return;
    }

    // Phase 3 Musician /mix REST endpoints (free bus selection, no PIN, Monitor Console per-bus sandbox only)
    if (reqUrl.pathname.startsWith('/api/mix/')) {
      await this.handleMusicianRoute(req, res, reqUrl, method);
      return;
    }

    // Authenticated Agent REST API (/api/v1/*) and Streamable HTTP MCP (/mcp)
    const isAgentApi = reqUrl.pathname.startsWith('/api/v1/');
    const isMcp = reqUrl.pathname === '/mcp';

    if (isAgentApi || isMcp) {
      const auth = this.agentAuth.authenticateRequest(req);
      if (!auth.ok) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="wing-bridge"');
        this.sendJsonResponse(res, 401, {
          error: 'Unauthorized',
          message: auth.error,
        });
        return;
      }

      if (isMcp) {
        let parsedBody: unknown;
        if (method === 'POST') {
          try {
            parsedBody = await readJsonBody(req);
          } catch (err) {
            this.sendJsonResponse(res, 400, {
              error: 'Bad Request',
              message: err instanceof Error ? err.message : 'Invalid JSON request body.',
            });
            return;
          }
        }
        await handleMcpStreamableHttpRequest(
          req,
          res,
          parsedBody,
          this.agentService,
          this.writeService,
          BRIDGE_VERSION,
        );
        return;
      }

      await this.handleAgentV1Route(req, res, reqUrl, method);
      return;
    }

    if (!this.distDir || !fs.existsSync(this.distDir)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        `WING Rig LAN Bridge (${BRIDGE_VERSION}) running.\n` +
          `WebSocket: ws://<host>:${this.actualPort}/ws\n` +
          `Musicians IEM App: http://<host>:${this.actualPort}/mix/\n` +
          `Health: http://<host>:${this.actualPort}/api/health\n` +
          `Control Mode: ${this.writeService.getControlMode()} (readOnlyEnforced=${this.readOnlyEnforced})\n` +
          `Agent REST API (Bearer auth): http://<host>:${this.actualPort}/api/v1/health\n` +
          `MCP Streamable HTTP (Bearer auth): http://<host>:${this.actualPort}/mcp\n` +
          `Build wing-rig ("npm run build") to serve the web UI directly from this bridge.\n`,
      );
      return;
    }

    // Redirect /mix -> /mix/ preserving query parameters (?bus=N, ?demo=1) so relative ../assets/* paths resolve identically
    if (reqUrl.pathname === '/mix') {
      res.writeHead(302, { Location: `/mix/${reqUrl.search}` });
      res.end();
      return;
    }

    const rootResolved = path.resolve(this.distDir);
    const safeRel =
      reqUrl.pathname === '/'
        ? 'index.html'
        : reqUrl.pathname === '/mix/'
          ? 'mix/index.html'
          : reqUrl.pathname.replace(/^\/+/, '');
    const resolved = path.resolve(this.distDir, safeRel);

    if (!resolved.startsWith(rootResolved)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let filePath: string;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      filePath = resolved;
    } else if (reqUrl.pathname.startsWith('/mix/')) {
      filePath = path.join(rootResolved, 'mix', 'index.html');
    } else {
      filePath = path.join(rootResolved, 'index.html');
    }

    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  }

  private async handleMusicianRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqUrl: URL,
    method: string,
  ): Promise<void> {
    if (reqUrl.pathname === '/api/mix/catalog') {
      if (method !== 'GET') {
        this.sendJsonResponse(res, 405, { ok: false, error: 'Use GET.' });
        return;
      }
      const catalogRes = this.musicianService.getCatalog();
      if (!catalogRes.ok) {
        this.sendJsonResponse(res, catalogRes.status, {
          ok: false,
          code: catalogRes.code,
          error: catalogRes.error,
        });
        return;
      }
      this.sendJsonResponse(res, 200, { ok: true, catalog: catalogRes.catalog });
      return;
    }

    // Match /api/mix/bus/:busIndex[/chat|/send|/master|/undo|/reset]
    const busMatch = /^\/api\/mix\/bus\/([1-9]\d*)(?:\/(chat|send|master|undo|reset))?$/.exec(
      reqUrl.pathname,
    );
    if (!busMatch) {
      this.sendJsonResponse(res, 404, {
        ok: false,
        code: 'NOT_FOUND',
        error: `Unknown musician endpoint: ${reqUrl.pathname}`,
      });
      return;
    }

    const busIndex = Number.parseInt(busMatch[1], 10);
    const subAction = busMatch[2];

    if (!subAction) {
      if (method !== 'GET') {
        this.sendJsonResponse(res, 405, { ok: false, error: 'Use GET.' });
        return;
      }
      const busRes = this.musicianService.getBusState(busIndex);
      if (!busRes.ok) {
        this.sendJsonResponse(res, busRes.status, {
          ok: false,
          code: busRes.code,
          error: busRes.error,
        });
        return;
      }
      this.sendJsonResponse(res, 200, {
        ok: true,
        busIndex,
        snapshot: busRes.snapshot,
        history: busRes.history,
      });
      return;
    }

    if (method !== 'POST') {
      this.sendJsonResponse(res, 405, { ok: false, error: 'Use POST.' });
      return;
    }

    let body: Record<string, unknown> | undefined;
    try {
      body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
    } catch (err) {
      this.sendJsonResponse(res, 400, {
        ok: false,
        code: 'INVALID_JSON',
        error: err instanceof Error ? err.message : 'Invalid JSON body.',
      });
      return;
    }

    if (subAction === 'chat') {
      const result = await this.musicianService.handleChat(busIndex, {
        text: typeof body?.text === 'string' ? body.text : '',
        meSourceIds: Array.isArray(body?.meSourceIds)
          ? body.meSourceIds.filter((s): s is string => typeof s === 'string')
          : undefined,
        stepSizeDb: typeof body?.stepSizeDb === 'number' ? body.stepSizeDb : undefined,
        origin:
          body?.origin === 'quick-action' || body?.origin === 'chat'
            ? (body.origin as MixOrigin)
            : 'chat',
      });
      this.sendJsonResponse(res, result.status, result);
      return;
    }

    if (subAction === 'send') {
      const hasPan = Boolean(body && Object.prototype.hasOwnProperty.call(body, 'pan'));
      const hasMode = Boolean(body && Object.prototype.hasOwnProperty.call(body, 'mode'));
      const result = await this.musicianService.setSend(busIndex, {
        kind: body?.kind as MixSourceKind,
        index: typeof body?.index === 'number' ? body.index : -1,
        levelDb: typeof body?.levelDb === 'number' ? body.levelDb : undefined,
        on: typeof body?.on === 'boolean' ? body.on : undefined,
        pan: hasPan ? body?.pan : undefined,
        mode: hasMode ? body?.mode : undefined,
        commit: typeof body?.commit === 'boolean' ? body.commit : undefined,
        dragStartLevelDb:
          typeof body?.dragStartLevelDb === 'number' ? body.dragStartLevelDb : undefined,
        origin:
          body?.origin === 'chat' ||
          body?.origin === 'quick-action' ||
          body?.origin === 'fader'
            ? (body.origin as MixOrigin)
            : 'fader',
        requestText: typeof body?.requestText === 'string' ? body.requestText : undefined,
        path: typeof body?.path === 'string' ? body.path : undefined,
      });
      this.sendJsonResponse(res, result.status, result);
      return;
    }

    if (subAction === 'master') {
      const result = await this.musicianService.setMaster(busIndex, {
        levelDb: typeof body?.levelDb === 'number' ? body.levelDb : Number.NaN,
        path: typeof body?.path === 'string' ? body.path : undefined,
      });
      this.sendJsonResponse(res, result.status, result);
      return;
    }

    if (subAction === 'undo') {
      const result = await this.musicianService.undoBusAction(
        busIndex,
        typeof body?.rollbackId === 'string' ? body.rollbackId : '',
      );
      this.sendJsonResponse(res, result.status, result);
      return;
    }

    if (subAction === 'reset') {
      const result = await this.musicianService.resetBusToSessionStart(busIndex);
      this.sendJsonResponse(res, result.status, result);
      return;
    }
  }

  private async handleAgentV1Route(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqUrl: URL,
    method: string,
  ): Promise<void> {
    if (reqUrl.pathname === '/api/v1/health') {
      if (method !== 'GET') {
        this.sendJsonResponse(res, 405, { error: 'Method Not Allowed', message: 'Use GET.' });
        return;
      }
      this.sendJsonResponse(res, 200, this.agentService.getV1Health());
      return;
    }

    if (reqUrl.pathname === '/api/v1/rig') {
      if (method !== 'GET') {
        this.sendJsonResponse(res, 405, { error: 'Method Not Allowed', message: 'Use GET.' });
        return;
      }
      const compactParam = reqUrl.searchParams.get('compact');
      const compact = compactParam === '1' || compactParam === 'true';
      this.sendJsonResponse(res, 200, this.agentService.getRig({ compact }));
      return;
    }

    if (reqUrl.pathname === '/api/v1/meters') {
      if (method !== 'GET') {
        this.sendJsonResponse(res, 405, { error: 'Method Not Allowed', message: 'Use GET.' });
        return;
      }
      const consoleId = reqUrl.searchParams.get('consoleId') ?? undefined;
      const channels = reqUrl.searchParams.get('channels') ?? undefined;
      const rawWin = reqUrl.searchParams.get('windowMs');
      const windowMs = rawWin ? Number.parseInt(rawWin, 10) : undefined;
      const meters = await this.agentService.getMeters({ consoleId, channels, windowMs });
      this.sendJsonResponse(res, 200, meters);
      return;
    }

    if (reqUrl.pathname === '/api/v1/diagnose') {
      if (method !== 'GET' && method !== 'POST') {
        this.sendJsonResponse(res, 405, {
          error: 'Method Not Allowed',
          message: 'Use GET or POST for read-only signal-flow diagnostics.',
        });
        return;
      }

      let query = reqUrl.searchParams.get('query') ?? '';
      let consoleId = reqUrl.searchParams.get('consoleId') ?? undefined;
      let windowMs: number | undefined;
      let compact: boolean | undefined;
      let maxMatches: number | undefined;

      const rawWin = reqUrl.searchParams.get('windowMs');
      if (rawWin) windowMs = Number.parseInt(rawWin, 10);
      const rawCompact = reqUrl.searchParams.get('compact');
      if (rawCompact === 'false' || rawCompact === '0') compact = false;
      else if (rawCompact === 'true' || rawCompact === '1') compact = true;
      const rawMax = reqUrl.searchParams.get('maxMatches');
      if (rawMax) maxMatches = Number.parseInt(rawMax, 10);

      if (method === 'POST') {
        try {
          const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
          if (body && typeof body === 'object') {
            if (typeof body.query === 'string') query = body.query;
            if (typeof body.consoleId === 'string') consoleId = body.consoleId;
            if (typeof body.windowMs === 'number') windowMs = body.windowMs;
            if (typeof body.compact === 'boolean') compact = body.compact;
            if (typeof body.maxMatches === 'number') maxMatches = body.maxMatches;
          }
        } catch (err) {
          this.sendJsonResponse(res, 400, {
            error: 'Bad Request',
            message: err instanceof Error ? err.message : 'Invalid JSON body.',
          });
          return;
        }
      }

      if (!query.trim()) {
        this.sendJsonResponse(res, 400, {
          error: 'Bad Request',
          message: 'A non-empty "query" parameter is required (e.g. "keys", "ch 12", "lead vox").',
        });
        return;
      }

      const report = await this.agentService.diagnose({
        query: query.trim(),
        consoleId,
        windowMs,
        compact,
        maxMatches,
      });
      this.sendJsonResponse(res, 200, report);
      return;
    }

    if (reqUrl.pathname === '/api/v1/mode') {
      if (method === 'GET') {
        this.sendJsonResponse(res, 200, {
          ok: true,
          ...this.writeService.getControlModeInfo(),
        });
        return;
      }
      if (method === 'POST') {
        let body: Record<string, unknown> | undefined;
        try {
          body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
        } catch (err) {
          this.sendJsonResponse(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid JSON body.',
          });
          return;
        }
        const targetMode = body?.mode;
        if (
          targetMode !== 'read-only' &&
          targetMode !== 'rehearsal' &&
          targetMode !== 'service-lock'
        ) {
          this.sendJsonResponse(res, 400, {
            ok: false,
            error: 'mode must be one of "read-only", "service-lock", or "rehearsal".',
          });
          return;
        }
        const reason = typeof body?.reason === 'string' ? body.reason : undefined;
        const result = this.writeService.setControlModeByAgent(
          targetMode as BridgeControlMode,
          reason,
        );
        this.sendJsonResponse(res, result.status, result);
        return;
      }
      this.sendJsonResponse(res, 405, { error: 'Method Not Allowed', message: 'Use GET or POST.' });
      return;
    }

    if (reqUrl.pathname === '/api/v1/audit') {
      if (method !== 'GET') {
        this.sendJsonResponse(res, 405, { error: 'Method Not Allowed', message: 'Use GET.' });
        return;
      }
      const rawLimit = reqUrl.searchParams.get('limit');
      const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
      this.sendJsonResponse(res, 200, {
        ok: true,
        entries: this.auditLog.getRecent(Number.isFinite(limit) ? limit : 50),
      });
      return;
    }

    if (reqUrl.pathname === '/api/v1/undo') {
      if (method !== 'POST') {
        this.sendJsonResponse(res, 405, { error: 'Method Not Allowed', message: 'Use POST.' });
        return;
      }
      let body: Record<string, unknown> | undefined;
      try {
        body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
      } catch (err) {
        this.sendJsonResponse(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
        return;
      }
      const result = await this.writeService.undoAction({
        rollbackId: typeof body?.rollbackId === 'string' ? body.rollbackId : '',
        reason: typeof body?.reason === 'string' ? body.reason : undefined,
        actorSource: 'agent',
      });
      this.sendJsonResponse(res, result.ok ? 200 : result.status, result);
      return;
    }

    if (
      reqUrl.pathname === '/api/v1/tier1/mute' ||
      reqUrl.pathname === '/api/v1/tier1/fader' ||
      reqUrl.pathname === '/api/v1/tier1/send' ||
      reqUrl.pathname === '/api/v1/tier1/processing' ||
      reqUrl.pathname === '/api/v1/tier2/stage' ||
      reqUrl.pathname === '/api/v1/tier2/confirm'
    ) {
      if (method !== 'POST') {
        this.sendJsonResponse(res, 405, { error: 'Method Not Allowed', message: 'Use POST.' });
        return;
      }
      let body: Record<string, unknown> | undefined;
      try {
        body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
      } catch (err) {
        this.sendJsonResponse(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
        return;
      }
      if (!body || typeof body !== 'object') {
        this.sendJsonResponse(res, 400, {
          ok: false,
          error: 'JSON request body is required.',
        });
        return;
      }

      if (reqUrl.pathname === '/api/v1/tier1/mute') {
        const result = await this.writeService.tier1SetMute(body as unknown as Tier1MuteInput);
        this.sendJsonResponse(res, result.ok ? 200 : result.status, result);
        return;
      }
      if (reqUrl.pathname === '/api/v1/tier1/fader') {
        const result = await this.writeService.tier1SetFader(body as unknown as Tier1FaderInput);
        this.sendJsonResponse(res, result.ok ? 200 : result.status, result);
        return;
      }
      if (reqUrl.pathname === '/api/v1/tier1/send') {
        const result = await this.writeService.tier1SetBusSend(body as unknown as Tier1BusSendInput);
        this.sendJsonResponse(res, result.ok ? 200 : result.status, result);
        return;
      }
      if (reqUrl.pathname === '/api/v1/tier1/processing') {
        const result = await this.writeService.tier1SetProcessing(
          body as unknown as Tier1ProcessingInput,
        );
        this.sendJsonResponse(res, result.ok ? 200 : result.status, result);
        return;
      }
      if (reqUrl.pathname === '/api/v1/tier2/stage') {
        const result = this.writeService.stageTier2Change(body as unknown as Tier2StageInput);
        this.sendJsonResponse(res, result.ok ? 200 : result.status, result);
        return;
      }
      if (reqUrl.pathname === '/api/v1/tier2/confirm') {
        const result = await this.writeService.confirmTier2Change(
          body as unknown as Tier2ConfirmInput,
        );
        this.sendJsonResponse(res, result.ok ? 200 : result.status, result);
        return;
      }
    }

    this.sendJsonResponse(res, 404, {
      error: 'Not Found',
      message: `Unknown /api/v1 endpoint: ${reqUrl.pathname}`,
    });
  }
}

export function buildSimulatedFohSnapJson(): string {
  const defaultStripDsp = {
    gate: { on: false },
    dyn: { on: false },
    preins: { on: false },
    postins: { on: false },
    send: {
      '1': { on: true, lvl: -10, pan: 0, mode: 'POST' },
      '2': { on: false, lvl: -20, pan: 0, mode: 'POST' },
    },
  };
  return JSON.stringify({
    type: 'snapshot.11',
    creator: 'WING Live Simulator',
    creator_vers: '3.1.2',
    creator_model: 'wing-compact',
    creator_name: 'SHC-FOH-SIM',
    ae_data: {
      io: {
        in: {
          C: {
            '1': { name: 'Kick', mode: 'M', g: 0, vph: false, col: 9 },
            '2': { name: 'Snare', mode: 'M', g: 0, vph: false, col: 9 },
            '15': { name: 'Piano', mode: 'ST', g: 0, vph: false, col: 5 },
            '16': { name: 'Piano', mode: 'ST', g: 0, vph: false, col: 5 },
            '17': { name: 'Synth', mode: 'ST', g: 0, vph: false, col: 6 },
            '18': { name: 'Synth', mode: 'ST', g: 0, vph: false, col: 6 },
            '25': { name: 'Lead Vox', mode: 'M', g: 0, vph: false, col: 2 },
            '26': { name: 'Pastor HH', mode: 'M', g: 0, vph: false, col: 4 },
          },
        },
        out: {
          LCL: {
            '1': { grp: 'MAIN', in: 1 },
            '2': { grp: 'MAIN', in: 2 },
          },
          C: {
            '48': { grp: 'MTX', in: 1 },
          },
        },
      },
      ch: {
        '1': {
          name: 'Kick',
          clink: true,
          mute: false,
          fdr: 0,
          col: 9,
          in: { conn: { grp: 'C', in: 1, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
          ...structuredClone(defaultStripDsp),
        },
        '2': {
          name: 'Snare',
          clink: true,
          mute: false,
          fdr: -3,
          col: 9,
          in: { conn: { grp: 'C', in: 2, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
          ...structuredClone(defaultStripDsp),
        },
        '11': {
          name: 'Piano',
          clink: true,
          mute: false,
          fdr: -4,
          col: 5,
          in: { conn: { grp: 'C', in: 15, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
          ...structuredClone(defaultStripDsp),
        },
        '12': {
          name: 'Synth',
          clink: true,
          mute: false,
          fdr: -6,
          col: 6,
          in: { conn: { grp: 'C', in: 17, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
          ...structuredClone(defaultStripDsp),
        },
        '17': {
          name: 'Lead Vox',
          clink: true,
          mute: false,
          fdr: 0,
          col: 2,
          in: { conn: { grp: 'C', in: 25, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
          ...structuredClone(defaultStripDsp),
        },
      },
      aux: {
        '1': {
          name: 'Playback',
          clink: false,
          mute: false,
          fdr: -6,
          col: 4,
          in: { conn: { grp: 'OFF', in: 1, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
          send: {
            '1': { on: false, lvl: -10, mode: 'POST' },
            '2': { on: false, lvl: -15, mode: 'POST' },
          },
        },
      },
      bus: {
        '1': { name: 'Drum Bus', busmono: false, mute: false, fdr: 0, col: 9 },
        '2': { name: 'Vocal Bus', busmono: false, mute: false, fdr: 0, col: 2 },
      },
      main: {
        '1': { name: 'Main PA L/R', busmono: false, mute: false, fdr: 0, col: 5 },
      },
      mtx: {
        '1': { name: 'Stage Fill', busmono: true, mute: false, fdr: 0, col: 8 },
      },
      dca: {
        '1': { name: 'Band', mute: false, fdr: 0 },
        '2': { name: 'Vocals', mute: false, fdr: 0 },
      },
      mgrp: {
        '1': { name: 'All Mics', mute: false },
      },
    },
  });
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const simMode = args.includes('--sim');
  const readOnlyFlag = args.includes('--read-only') || process.env.WING_BRIDGE_READ_ONLY === '1';
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const port = Number.parseInt(getArg('--port') ?? process.env.WING_BRIDGE_PORT ?? '8765', 10);
  const host = getArg('--host') ?? process.env.WING_BRIDGE_HOST ?? '0.0.0.0';
  const autoLockMin = Number.parseInt(getArg('--auto-lock-min') ?? '15', 10);
  const explicitPin = getArg('--pin') ?? process.env.WING_BRIDGE_PIN;
  const explicitAgentCredential =
    getArg('--agent-token') ?? process.env.WING_BRIDGE_AGENT_TOKEN;
  const simPin = simMode && !explicitPin && !readOnlyFlag ? '1234' : undefined;

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const wingRigRoot =
    path.basename(__dirname) === 'dist'
      ? path.resolve(__dirname, '..', '..')
      : path.resolve(__dirname, '..');
  const distDir = getArg('--dist-dir') ?? path.join(wingRigRoot, 'dist');
  const dataDir = getArg('--data-dir') ?? path.join(wingRigRoot, 'bridge', '.local');

  const simulators: Array<{ consoleNodeId: string; server: MockWingServer }> = [];
  const initialBindings: ConsoleBinding[] = [];

  if (simMode) {
    const stageSnapPath = path.join(wingRigRoot, 'fixtures', 'snapshots', 'SHC-Monitor.snap');
    const stageSnapJson = fs.readFileSync(stageSnapPath, 'utf8');

    const stageSim = new MockWingServer({
      name: 'SHC-MONITOR',
      model: 'wing-rack',
      serial: 'SIM-STAGE-0001',
      firmware: '3.1.2-sim',
      initialSnapJson: stageSnapJson,
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });
    const fohSim = new MockWingServer({
      name: 'SHC-FOH-SIM',
      model: 'wing-compact',
      serial: 'SIM-FOH-0002',
      firmware: '3.1.2-sim',
      initialSnapJson: buildSimulatedFohSnapJson(),
      host: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
    });

    await stageSim.start();
    await fohSim.start();

    simulators.push(
      { consoleNodeId: 'stage-wing', server: stageSim },
      { consoleNodeId: 'foh-wing', server: fohSim },
    );
    initialBindings.push(
      {
        consoleNodeId: 'stage-wing',
        serial: stageSim.serial,
        expectedName: stageSim.name,
        model: stageSim.model,
        staticIp: stageSim.address,
        port: stageSim.tcpPort,
        role: 'stage',
      },
      {
        consoleNodeId: 'foh-wing',
        serial: fohSim.serial,
        expectedName: fohSim.name,
        model: fohSim.model,
        staticIp: fohSim.address,
        port: fohSim.tcpPort,
        role: 'foh',
      },
    );

    console.log(
      `[wing-bridge] Simulator started: Stage (${stageSim.name} @ tcp:${stageSim.tcpPort}, udp:${stageSim.udpPort}) & FOH (${fohSim.name} @ tcp:${fohSim.tcpPort}, udp:${fohSim.udpPort})`,
    );
  }

  const bridge = new WingBridgeServer({
    host,
    port,
    distDir,
    dataDir: simMode ? undefined : dataDir,
    mode: simMode ? 'simulator' : 'live',
    readOnly: readOnlyFlag,
    initialPin: explicitPin ?? simPin,
    agentToken: explicitAgentCredential,
    autoLockMs: Math.max(1, autoLockMin) * 60 * 1000,
    simulators,
    initialBindings: simMode ? initialBindings : undefined,
  });

  const started = await bridge.start();
  const displayHost = started.host === '0.0.0.0' ? 'localhost' : started.host;
  console.log(
    `[wing-bridge] Listening on http://${displayHost}:${started.port} (mode=${simMode ? 'simulator' : 'live'}, controlMode=${bridge.writeService.getControlMode()}, readOnlyEnforced=${readOnlyFlag})`,
  );
  console.log(`[wing-bridge] WebSocket endpoint: ws://${displayHost}:${started.port}/ws`);
  console.log(`[wing-bridge] Musicians IEM app:  http://${displayHost}:${started.port}/mix/`);
  console.log(`[wing-bridge] Health endpoint:    http://${displayHost}:${started.port}/api/health`);
  console.log(
    `[wing-bridge] Agent REST API:     http://${displayHost}:${started.port}/api/v1/{health,rig,meters,diagnose,mode,audit,undo,tier1/*,tier2/*}`,
  );
  console.log(
    `[wing-bridge] Agent MCP HTTP:     http://${displayHost}:${started.port}/mcp (auth=${bridge.agentAuth.source})`,
  );
  if (simPin) {
    console.log(`[wing-bridge] Simulator arm PIN:  ${simPin} (offline simulator only)`);
  }
  if (simMode && bridge.agentAuth.simulatorDevCredential) {
    console.log(
      `[wing-bridge] Simulator Bearer:   ${bridge.agentAuth.simulatorDevCredential} (offline simulator only — never active in live mode)`,
    );
  }

  const shutdown = async () => {
    console.log('\n[wing-bridge] Shutting down...');
    await bridge.stop();
    for (const s of simulators) {
      await s.server.stop();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  void runCli();
}
