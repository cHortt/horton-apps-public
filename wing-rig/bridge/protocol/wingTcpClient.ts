import net from 'node:net';
import { EventEmitter } from 'node:events';
import type {
  LiveMeterReading,
  LiveMeterStageReading,
  MixMeterReading,
} from '../../src/schema/live';
import {
  WING_CH_AUDIO_ENGINE,
  WING_CH_METERS,
  WING_DEFAULT_PORT,
  WING_METER_CLIP_THRESHOLD_DB,
  WING_METER_FLOOR_DB,
  WING_METER_SIGNAL_THRESHOLD_DB,
  WingMeterResponseDecoder,
  WingStreamDecoder,
  WingTransportDecoder,
  WingTransportEncoder,
  type WingMeterDescriptor,
  type WingMeterResponseFrame,
  type WingMeterSample,
  type WingNodeDefinition,
  type WingStreamToken,
  buildDefaultMeterDescriptors,
  encodeDataRequest,
  encodeDefRequest,
  encodeMeterRequest,
  encodePathTokens,
  encodeValueToken,
} from './wingCodec';

export type WingPrimitive = string | number | boolean | null;

export interface WingParamChange {
  path: string;
  previousValue?: WingPrimitive;
  value: WingPrimitive;
  timestamp: string;
}

export interface WingSyncStats {
  /** Number of 0xdd node-definition requests sent during the sync */
  defRequestsSent: number;
  /** Number of 0xdd node-definition responses completed (0xde received) */
  defResponsesReceived: number;
  /** Number of unique container (type === 'node') definitions resolved */
  containerDefsResolved: number;
  /** Number of unique leaf (non-container) parameter definitions resolved */
  leafDefsResolved: number;
  /** Number of container nodes skipped by subtree pruning or depth bounds */
  prunedContainers: number;
  /** True if the def walk hit maxDefRequests before exhausting the queue */
  defWalkTruncated: boolean;
  /** Number of 0xdc subtree data requests sent during the sync */
  dataRequestsSent: number;
  /** Number of 0xdc subtree data responses completed (0xde received) */
  dataResponsesReceived: number;
  /** Number of incoming sync data values whose address resolved to a known path */
  matchedDataValues: number;
  /** Number of incoming sync data values dropped due to an unknown node hash */
  unmatchedDataValues: number;
  /** Sync duration in milliseconds once complete (or elapsed ms while syncing) */
  durationMs: number;
  /** Observed firmware 0xdd definition behavior */
  defModeObserved: 'shallow' | 'recursive' | 'unknown';
}

export interface WingTcpClientOptions {
  host: string;
  port?: number;
  consoleName?: string;
  consoleModel?: string;
  firmware?: string;
  /** Must be explicitly set to true to allow Native TCP 2222 parameter writes (default: false) */
  allowWrites?: boolean;
  keepaliveIntervalMs?: number;
  reconnectBaseMs?: number;
  maxReconnectMs?: number;
  /** Debounce window before emitting a full merged snapshot after live changes (ms) */
  snapshotDebounceMs?: number;
  /** Default throttled meter polling interval when opted in (ms, default 100ms / 10 Hz) */
  meterIntervalMs?: number;
  /** Rolling ring buffer retention window in ms (default 2000ms) */
  meterRetentionMs?: number;
  /** Max concurrent in-flight 0xdd definition requests during pipelined walk (default: 32) */
  defWalkConcurrency?: number;
  /** Hard upper bound on 0xdd definition requests per sync to guarantee termination (default: 10000) */
  maxDefRequests?: number;
  /** Hard upper bound on container path depth during 0xdd walk (default: 8) */
  maxDefDepth?: number;
  /**
   * When true (default), prunes DSP-heavy containers unused by wingSnapParser, diagnostics,
   * and patch compiler (EQ, dynamics sidechains, matrix sends, bus/main/mtx sub-containers).
   */
  pruneUnusedContainers?: boolean;
}

/**
 * Subtrees synchronized from a Behringer WING console.
 * Mirrors the verified `ae_data.*` paths consumed by `parseWingSnap()` plus DCA/Mute Groups for diagnostics.
 */
export const TRACKED_WING_SUBTREES = [
  'io.in',
  'io.out',
  'ch',
  'aux',
  'bus',
  'main',
  'mtx',
  'dca',
  'mgrp',
  'cfg.mon',
  '$syscfg.tcplock',
] as const;

/**
 * Root container paths seeded at the start of the 0xdd definition walk.
 * `$syscfg` is queried first (instead of leaf `$syscfg.tcplock`) so shallow firmware
 * (Behringer WING firmware 3.1 / 3.1.2) returns `tcplock` as an immediate child before
 * keepalive heartbeats can fire.
 */
const DEF_WALK_ROOTS = [
  '$syscfg',
  'io.in',
  'io.out',
  'ch',
  'aux',
  'bus',
  'main',
  'mtx',
  'dca',
  'mgrp',
  'cfg.mon',
] as const;

const DEFAULT_DEF_WALK_CONCURRENCY = 32;
const DEFAULT_MAX_DEF_REQUESTS = 10_000;
const DEFAULT_MAX_DEF_DEPTH = 8;

const STRIP_TRACKED_CHILD_CONTAINERS = new Set([
  'in',
  'flt',
  'gate',
  'dyn',
  'preins',
  'postins',
  'send',
  'main',
]);
const FLAT_BANK_ROOTS = new Set(['bus', 'main', 'mtx', 'dca', 'mgrp']);

const BOOLEAN_LEAF_KEYS = new Set(['vph', 'pol', 'mute', 'clink', 'on', 'busmono', 'tcplock', 'lc', 'inv']);
const MAX_RING_SAMPLES_PER_KEY = 48;

interface TimedMeterSample {
  tsMs: number;
  seq: number;
  inputDb: number;
  preFaderDb: number;
  postFaderDb: number;
}

type InFlightAudioRequest =
  | { kind: 'def'; path: string; syncId: number }
  | { kind: 'readbackDef'; path: string }
  | { kind: 'data'; path: string; syncId: number }
  | { kind: 'keepalive'; path: string }
  | { kind: 'readback'; path: string; onDone?: () => void };

type SyncPhase = 'idle' | 'defs' | 'data' | 'live' | 'error';

function createEmptySyncStats(): WingSyncStats {
  return {
    defRequestsSent: 0,
    defResponsesReceived: 0,
    containerDefsResolved: 0,
    leafDefsResolved: 0,
    prunedContainers: 0,
    defWalkTruncated: false,
    dataRequestsSent: 0,
    dataResponsesReceived: 0,
    matchedDataValues: 0,
    unmatchedDataValues: 0,
    durationMs: 0,
    defModeObserved: 'unknown',
  };
}

