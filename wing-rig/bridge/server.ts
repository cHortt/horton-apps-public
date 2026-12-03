import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BridgeClientMessage,
  BridgeServerMessage,
  ConsoleBinding,
  LiveBridgeHealth,
  LiveChangeEvent,
  LiveConsoleConnectionState,
  LiveConsoleStatus,
  LiveDriftConflict,
  LivePushConfirmations,
  LivePushConsolePlan,
  LivePushPreview,
  LiveRollbackRecord,
  WingDiscoveryInfo,
  WingPrimitiveValue,
} from '../src/schema/live';
import type { StagedPatchEntry } from '../src/schema/patch';
import { compileStagedEntriesToWingBatches } from '../src/parser/wingPatchCompiler';
import { WING_DEFAULT_PORT } from './protocol/wingCodec';
import { discoverWingConsoles } from './protocol/wingDiscovery';
import { WingTcpClient, type WingParamChange } from './protocol/wingTcpClient';
import { MinimalWsServer, type WsClient } from './protocol/wsServer';
import { PinAuthManager, createPinHash } from './security/pinAuth';
import { BridgeStore } from './store/bridgeStore';
import { MockWingServer } from './simulator/mockWingServer';

export const BRIDGE_VERSION = '0.2.0-phase2';
const MAX_RECENT_CHANGES = 60;
const MAX_ROLLBACK_RECORDS = 20;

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
  /** Session auto-lock timeout in milliseconds (default 15 minutes) */
  autoLockMs?: number;
  initialBindings?: ConsoleBinding[];
  initialStaticTargets?: Array<{ host: string; port?: number }>;
  /** Optional simulated WING servers (attached in simulator mode / tests) */
  simulators?: Array<{ consoleNodeId: string; server: MockWingServer }>;
  /** Skip broadcast UDP discovery (used in simulator-only mode and tests) */
  skipBroadcastDiscovery?: boolean;
  /** Discovery poll interval in ms (0 disables periodic discovery) */
  discoveryIntervalMs?: number;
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

/**
 * Always-on LAN Bridge for WING Rig Visualizer (Phase 2: Read-Only Default + PIN-Armed Staged Push & Rollback).
 *
 * - Serves wing-rig static build (wing-rig/dist/) over HTTP so booth laptops, iPads,
 *   and phones connect on the same LAN origin with zero mixed-content TLS friction.
 * - Exposes /api/health and /ws WebSocket endpoint.
 * - Connects to bound Behringer WING consoles over Native TCP 2222.
 * - Enforces Read-Only by default for every browser session; live writes require
 *   bridge-verified PIN arming, pre-push drift/risk confirmation gates, and auto-capture
 *   exact pre-push values for 1-click Undo Live Push.
 */