function getDefSegment(def: WingNodeDefinition): string {
  if (def.index > 0 && (!def.name || def.name === `#${def.index}`)) {
    return String(def.index);
  }
  return def.name || (def.index > 0 ? String(def.index) : '');
}

/**
 * Returns true if the given container dotted path should be expanded with a `0xdd`
 * definition request during pruned sync. Keeps every path consumed by `wingSnapParser`,
 * `diagnostics`, and `wingPatchCompiler` while skipping unused DSP-heavy containers.
 */
export function shouldWalkContainerPath(dottedPath: string): boolean {
  const parts = dottedPath.split('.').filter(Boolean);
  if (parts.length === 0) return false;

  const root = parts[0];

  // Query only $syscfg itself to resolve direct children (tcplock, consolename, etc.)
  if (root === '$syscfg') {
    return parts.length === 1;
  }

  // io.in / io.out -> io.in.<GRP> -> io.in.<GRP>.<N> (all needed leaves live under <N>)
  if (root === 'io' && (parts[1] === 'in' || parts[1] === 'out')) {
    if (parts.length <= 3) return true;
    if (parts.length === 4) return /^\d+$/.test(parts[3]);
    return false;
  }

  // ch / aux -> ch.<N> -> tracked strip sub-containers -> conn/set/numeric sends
  if (root === 'ch' || root === 'aux') {
    if (parts.length === 1) return true;
    if (parts.length === 2) return /^\d+$/.test(parts[1]);
    const sub = parts[2];
    if (parts.length === 3) {
      return STRIP_TRACKED_CHILD_CONTAINERS.has(sub);
    }
    if (parts.length === 4) {
      if (sub === 'in') return parts[3] === 'conn' || parts[3] === 'set';
      if (sub === 'send' || sub === 'main') return /^\d+$/.test(parts[3]);
    }
    return false;
  }

  // bus / main / mtx / dca / mgrp -> <bank>.<N> (all needed fields are direct leaves)
  if (FLAT_BANK_ROOTS.has(root)) {
    if (parts.length === 1) return true;
    if (parts.length === 2) return /^\d+$/.test(parts[1]);
    return false;
  }

  // cfg.mon -> cfg.mon.<N> (direct leaf `src`; skip dly/eq)
  if (root === 'cfg' && parts[1] === 'mon') {
    if (parts.length === 2) return true;
    if (parts.length === 3) return /^\d+$/.test(parts[2]);
    return false;
  }

  return false;
}

function roundDb(db: number): number {
  if (!Number.isFinite(db) || db <= WING_METER_FLOOR_DB) return WING_METER_FLOOR_DB;
  return Math.round(db * 10) / 10;
}

function computeStageStats(values: number[]): LiveMeterStageReading {
  if (values.length === 0) {
    return { peakDb: WING_METER_FLOOR_DB, rmsDb: WING_METER_FLOOR_DB };
  }
  let peak = WING_METER_FLOOR_DB;
  let powerSum = 0;
  for (const v of values) {
    if (v > peak) peak = v;
    if (v > WING_METER_FLOOR_DB) {
      powerSum += Math.pow(10, v / 10);
    }
  }
  const meanPower = powerSum / values.length;
  const rms = meanPower > 1e-9 ? 10 * Math.log10(meanPower) : WING_METER_FLOOR_DB;
  return {
    peakDb: roundDb(peak),
    rmsDb: roundDb(Math.max(WING_METER_FLOOR_DB, rms)),
  };
}

function coerceLeafValue(path: string, raw: WingPrimitive): WingPrimitive {
  if (raw === null) return null;
  const leaf = path.split('.').pop() ?? '';
  if (BOOLEAN_LEAF_KEYS.has(leaf)) {
    if (typeof raw === 'number') return raw !== 0;
    if (typeof raw === 'string') return raw === '1' || raw.toLowerCase() === 'on' || raw.toLowerCase() === 'true';
  }
  return raw;
}

function getNestedValue(
  root: Record<string, unknown>,
  dottedPath: string,
): WingPrimitive | undefined {
  const parts = dottedPath.split('.').filter(Boolean);
  let cur: unknown = root;
  for (const key of parts) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  if (
    typeof cur === 'string' ||
    typeof cur === 'number' ||
    typeof cur === 'boolean' ||
    cur === null
  ) {
    return cur;
  }
  return undefined;
}

function setNestedValue(
  root: Record<string, unknown>,
  dottedPath: string,
  value: WingPrimitive,
): WingPrimitive | undefined {
  const parts = dottedPath.split('.').filter(Boolean);
  if (parts.length === 0) return undefined;

  let cur: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    const next = cur[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      const fresh: Record<string, unknown> = {};
      cur[key] = fresh;
      cur = fresh;
    } else {
      cur = next as Record<string, unknown>;
    }
  }

  const last = parts[parts.length - 1];
  const prev = cur[last] as WingPrimitive | undefined;
  cur[last] = value;
  return prev;
}

/**
 * Behringer WING Native TCP 2222 client.
 *
 * - Opens Channel 2 (0xdf 0xd1) Audio Engine stream
 * - Supports opt-in / on-demand Channel 3 (0xdf 0xd3) live metering with rolling ring buffer
 * - Discovers firmware node hashes dynamically via 0xdd (node definitions)
 * - Pulls initial state for tracked ae_data subtrees via 0xdc
 * - Receives real-time console change broadcasts without OSC subscription limits
 * - Maintains <10s keepalive and automatic reconnection
 * - Refuses all writes unless `allowWrites: true`, console is synced, and `$syscfg.tcplock` is off
 */
export class WingTcpClient extends EventEmitter {
  private readonly host: string;
  private readonly port: number;
  private readonly allowWrites: boolean;
  private readonly keepaliveIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly maxReconnectMs: number;
  private readonly snapshotDebounceMs: number;
  private meterIntervalMs: number;
  private readonly meterRetentionMs: number;
  private readonly defWalkConcurrency: number;
  private readonly maxDefRequests: number;
  private readonly maxDefDepth: number;
  private readonly pruneUnusedContainers: boolean;

  private socket: net.Socket | null = null;
  private readonly tx = new WingTransportEncoder();
  private readonly rx = new WingTransportDecoder();
  private readonly streamDecoder = new WingStreamDecoder();
  private readonly meterDecoder = new WingMeterResponseDecoder();

  private stopped = false;
  private connected = false;
  private synced = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private snapshotDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private meterPollTimer: ReturnType<typeof setInterval> | null = null;

  private meterStreamingEnabled = false;
  private meterReqSeq = 1;
  private meterFrameSeq = 0;
  private meterDescriptors: WingMeterDescriptor[] = buildDefaultMeterDescriptors();
  private readonly meterRing = new Map<string, TimedMeterSample[]>();
  private readonly meterMeta = new Map<string, { kind: WingMeterSample['kind']; index: number }>();

  private syncGeneration = 0;
  private syncPhase: SyncPhase = 'idle';
  private syncStartedAtMs = 0;
  private syncStats: WingSyncStats = createEmptySyncStats();
  private readonly syncDataCountsBySubtree = new Map<string, { matched: number; unmatched: number }>();

  private readonly inFlightRequests: InFlightAudioRequest[] = [];
  private inFlightDefCount = 0;
  private inFlightDataCount = 0;
  private readonly pendingDefQueue: string[] = [];
  private readonly queuedDefPaths = new Set<string>();
  private readonly exploredContainerPaths = new Set<string>();
  private readonly exploredContainerHashes = new Set<number>();
  private readonly countedDefHashes = new Set<number>();
  private currentDefBatch: WingNodeDefinition[] = [];

  private currentPath: string[] = [];
  private lastAddressUnresolved = false;
  private readonly defByHash = new Map<number, WingNodeDefinition>();
  private readonly hashToPath = new Map<number, string>();
  private readonly pathToHash = new Map<string, number>();

  private aeData: Record<string, unknown> = {};
  private tcpLocked = false;
  private consoleName: string;
  private consoleModel: string;
  private firmware: string;

  constructor(options: WingTcpClientOptions) {
    super();
    this.host = options.host;
    this.port = options.port ?? WING_DEFAULT_PORT;
    this.allowWrites = options.allowWrites === true;
    this.consoleName = options.consoleName ?? 'WING';
    this.consoleModel = options.consoleModel ?? 'wing';
    this.firmware = options.firmware ?? '3.x';
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 4500;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1000;
    this.maxReconnectMs = options.maxReconnectMs ?? 8000;
    this.snapshotDebounceMs = options.snapshotDebounceMs ?? 80;
    this.meterIntervalMs = Math.max(50, Math.min(1000, options.meterIntervalMs ?? 100));
    this.meterRetentionMs = Math.max(500, options.meterRetentionMs ?? 2000);
    this.defWalkConcurrency = Math.max(
      1,
      Math.min(128, Math.round(options.defWalkConcurrency ?? DEFAULT_DEF_WALK_CONCURRENCY)),
    );
    this.maxDefRequests = Math.max(
      1,
      Math.round(options.maxDefRequests ?? DEFAULT_MAX_DEF_REQUESTS),
    );
    this.maxDefDepth = Math.max(1, Math.round(options.maxDefDepth ?? DEFAULT_MAX_DEF_DEPTH));
    this.pruneUnusedContainers = options.pruneUnusedContainers !== false;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get isSynced(): boolean {
    return this.synced;
  }

  get isTcpLocked(): boolean {
    return this.tcpLocked;
  }

  get isMeterStreaming(): boolean {
    return this.meterStreamingEnabled;
  }

  /**
   * Returns a snapshot of sync and hash-resolution diagnostics for the current/most recent sync.
   */
  getSyncStats(): Readonly<WingSyncStats> {
    const durationMs =
      this.syncPhase === 'defs' || this.syncPhase === 'data'
        ? Math.max(0, Date.now() - this.syncStartedAtMs)
        : this.syncStats.durationMs;
    return {
      ...this.syncStats,
      durationMs,
    };
  }

  /**
   * Returns the resolved dotted path for a firmware node hash, if discovered.
   */
  getResolvedPath(hash: number): string | undefined {
    return this.hashToPath.get(hash);
  }

  /**
   * Returns the resolved firmware node hash for a dotted path, if discovered.
   */
  getResolvedHash(dottedPath: string): number | undefined {
    return this.pathToHash.get(dottedPath);
  }

  /**
   * Returns a read-only reference to the live mirrored ae_data tree (for diagnostics).
   */
  getAeData(): Readonly<Record<string, unknown>> {
    return this.aeData;
  }

  /**
   * Returns the latest live value observed from the console for a dotted parameter path.
   */
  getParameterValue(dottedPath: string): WingPrimitive | undefined {
    if (dottedPath === '$syscfg.tcplock') return this.tcpLocked;
    return getNestedValue(this.aeData, dottedPath);
  }

  /**
   * Enables or disables throttled Channel 3 (0xdf 0xd3) live meter polling.
   * When disabled, zero meter requests are transmitted over TCP 2222.
   */
  setMeterStreaming(enabled: boolean, intervalMs?: number): void {
    if (typeof intervalMs === 'number' && Number.isFinite(intervalMs)) {
      this.meterIntervalMs = Math.max(50, Math.min(1000, Math.round(intervalMs)));
    }
    this.meterStreamingEnabled = enabled;

    if (!enabled) {
      if (this.meterPollTimer) {
        clearInterval(this.meterPollTimer);
        this.meterPollTimer = null;
      }
      return;
    }

    this.ensureMeterPollTimer();
    if (this.connected && this.synced) {
      this.sendMeterRequestNow();
    }
  }

  /**
   * Sends a single Channel 3 (WING_CH_METERS / 0xdf 0xd3) meter request over TCP 2222.
   */
  sendMeterRequestNow(descriptors?: WingMeterDescriptor[]): boolean {
    if (!this.socket || this.socket.destroyed || !this.connected) return false;
    const reqId = (this.meterReqSeq = (this.meterReqSeq + 1) >>> 0 || 1);
    const payload = encodeMeterRequest(reqId, descriptors ?? this.meterDescriptors);
    const wire = this.tx.encode(WING_CH_METERS, payload);
    this.socket.write(wire);
    return true;
  }

  /**
   * Computes a non-blocking short-window peak & RMS dBFS meter snapshot from the rolling ring buffer.
   */
  getMeterSnapshot(options?: {
    windowMs?: number;
    filter?: (kind: WingMeterSample['kind'], index: number) => boolean;
    nowMs?: number;
    minSeq?: number;
  }): {
    timestamp: string;
    windowMs: number;
    sampleCount: number;
    readings: LiveMeterReading[];
  } {
    const nowMs = options?.nowMs ?? Date.now();
    const windowMs = Math.max(50, Math.min(this.meterRetentionMs, options?.windowMs ?? 400));
    const cutoff = nowMs - windowMs;
    const minSeq = options?.minSeq ?? 0;
    const readings: LiveMeterReading[] = [];
    let maxSampleCount = 0;

    for (const [key, samples] of this.meterRing.entries()) {
      const meta = this.meterMeta.get(key);
      if (!meta) continue;
      if (options?.filter && !options.filter(meta.kind, meta.index)) continue;

      const inWindow = samples.filter((s) => s.tsMs >= cutoff && s.seq >= minSeq);
      const effective =
        inWindow.length > 0 ? inWindow : minSeq > 0 ? [] : samples.slice(-1);
      if (effective.length === 0) continue;

      if (effective.length > maxSampleCount) {
        maxSampleCount = effective.length;
      }

      const inputStats = computeStageStats(effective.map((s) => s.inputDb));
      const preStats = computeStageStats(effective.map((s) => s.preFaderDb));
      const postStats = computeStageStats(effective.map((s) => s.postFaderDb));
      const isChannel = meta.kind === 'ch' || meta.kind === 'aux';

      const clip =
        postStats.peakDb >= WING_METER_CLIP_THRESHOLD_DB ||
        preStats.peakDb >= WING_METER_CLIP_THRESHOLD_DB ||
        (isChannel && inputStats.peakDb >= WING_METER_CLIP_THRESHOLD_DB);

      readings.push({
        kind: meta.kind,
        index: meta.index,
        inputDb: isChannel ? inputStats.peakDb : preStats.peakDb,
        preFaderDb: preStats.peakDb,
        postFaderDb: postStats.peakDb,
        peakDb: postStats.peakDb,
        rmsDb: postStats.rmsDb,
        stages: {
          ...(isChannel ? { input: inputStats } : {}),
          preFader: preStats,
          postFader: postStats,
        },
        signalPresent: postStats.peakDb > WING_METER_SIGNAL_THRESHOLD_DB,
        clip,
      });
    }

    const kindRank: Record<WingMeterSample['kind'], number> = {
      ch: 0,
      aux: 1,
      bus: 2,
      main: 3,
      mtx: 4,
    };
    readings.sort((a, b) => kindRank[a.kind] - kindRank[b.kind] || a.index - b.index);

    return {
      timestamp: new Date(nowMs).toISOString(),
      windowMs,
      sampleCount: maxSampleCount,
      readings,
    };
  }

  /**
   * Computes trimmed input meters (`ch` & `aux` only) for musician `/mix` clients,
   * carrying short-window pre-fader and post-fader peaks while avoiding RMS/stage/bus/main/mtx
   * computations when only musicians subscribe.
   */
  getMixInputMeters(options?: {
    windowMs?: number;
    nowMs?: number;
    minSeq?: number;
  }): {
    timestamp: string;
    readings: MixMeterReading[];
  } {
    const nowMs = options?.nowMs ?? Date.now();
    const windowMs = Math.max(50, Math.min(this.meterRetentionMs, options?.windowMs ?? 400));
    const cutoff = nowMs - windowMs;
    const minSeq = options?.minSeq ?? 0;
    const readings: MixMeterReading[] = [];

    for (const [key, samples] of this.meterRing.entries()) {
      const meta = this.meterMeta.get(key);
      if (!meta || (meta.kind !== 'ch' && meta.kind !== 'aux')) continue;

      let prePeak = WING_METER_FLOOR_DB;
      let postPeak = WING_METER_FLOOR_DB;
      let matchedAny = false;
      for (let i = 0; i < samples.length; i += 1) {
        const s = samples[i];
        if (s.tsMs >= cutoff && s.seq >= minSeq) {
          matchedAny = true;
          if (s.preFaderDb > prePeak) prePeak = s.preFaderDb;
          if (s.postFaderDb > postPeak) postPeak = s.postFaderDb;
        }
      }
      if (!matchedAny) {
        if (minSeq > 0 || samples.length === 0) continue;
        const latest = samples[samples.length - 1];
        prePeak = latest.preFaderDb;
        postPeak = latest.postFaderDb;
      }

      readings.push({
        kind: meta.kind,
        index: meta.index,
        preFaderDb: roundDb(prePeak),
        postFaderDb: roundDb(postPeak),
      });
    }

    readings.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'ch' ? -1 : 1;
      return a.index - b.index;
    });