export class WingBridgeServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly distDir?: string;
  private readonly mode: 'live' | 'simulator';
  private readonly readOnlyEnforced: boolean;
  private readonly skipBroadcastDiscovery: boolean;
  private readonly discoveryIntervalMs: number;
  private readonly startedAtMs = Date.now();

  readonly store: BridgeStore;
  readonly pinAuth: PinAuthManager;
  private readonly wsServer: MinimalWsServer;
  private httpServer: http.Server | null = null;
  private actualPort = 0;

  private readonly simulatorsByNodeId = new Map<string, MockWingServer>();
  private readonly runtimes = new Map<string, ManagedConsoleRuntime>();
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

    this.store = new BridgeStore({
      dataDir: options.dataDir,
      initialBindings: options.initialBindings,
      initialStaticTargets: options.initialStaticTargets,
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

    if (options.simulators) {
      for (const sim of options.simulators) {
        this.simulatorsByNodeId.set(sim.consoleNodeId, sim.server);
      }
    }

    this.wsServer = new MinimalWsServer({
      path: '/ws',
      onConnection: (client) => this.handleWsConnect(client),
      onMessage: (client, text) => this.handleWsMessage(client, text),
      onClose: (client) => {
        this.pinAuth.removeClient(client.id);
        this.broadcastHealth();
      },
    });
  }

  get port(): number {
    return this.actualPort;
  }

  getHealth(): LiveBridgeHealth {
    return {
      bridgeVersion: BRIDGE_VERSION,
      mode: this.mode,
      readOnlyEnforced: this.readOnlyEnforced,
      pinConfigured: this.pinAuth.isPinConfigured,
      uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
      connectedClients: this.wsServer.clientCount,
      consoles: Array.from(this.runtimes.values()).map((r) => ({ ...r.status })),
      discoveredConsoles: Array.from(this.discoveredBySerial.values()),
      recentChanges: [...this.recentChanges],
      rollbacks: this.rollbacks.map((r) => ({ ...r.record })),
    };
  }

  async start(): Promise<{ host: string; port: number }> {
    const server = http.createServer((req, res) => this.handleHttpRequest(req, res));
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

  private executePush(
    clientId: string,
    entries: StagedPatchEntry[],
    confirmations: LivePushConfirmations,
    headampOwnerConsoleId?: string,
    expectedValues?: Record<string, Record<string, WingPrimitiveValue>>,
  ): {
    ok: boolean;
    error?: string;
    pushedConsoleIds?: string[];
    totalWrites?: number;
    rollback?: LiveRollbackRecord;
  } {
    if (this.readOnlyEnforced) {
      return { ok: false, error: 'Bridge is running in strict read-only mode; console writes are disabled.' };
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

    // 1. Capture exact pre-push live values for automatic 1-click rollback before writing anything
    const restoreByConsole = new Map<
      string,
      Array<{ path: string; value: string | number | boolean }>
    >();
    let totalRestorableWrites = 0;

    for (const plan of preview.consoles) {
      const rt = this.runtimes.get(plan.consoleNodeId);
      if (!rt?.client) {
        return { ok: false, error: `Console "${plan.consoleNodeId}" disconnected prior to push.` };
      }
      const restoreList: Array<{ path: string; value: string | number | boolean }> = [];
      for (const w of plan.writes) {
        const cur = rt.client.getParameterValue(w.path);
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
      const res = rt.client.writeParameters(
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

    // 3. Record rollback snapshot & extend active armed session timeout
    const summaryParts = entries.slice(0, 3).map((e) => e.summary);
    const summary =
      entries.length > 3
        ? `${summaryParts.join('; ')} (+${entries.length - 3} more)`
        : summaryParts.join('; ') || `${totalWrites} parameter write(s)`;

    const rollbackRecord: LiveRollbackRecord = {
      id: `rb-${Date.now().toString(36)}-${this.rollbackSeq++}`,
      pushedAt: new Date().toISOString(),
      summary,
      consoleNodeIds: pushedConsoleIds,
      totalRestorableWrites,
    };

    this.rollbacks = [
      { record: rollbackRecord, restoreByConsole },
      ...this.rollbacks,
    ].slice(0, MAX_ROLLBACK_RECORDS);

    this.pinAuth.touch(clientId);
    this.broadcastHealth();

    return {
      ok: true,
      pushedConsoleIds,
      totalWrites,
      rollback: rollbackRecord,
    };
  }

  private executeRollback(
    clientId: string,
    rollbackId: string,
  ): { ok: boolean; error?: string; restoredWrites?: number } {
    if (this.readOnlyEnforced) {
      return { ok: false, error: 'Bridge is running in strict read-only mode.' };
    }
    if (!this.pinAuth.isArmed(clientId)) {
      return { ok: false, error: 'Session must be PIN-armed to undo a live push.' };
    }

    const stored = this.rollbacks.find((r) => r.record.id === rollbackId);
    if (!stored) {
      return { ok: false, error: `Rollback snapshot "${rollbackId}" was not found.` };
    }

    for (const consoleNodeId of stored.restoreByConsole.keys()) {
      const rt = this.runtimes.get(consoleNodeId);
      if (!rt?.client || rt.status.state !== 'live' || !rt.client.isSynced) {
        return { ok: false, error: `Cannot rollback: console "${consoleNodeId}" is not live.` };
      }
      if (rt.client.isTcpLocked) {
        return { ok: false, error: `Cannot rollback: console "${consoleNodeId}" has tcplock ON.` };
      }
    }

    let restoredWrites = 0;
    for (const [consoleNodeId, writes] of stored.restoreByConsole.entries()) {
      const rt = this.runtimes.get(consoleNodeId);
      if (!rt?.client) continue;
      const res = rt.client.writeParameters(writes);
      if (!res.ok) {
        return { ok: false, error: `Rollback failed on ${consoleNodeId}: ${res.error}` };
      }
      restoredWrites += res.written;
    }

    stored.record.rolledBackAt = new Date().toISOString();
    this.pinAuth.touch(clientId);
    this.broadcastHealth();

    return { ok: true, restoredWrites };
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
      });

      client.on('tcplock', (locked: boolean) => {
        runtimeRef.status.tcpLocked = locked;
        this.broadcastHealth();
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
        this.broadcast({ type: 'live_change', event: changeEvent });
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
          this.broadcast({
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
  }

  private handleWsConnect(client: WsClient): void {
    const hello: BridgeServerMessage = {
      type: 'hello',
      health: this.getHealth(),
      rig: this.store.getRig(),
      session: this.pinAuth.getSessionStatus(client.id),
    };
    client.sendJson(hello);
    this.broadcastHealth();
  }

  private handleWsMessage(client: WsClient, rawText: string): void {
    let msg: BridgeClientMessage;
    try {
      msg = JSON.parse(rawText) as BridgeClientMessage;
    } catch {
      client.sendJson({
        type: 'error',
        code: 'INVALID_JSON',
        message: 'WebSocket payload must be valid JSON.',
      } satisfies BridgeServerMessage);
      return;
    }

    switch (msg.type) {
      case 'ping':
        client.sendJson({ type: 'pong', ts: msg.ts } satisfies BridgeServerMessage);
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
          client.sendJson({
            type: 'error',
            code: 'INVALID_RIG',
            message: res.error,
          } satisfies BridgeServerMessage);
          return;
        }
        this.broadcast({
          type: 'rig_state',
          rig: res.rig,
          source: 'layer2-edit',
          updatedAt: res.rig.updatedAt,
        });
        break;
      }

      case 'setup_pin': {
        const res = this.pinAuth.setupPin(client.id, msg.newPin, msg.currentPin);
        client.sendJson({
          type: 'arm_status',
          session: res.session,
          message: res.ok ? 'Bridge live-control PIN updated and session armed.' : res.error,
        } satisfies BridgeServerMessage);
        if (res.ok) {
          this.broadcastHealth();
        }
        break;
      }

      case 'arm_session': {
        const res = this.pinAuth.arm(client.id, msg.pin);
        client.sendJson({
          type: 'arm_status',
          session: res.session,
          message: res.ok ? 'Live console control armed for this browser session.' : res.error,
        } satisfies BridgeServerMessage);
        break;
      }

      case 'disarm_session': {
        const session = this.pinAuth.disarm(client.id);
        client.sendJson({
          type: 'arm_status',
          session,
          message: 'Session returned to Read-Only mode.',
        } satisfies BridgeServerMessage);
        break;
      }

      case 'preview_push': {
        const preview = this.previewPush(
          msg.entries,
          msg.headampOwnerConsoleId,
          msg.expectedValues,
        );
        client.sendJson({
          type: 'push_preview',
          requestId: msg.requestId,
          preview,
        } satisfies BridgeServerMessage);
        break;
      }

      case 'execute_push': {
        const res = this.executePush(
          client.id,
          msg.entries,
          msg.confirmations ?? {},
          msg.headampOwnerConsoleId,
          msg.expectedValues,
        );
        client.sendJson({
          type: 'push_result',
          requestId: msg.requestId,
          ok: res.ok,
          error: res.error,
          pushedConsoleIds: res.pushedConsoleIds,
          totalWrites: res.totalWrites,
          rollback: res.rollback,
        } satisfies BridgeServerMessage);
        client.sendJson({
          type: 'arm_status',
          session: this.pinAuth.getSessionStatus(client.id),
        } satisfies BridgeServerMessage);
        break;
      }

      case 'rollback_push': {
        const res = this.executeRollback(client.id, msg.rollbackId);
        client.sendJson({
          type: 'rollback_result',
          requestId: msg.requestId,
          ok: res.ok,
          error: res.error,
          rollbackId: msg.rollbackId,
          restoredWrites: res.restoredWrites,
        } satisfies BridgeServerMessage);
        client.sendJson({
          type: 'arm_status',
          session: this.pinAuth.getSessionStatus(client.id),
        } satisfies BridgeServerMessage);
        break;
      }

      case 'sim_mutate': {
        if (this.mode !== 'simulator') {
          client.sendJson({
            type: 'error',
            code: 'READ_ONLY_ENFORCED',
            message: 'sim_mutate is only available in --sim simulator mode.',
          } satisfies BridgeServerMessage);
          return;
        }
        const sim = this.simulatorsByNodeId.get(msg.consoleNodeId);
        if (!sim) {
          client.sendJson({
            type: 'error',
            code: 'SIM_NOT_FOUND',
            message: `No simulator running for consoleNodeId "${msg.consoleNodeId}".`,
          } satisfies BridgeServerMessage);
          return;
        }
        sim.mutatePath(msg.path, msg.value);
        break;
      }

      default:
        client.sendJson({
          type: 'error',
          code: 'UNSUPPORTED_OP',
          message: 'Unsupported bridge client command.',
        } satisfies BridgeServerMessage);
        break;
    }
  }

  private broadcast(message: BridgeServerMessage): void {
    this.wsServer.broadcastJson(message);
  }

  private broadcastHealth(): void {
    this.wsServer.broadcastJson({
      type: 'health',
      health: this.getHealth(),
    } satisfies BridgeServerMessage);
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (reqUrl.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(this.getHealth(), null, 2));
      return;
    }

    if (!this.distDir || !fs.existsSync(this.distDir)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        `WING Rig LAN Bridge (${BRIDGE_VERSION}) running.\n` +
          `WebSocket: ws://<host>:${this.actualPort}/ws\n` +
          `Health: http://<host>:${this.actualPort}/api/health\n` +
          `Build wing-rig ("npm run build") to serve the web UI directly from this bridge.\n`,
      );
      return;
    }

    const safeRel = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const resolved = path.resolve(this.distDir, safeRel);
    const rootResolved = path.resolve(this.distDir);

    if (!resolved.startsWith(rootResolved)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const filePath =
      fs.existsSync(resolved) && fs.statSync(resolved).isFile()
        ? resolved
        : path.join(rootResolved, 'index.html');

    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  }
}

function buildSimulatedFohSnapJson(): string {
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
          col: 9,
          in: { conn: { grp: 'C', in: 1, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
        },
        '2': {
          name: 'Snare',
          clink: true,
          col: 9,
          in: { conn: { grp: 'C', in: 2, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
        },
        '17': {
          name: 'Lead Vox',
          clink: true,
          col: 2,
          in: { conn: { grp: 'C', in: 25, altgrp: 'OFF', altin: 1 } },
          main: { '1': { on: true, lvl: 0 } },
        },
      },
      bus: {
        '1': { name: 'Drum Bus', busmono: false, mute: false, col: 9 },
        '2': { name: 'Vocal Bus', busmono: false, mute: false, col: 2 },
      },
      main: {
        '1': { name: 'Main PA L/R', busmono: false, mute: false, col: 5 },
      },
      mtx: {
        '1': { name: 'Stage Fill', busmono: true, mute: false, col: 8 },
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
    autoLockMs: Math.max(1, autoLockMin) * 60 * 1000,
    simulators,
    initialBindings: simMode ? initialBindings : undefined,
  });

  const started = await bridge.start();
  console.log(
    `[wing-bridge] Listening on http://${started.host === '0.0.0.0' ? 'localhost' : started.host}:${started.port} (mode=${simMode ? 'simulator' : 'live'}, readOnlyEnforced=${readOnlyFlag})`,
  );
  console.log(`[wing-bridge] WebSocket endpoint: ws://localhost:${started.port}/ws`);
  console.log(`[wing-bridge] Health endpoint:    http://localhost:${started.port}/api/health`);
  if (simPin) {
    console.log(`[wing-bridge] Simulator arm PIN:  ${simPin} (offline simulator only)`);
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