    return {
      timestamp: new Date(nowMs).toISOString(),
      readings,
    };
  }

  /**
   * On-demand short-window meter sampler for `/api/v1/meters` and `/mcp`.
   * If meter streaming is already warm with enough fresh samples, returns immediately;
   * otherwise runs a bounded burst of Channel 3 requests and aggregates strictly those fresh frames.
   */
  async sampleMeters(options?: {
    windowMs?: number;
    filter?: (kind: WingMeterSample['kind'], index: number) => boolean;
  }): Promise<{
    timestamp: string;
    windowMs: number;
    sampleCount: number;
    readings: LiveMeterReading[];
  }> {
    const windowMs = Math.max(50, Math.min(2000, options?.windowMs ?? 350));
    if (!this.connected) {
      return {
        timestamp: new Date().toISOString(),
        windowMs,
        sampleCount: 0,
        readings: [],
      };
    }

    const existing = this.getMeterSnapshot({ windowMs, filter: options?.filter });
    if (this.meterStreamingEnabled && existing.sampleCount >= 2 && existing.readings.length > 0) {
      return existing;
    }

    // Collect 3 fresh Channel 3 frames spaced gently across min(windowMs, 300ms)
    const minSeq = this.meterFrameSeq + 1;
    const targetFrames = 3;
    const spacingMs = Math.max(40, Math.min(90, Math.floor(windowMs / targetFrames)));
    let receivedFrames = 0;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        clearInterval(burstTimer);
        this.off('meters', onFrame);
        resolve();
      };

      const onFrame = () => {
        receivedFrames += 1;
        if (receivedFrames >= targetFrames) {
          done();
        }
      };

      this.on('meters', onFrame);
      this.sendMeterRequestNow();
      const burstTimer = setInterval(() => {
        if (!this.connected || receivedFrames >= targetFrames) {
          done();
          return;
        }
        this.sendMeterRequestNow();
      }, spacingMs);
      burstTimer.unref?.();

      const timeoutId = setTimeout(done, Math.min(windowMs + 200, 1200));
      timeoutId.unref?.();
    });

    return this.getMeterSnapshot({
      windowMs,
      filter: options?.filter,
      minSeq: receivedFrames > 0 ? minSeq : 0,
    });
  }

  /**
   * Writes a single verified parameter mutation over Native TCP 2222 Channel 2
   * and immediately requests read-back confirmation.
   */
  setParameter(
    dottedPath: string,
    value: string | number | boolean,
  ): { ok: true; written: number } | { ok: false; error: string } {
    return this.writeParameters([{ path: dottedPath, value }]);
  }

  /**
   * Writes a batch of verified parameter mutations over Native TCP 2222 Channel 2
   * and immediately requests read-back confirmation for each touched path.
   */
  writeParameters(
    writes: Array<{ path: string; value: string | number | boolean }>,
    onAllReadbacksDone?: () => void,
  ): { ok: true; written: number } | { ok: false; error: string } {
    if (!this.allowWrites) {
      return { ok: false, error: 'Client is strictly read-only; console writes are disabled.' };
    }
    if (!this.socket || !this.connected || !this.synced) {
      return { ok: false, error: 'Console is not currently connected and synced.' };
    }
    if (this.tcpLocked) {
      return { ok: false, error: 'Console $syscfg.tcplock is ON; remote writes are blocked by the desk.' };
    }
    if (writes.length === 0) {
      onAllReadbacksDone?.();
      return { ok: true, written: 0 };
    }

    const frames: Buffer[] = [];
    const queued: InFlightAudioRequest[] = [];
    let remainingReadbacks = writes.length;
    const handleOneDone = onAllReadbacksDone
      ? () => {
          remainingReadbacks -= 1;
          if (remainingReadbacks <= 0) {
            onAllReadbacksDone();
          }
        }
      : undefined;

    for (const w of writes) {
      frames.push(encodePathTokens(w.path));
      frames.push(encodeValueToken(w.value));
      // If this leaf's hash was not previously seen during sync (e.g. newly initialized leaf),
      // request its definition first so the subsequent readback hash resolves cleanly.
      if (!this.pathToHash.has(w.path)) {
        frames.push(encodeDefRequest(w.path));
        queued.push({ kind: 'readbackDef', path: w.path });
      }
      // Request readback confirmation so live mirror updates from actual console response
      frames.push(encodeDataRequest(w.path));
      queued.push({ kind: 'readback', path: w.path, onDone: handleOneDone });
    }

    if (this.sendAudioEnginePayload(Buffer.concat(frames))) {
      for (const req of queued) {
        this.inFlightRequests.push(req);
      }
    } else {
      return { ok: false, error: 'Failed to transmit write payload over TCP socket.' };
    }
    return { ok: true, written: writes.length };
  }

  /**
   * Writes a batch of verified parameter mutations and waits briefly for the console's
   * read-back confirmation (0xde) so the local ae_data mirror reflects the confirmed values.
   */
  async writeParametersAndConfirm(
    writes: Array<{ path: string; value: string | number | boolean }>,
    timeoutMs = 500,
  ): Promise<{ ok: true; written: number } | { ok: false; error: string }> {
    if (writes.length === 0) {
      return { ok: true, written: 0 };
    }

    let resolveDone: (() => void) | null = null;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const result = this.writeParameters(writes, () => {
      resolveDone?.();
    });
    if (!result.ok) return result;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(50, timeoutMs));
      timer.unref?.();
      void donePromise.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });

    return result;
  }

  /**
   * Builds a RawWingSnap-compatible JSON string from the live ae_data mirror so the
   * canonical wingSnapParser.ts + merge.ts pipeline can normalize it cleanly.
   */
  toSyntheticSnapJson(): string {
    return JSON.stringify({
      type: 'snapshot.11',
      creator: 'WING Live Bridge',
      creator_vers: this.firmware,
      creator_model: this.consoleModel,
      creator_name: this.consoleName,
      ae_data: this.aeData,
    });
  }

  start(): void {
    this.stopped = false;
    this.connectNow();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
    this.synced = false;
    this.syncPhase = 'idle';
    this.inFlightRequests.length = 0;
    this.inFlightDefCount = 0;
    this.inFlightDataCount = 0;
    this.pendingDefQueue.length = 0;
    this.currentDefBatch = [];
    this.meterRing.clear();
  }

  /**
   * Triggers a fresh read-only sync of all tracked subtrees from the connected desk.
   *
   * Two-phase sync:
   * 1. Pipelined BFS `0xdd` definition walk (works identically on shallow Behringer WING
   *    firmware 3.1 / 3.1.2 and recursive firmware) until all needed leaf hashes are known.
   * 2. `0xdc` subtree data fetch once leaf hashes are registered, ensuring zero dropped
   *    `0xd7 <leafHash>` values.
   */
  requestFullSync(): void {
    if (!this.socket || !this.connected || this.socket.destroyed) return;
    this.syncGeneration += 1;
    this.synced = false;
    this.syncPhase = 'defs';
    this.syncStartedAtMs = Date.now();
    this.syncStats = createEmptySyncStats();
    this.syncDataCountsBySubtree.clear();

    this.inFlightDefCount = 0;
    this.inFlightDataCount = 0;
    this.pendingDefQueue.length = 0;
    this.queuedDefPaths.clear();
    this.exploredContainerPaths.clear();
    this.exploredContainerHashes.clear();
    this.countedDefHashes.clear();
    this.currentDefBatch = [];

    this.defByHash.clear();
    this.hashToPath.clear();
    this.pathToHash.clear();
    this.currentPath = [];
    this.lastAddressUnresolved = false;

    for (const root of DEF_WALK_ROOTS) {
      this.queuedDefPaths.add(root);
      this.pendingDefQueue.push(root);
    }

    this.emit('state', 'syncing');
    this.pumpDefQueue();
  }

  private connectNow(): void {
    if (this.stopped) return;
    this.clearTimers();

    this.tx.reset();
    this.rx.reset();
    this.streamDecoder.reset();
    this.meterDecoder.reset();
    this.currentPath = [];
    this.lastAddressUnresolved = false;
    this.inFlightRequests.length = 0;
    this.inFlightDefCount = 0;
    this.inFlightDataCount = 0;
    this.pendingDefQueue.length = 0;
    this.currentDefBatch = [];
    this.syncPhase = 'idle';
    this.connected = false;
    this.synced = false;
    this.emit('state', 'connecting');

    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;

    socket.on('connect', () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.startKeepalive();
      this.requestFullSync();
    });

    socket.on('data', (chunk: Buffer) => {
      const ch2Bytes: number[] = [];
      const ch3Bytes: number[] = [];
      this.rx.decode(chunk, (chId, byte) => {
        if (chId === WING_CH_AUDIO_ENGINE) {
          ch2Bytes.push(byte);
        } else if (chId === WING_CH_METERS) {
          ch3Bytes.push(byte);
        }
      });
      if (ch2Bytes.length > 0) {
        const tokens = this.streamDecoder.push(Uint8Array.from(ch2Bytes));
        this.handleTokens(tokens);
      }
      if (ch3Bytes.length > 0) {
        const frames = this.meterDecoder.push(Uint8Array.from(ch3Bytes));
        for (const frame of frames) {
          this.handleMeterFrame(frame);
        }
      }
    });

    socket.on('error', (err: Error) => {
      this.emit('error', err);
    });

    socket.on('close', () => {
      this.connected = false;
      this.synced = false;
      this.syncPhase = 'idle';
      this.inFlightRequests.length = 0;
      this.inFlightDefCount = 0;
      this.inFlightDataCount = 0;
      this.pendingDefQueue.length = 0;
      this.currentDefBatch = [];
      this.clearTimers();
      this.socket = null;
      if (!this.stopped) {
        this.emit('state', 'disconnected');
        this.scheduleReconnect();
      }
    });
  }

  private sendAudioEnginePayload(payload: Buffer): boolean {
    if (!this.socket || this.socket.destroyed) return false;
    const wire = this.tx.encode(WING_CH_AUDIO_ENGINE, payload);
    this.socket.write(wire);
    return true;
  }

  private ensureMeterPollTimer(): void {
    if (!this.meterStreamingEnabled) return;
    if (this.meterPollTimer) {
      clearInterval(this.meterPollTimer);
      this.meterPollTimer = null;
    }
    this.meterPollTimer = setInterval(() => {
      if (!this.connected || !this.synced || !this.meterStreamingEnabled) return;
      this.sendMeterRequestNow();
    }, this.meterIntervalMs);
    this.meterPollTimer.unref?.();
  }

  private handleMeterFrame(frame: WingMeterResponseFrame): void {
    const nowMs = Date.now();
    const cutoff = nowMs - this.meterRetentionMs;
    const frameSeq = ++this.meterFrameSeq;

    for (const sample of frame.samples) {
      const key = `${sample.kind}:${sample.index}`;
      if (!this.meterMeta.has(key)) {
        this.meterMeta.set(key, { kind: sample.kind, index: sample.index });
      }
      let ring = this.meterRing.get(key);
      if (!ring) {
        ring = [];
        this.meterRing.set(key, ring);
      }
      ring.push({
        tsMs: nowMs,
        seq: frameSeq,
        inputDb: sample.inputDb,
        preFaderDb: sample.preFaderDb,
        postFaderDb: sample.postFaderDb,
      });
      // Trim stale samples outside retention window and cap ring size
      while (ring.length > MAX_RING_SAMPLES_PER_KEY || (ring.length > 1 && ring[0].tsMs < cutoff)) {
        ring.shift();
      }
    }

    this.emit('meters', frame);
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      if (!this.socket || !this.connected || this.socket.destroyed) return;
      // Read-only heartbeat keeps the 10-second WING TCP session alive and refreshes tcplock
      if (this.sendAudioEnginePayload(encodeDataRequest('$syscfg.tcplock'))) {
        this.inFlightRequests.push({ kind: 'keepalive', path: '$syscfg.tcplock' });
      }
    }, this.keepaliveIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(
      this.maxReconnectMs,
      this.reconnectBaseMs * Math.pow(2, Math.min(this.reconnectAttempts, 4)),
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.connectNow();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.snapshotDebounceTimer) {
      clearTimeout(this.snapshotDebounceTimer);
      this.snapshotDebounceTimer = null;
    }
    if (this.meterPollTimer) {
      clearInterval(this.meterPollTimer);
      this.meterPollTimer = null;
    }
  }

  private pumpDefQueue(): void {
    if (this.syncPhase !== 'defs' || !this.socket || !this.connected || this.socket.destroyed) {
      return;
    }

    const frames: Buffer[] = [];
    const sentPaths: string[] = [];

    while (
      this.pendingDefQueue.length > 0 &&
      this.inFlightDefCount < this.defWalkConcurrency
    ) {
      if (this.syncStats.defRequestsSent >= this.maxDefRequests) {
        this.syncStats.defWalkTruncated = true;
        this.pendingDefQueue.length = 0;
        break;
      }
      const nextPath = this.pendingDefQueue.shift()!;
      frames.push(encodeDefRequest(nextPath));
      sentPaths.push(nextPath);
      this.inFlightDefCount += 1;
      this.syncStats.defRequestsSent += 1;
    }

    if (frames.length > 0) {
      if (this.sendAudioEnginePayload(Buffer.concat(frames))) {
        for (const p of sentPaths) {
          this.inFlightRequests.push({
            kind: 'def',
            path: p,
            syncId: this.syncGeneration,
          });
        }
      } else {
        this.inFlightDefCount = Math.max(0, this.inFlightDefCount - sentPaths.length);
        return;
      }
    }

    if (this.pendingDefQueue.length === 0 && this.inFlightDefCount === 0) {
      this.startDataSyncPhase();
    }
  }

  private startDataSyncPhase(): void {
    if (this.syncPhase !== 'defs' || !this.socket || !this.connected || this.socket.destroyed) {
      return;
    }
    this.syncPhase = 'data';

    const frames: Buffer[] = [];
    for (const subtree of TRACKED_WING_SUBTREES) {
      frames.push(encodeDataRequest(subtree));
    }

    if (frames.length === 0) {
      this.finishSync();
      return;
    }

    if (this.sendAudioEnginePayload(Buffer.concat(frames))) {
      for (const subtree of TRACKED_WING_SUBTREES) {
        this.inFlightRequests.push({
          kind: 'data',
          path: subtree,
          syncId: this.syncGeneration,
        });
        this.inFlightDataCount += 1;
        this.syncStats.dataRequestsSent += 1;
      }
    }
  }

  private finishSync(): void {
    if (this.syncPhase !== 'data') return;
    this.syncStats.durationMs = Math.max(0, Date.now() - this.syncStartedAtMs);

    const matched = this.syncStats.matchedDataValues;
    const unmatched = this.syncStats.unmatchedDataValues;
    const totalSyncValues = matched + unmatched;

    const ioInCounts = this.syncDataCountsBySubtree.get('io.in');
    const ioOutCounts = this.syncDataCountsBySubtree.get('io.out');
    const ioInMostlyUnmatched =
      ioInCounts !== undefined &&
      ioInCounts.matched + ioInCounts.unmatched > 0 &&
      ioInCounts.unmatched > ioInCounts.matched;
    const ioOutMostlyUnmatched =
      ioOutCounts !== undefined &&
      ioOutCounts.matched + ioOutCounts.unmatched > 0 &&
      ioOutCounts.unmatched > ioOutCounts.matched;
    const unprunedMostlyUnmatched =
      this.syncStats.prunedContainers === 0 &&
      totalSyncValues > 0 &&
      unmatched > matched;
    const almostAllUnmatched =
      totalSyncValues > 0 &&
      (matched === 0 || (totalSyncValues >= 10 && matched / totalSyncValues < 0.15));

    if (
      almostAllUnmatched ||
      unprunedMostlyUnmatched ||
      ioInMostlyUnmatched ||
      ioOutMostlyUnmatched
    ) {
      this.syncPhase = 'error';
      this.synced = false;
      this.emit('state', 'error');
      this.emit(
        'error',
        new Error(
          `WING sync failed: ${unmatched} of ${totalSyncValues} incoming data values had unknown node hashes (matched=${matched}, defReqs=${this.syncStats.defRequestsSent}, containers=${this.syncStats.containerDefsResolved}, leaves=${this.syncStats.leafDefsResolved}, mode=${this.syncStats.defModeObserved}).`,
        ),
      );
      return;
    }

    this.syncPhase = 'live';
    this.synced = true;
    this.emit('state', 'live');
    this.emit('snapshot', this.toSyntheticSnapJson());
    if (this.meterStreamingEnabled) {
      this.ensureMeterPollTimer();
      this.sendMeterRequestNow();
    }
  }

  private recordSubtreeDataCount(subtree: string, matched: boolean): void {
    let counts = this.syncDataCountsBySubtree.get(subtree);
    if (!counts) {
      counts = { matched: 0, unmatched: 0 };
      this.syncDataCountsBySubtree.set(subtree, counts);
    }
    if (matched) {
      counts.matched += 1;
    } else {
      counts.unmatched += 1;
    }
  }

  private handleTokens(tokens: WingStreamToken[]): void {
    let mutatedLive = false;

    for (const tok of tokens) {
      switch (tok.kind) {
        case 'root':
          this.currentPath = [];
          this.lastAddressUnresolved = false;
          break;
        case 'up':
          if (this.currentPath.length > 0) this.currentPath.pop();
          this.lastAddressUnresolved = false;
          break;
        case 'nodeName':
          this.currentPath.push(tok.name);
          this.lastAddressUnresolved = false;
          break;
        case 'nodeIndex':
          this.currentPath.push(String(tok.index));
          this.lastAddressUnresolved = false;
          break;
        case 'nodeHash': {
          const resolved = this.resolvePathFromHash(tok.hash);
          if (resolved) {
            this.currentPath = resolved.split('.');
            this.lastAddressUnresolved = false;
          } else {
            this.currentPath = [];
            this.lastAddressUnresolved = true;
          }
          break;
        }
        case 'nodeDef': {
          const head = this.inFlightRequests[0];
          if (head && (head.kind === 'def' || head.kind === 'readbackDef')) {
            this.currentDefBatch.push(tok.def);
          } else {
            this.registerNodeDef(tok.def);
          }
          break;
        }
        case 'endReq': {
          this.currentPath = [];
          this.lastAddressUnresolved = false;
          const completed = this.inFlightRequests.shift();
          if (!completed) break;

          if (completed.kind === 'def') {
            const batch = this.currentDefBatch;
            this.currentDefBatch = [];
            if (completed.syncId === this.syncGeneration) {
              this.inFlightDefCount = Math.max(0, this.inFlightDefCount - 1);
              this.syncStats.defResponsesReceived += 1;
              this.processDefBatch(completed.path, batch);
              this.pumpDefQueue();
            }
          } else if (completed.kind === 'readbackDef') {
            const batch = this.currentDefBatch;
            this.currentDefBatch = [];
            for (const def of batch) {
              this.defByHash.set(def.hash, def);
              if (batch.length === 1 && def.type !== 'node') {
                this.bindHashPath(def.hash, completed.path);
              } else {
                this.registerNodeDef(def);
              }
            }
          } else if (completed.kind === 'data') {
            if (completed.syncId === this.syncGeneration) {
              this.inFlightDataCount = Math.max(0, this.inFlightDataCount - 1);
              this.syncStats.dataResponsesReceived += 1;
              if (this.syncPhase === 'data' && this.inFlightDataCount === 0) {
                this.finishSync();
              }
            }
          } else if (completed.kind === 'readback') {
            completed.onDone?.();
          }
          break;
        }
        case 'int':
        case 'float':
        case 'rawFloat':
        case 'string': {
          const head = this.inFlightRequests[0];
          const isSyncData =
            this.syncPhase === 'data' &&
            head?.kind === 'data' &&
            head.syncId === this.syncGeneration;

          if (this.currentPath.length === 0) {
            if (isSyncData && this.lastAddressUnresolved) {
              this.syncStats.unmatchedDataValues += 1;
              this.recordSubtreeDataCount(head.path, false);
            }
            break;
          }

          if (isSyncData) {
            this.syncStats.matchedDataValues += 1;
            this.recordSubtreeDataCount(head.path, true);
          }

          const dottedPath = this.currentPath.join('.');
          const value = coerceLeafValue(dottedPath, tok.value);
          const changed = this.applyIncomingValue(dottedPath, value);
          if (changed && this.synced) {
            mutatedLive = true;
          }
          break;
        }
        default:
          break;
      }
    }

    if (mutatedLive) {
      this.scheduleDebouncedSnapshot();
    }
  }

  private bindHashPath(hash: number, dottedPath: string): void {
    if (hash === 0 || !dottedPath) return;
    this.hashToPath.set(hash, dottedPath);
    this.pathToHash.set(dottedPath, hash);
  }

  private processDefBatch(reqPath: string, batch: WingNodeDefinition[]): void {
    this.exploredContainerPaths.add(reqPath);
    const existingReqHash = this.pathToHash.get(reqPath);
    if (existingReqHash !== undefined) {
      this.exploredContainerHashes.add(existingReqHash);
    }

    if (batch.length === 0) return;

    const batchByHash = new Map<number, WingNodeDefinition>();
    const parentsWithChildrenInBatch = new Set<number>();
    for (const def of batch) {
      this.defByHash.set(def.hash, def);
      batchByHash.set(def.hash, def);
      if (def.parentHash !== 0) {
        parentsWithChildrenInBatch.add(def.parentHash);
      }
    }

    // Anchor unknown parentHash(es) to reqPath when firmware omits ancestors (shallow 0xdd mode).
    const unanchoredDefs = batch.filter(
      (d) =>
        d.parentHash !== 0 &&
        !this.resolvePathFromHash(d.parentHash) &&
        (!batchByHash.has(d.parentHash) || d.parentHash === d.hash),
    );

    if (unanchoredDefs.length > 0) {
      const reqParts = reqPath.split('.').filter(Boolean);
      const reqLastSeg = reqParts[reqParts.length - 1] ?? '';
      const reqParentPath = reqParts.length > 1 ? reqParts.slice(0, -1).join('.') : '';

      // Firmware returned reqPath's own container def + its children without ancestors.
      const selfContainerCandidate =
        unanchoredDefs.length === 1 &&
        parentsWithChildrenInBatch.has(unanchoredDefs[0].hash) &&
        getDefSegment(unanchoredDefs[0]) === reqLastSeg
          ? unanchoredDefs[0]
          : undefined;

      // Firmware returned a single leaf's own def in response to a direct leaf def request.
      const singleLeafSelfCandidate =
        !selfContainerCandidate &&
        batch.length === 1 &&
        unanchoredDefs.length === 1 &&
        unanchoredDefs[0].type !== 'node' &&
        getDefSegment(unanchoredDefs[0]) === reqLastSeg
          ? unanchoredDefs[0]
          : undefined;

      if (selfContainerCandidate) {
        this.bindHashPath(selfContainerCandidate.hash, reqPath);
        if (reqParentPath) {
          this.bindHashPath(selfContainerCandidate.parentHash, reqParentPath);
        }
      } else if (singleLeafSelfCandidate) {
        this.bindHashPath(singleLeafSelfCandidate.hash, reqPath);
        if (reqParentPath) {
          this.bindHashPath(singleLeafSelfCandidate.parentHash, reqParentPath);
        }
      } else {
        // Shallow Behringer WING firmware 3.1 / 3.1.2: immediate children share parentHash = hash(reqPath).
        this.bindHashPath(unanchoredDefs[0].parentHash, reqPath);
      }
    }

    const reqHash = this.pathToHash.get(reqPath);
    if (reqHash !== undefined) {
      this.exploredContainerHashes.add(reqHash);
    }

    const resolvedEntries: Array<{ def: WingNodeDefinition; path: string }> = [];
    let sawDeepDescendant = false;

    for (const def of batch) {
      const fullPath = this.registerNodeDef(def);
      if (!fullPath) continue;
      resolvedEntries.push({ def, path: fullPath });
      if (!this.countedDefHashes.has(def.hash)) {
        this.countedDefHashes.add(def.hash);
        if (def.type === 'node') {
          this.syncStats.containerDefsResolved += 1;
        } else {
          this.syncStats.leafDefsResolved += 1;
        }
      }
      if (
        fullPath.startsWith(`${reqPath}.`) &&
        fullPath.slice(reqPath.length + 1).includes('.')
      ) {
        sawDeepDescendant = true;
      }
    }

    if (sawDeepDescendant) {
      this.syncStats.defModeObserved = 'recursive';
    } else if (resolvedEntries.length > 0 && this.syncStats.defModeObserved === 'unknown') {
      this.syncStats.defModeObserved = 'shallow';
    }

    for (const { def, path: fullPath } of resolvedEntries) {
      if (def.type !== 'node') continue;

      // Already expanded within this batch (recursive firmware) — do not re-request.
      if (parentsWithChildrenInBatch.has(def.hash)) {
        this.exploredContainerHashes.add(def.hash);
        this.exploredContainerPaths.add(fullPath);
        continue;
      }

      // Only recurse strictly inside the requested subtree (skip ancestors).
      if (!fullPath.startsWith(`${reqPath}.`)) {
        continue;
      }

      // Recursive responses already delivered all descendants; skip empty leaf-less containers.
      if (sawDeepDescendant) {
        this.exploredContainerHashes.add(def.hash);
        this.exploredContainerPaths.add(fullPath);
        continue;
      }

      if (
        this.exploredContainerHashes.has(def.hash) ||
        this.exploredContainerPaths.has(fullPath) ||
        this.queuedDefPaths.has(fullPath)
      ) {
        continue;
      }

      const depth = fullPath.split('.').length;
      if (depth > this.maxDefDepth) {
        this.syncStats.prunedContainers += 1;
        continue;
      }

      if (this.pruneUnusedContainers && !shouldWalkContainerPath(fullPath)) {
        this.syncStats.prunedContainers += 1;
        continue;
      }

      this.queuedDefPaths.add(fullPath);
      this.pendingDefQueue.push(fullPath);
    }
  }

  private registerNodeDef(def: WingNodeDefinition): string | undefined {
    this.defByHash.set(def.hash, def);
    const alreadyKnown = this.hashToPath.get(def.hash);
    if (alreadyKnown) return alreadyKnown;

    const segment = getDefSegment(def);
    if (!segment) return undefined;

    if (def.parentHash === 0) {
      this.bindHashPath(def.hash, segment);
      return segment;
    }

    const parentPath = this.resolvePathFromHash(def.parentHash);
    if (parentPath) {
      const full = `${parentPath}.${segment}`;
      this.bindHashPath(def.hash, full);
      return full;
    }
    return undefined;
  }

  private resolvePathFromHash(hash: number): string | undefined {
    const cached = this.hashToPath.get(hash);
    if (cached) return cached;

    const chain: string[] = [];
    let curHash = hash;
    const visited = new Set<number>();
    while (curHash !== 0 && !visited.has(curHash)) {
      visited.add(curHash);
      const cachedAncestor = this.hashToPath.get(curHash);
      if (cachedAncestor) {
        chain.unshift(cachedAncestor);
        const full = chain.join('.');
        this.bindHashPath(hash, full);
        return full;
      }
      const def = this.defByHash.get(curHash);
      if (!def) return undefined;
      const seg = getDefSegment(def);
      if (seg) chain.unshift(seg);
      curHash = def.parentHash;
    }

    if (curHash !== 0 || chain.length === 0) return undefined;
    const full = chain.join('.');
    this.bindHashPath(hash, full);
    return full;
  }

  private applyIncomingValue(dottedPath: string, value: WingPrimitive): boolean {
    if (dottedPath === '$syscfg.tcplock') {
      const nextLocked = Boolean(value);
      const changed = nextLocked !== this.tcpLocked;
      this.tcpLocked = nextLocked;
      if (changed) {
        this.emit('tcplock', nextLocked);
      }
      return false;
    }

    // Track ae_data paths relevant to RigDocument + live diagnostics (DCA/Mute Groups)
    const rootKey = dottedPath.split('.')[0];
    if (!['io', 'ch', 'aux', 'bus', 'main', 'mtx', 'dca', 'mgrp', 'cfg'].includes(rootKey)) {
      return false;
    }

    const prev = setNestedValue(this.aeData, dottedPath, value);
    if (prev === value) return false;

    if (this.synced) {
      const event: WingParamChange = {
        path: dottedPath,
        previousValue: prev,
        value,
        timestamp: new Date().toISOString(),
      };
      this.emit('change', event);
    }
    return true;
  }

  private scheduleDebouncedSnapshot(): void {
    if (this.snapshotDebounceTimer) {
      clearTimeout(this.snapshotDebounceTimer);
    }
    this.snapshotDebounceTimer = setTimeout(() => {
      this.snapshotDebounceTimer = null;
      this.emit('snapshot', this.toSyntheticSnapJson());
    }, this.snapshotDebounceMs);
    this.snapshotDebounceTimer.unref?.();
  }
}

/**
 * Strictly read-only variant used by wing-probe and --read-only bridge mode.
 */
export class WingTcpReadOnlyClient extends WingTcpClient {
  constructor(options: Omit<WingTcpClientOptions, 'allowWrites'>) {
    super({ ...options, allowWrites: false });
  }
}

