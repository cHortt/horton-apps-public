import net from 'node:net';
import { EventEmitter } from 'node:events';
import type { LiveMeterReading, LiveMeterStageReading } from '../../src/schema/live';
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

const BOOLEAN_LEAF_KEYS = new Set(['vph', 'pol', 'mute', 'clink', 'on', 'busmono', 'tcplock', 'lc', 'inv']);
const MAX_RING_SAMPLES_PER_KEY = 48;

interface TimedMeterSample {
  tsMs: number;
  seq: number;
  inputDb: number;
  preFaderDb: number;
  postFaderDb: number;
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

  private pendingSyncEndMarkers = 0;
  private currentPath: string[] = [];
  private readonly defByHash = new Map<number, WingNodeDefinition>();
  private readonly hashToPath = new Map<number, string>();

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
   * Writes a batch of verified parameter mutations over Native TCP 2222 Channel 2
   * and immediately requests read-back confirmation for each touched path.
   */
  writeParameters(
    writes: Array<{ path: string; value: string | number | boolean }>,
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
      return { ok: true, written: 0 };
    }

    const frames: Buffer[] = [];
    for (const w of writes) {
      frames.push(encodePathTokens(w.path));
      frames.push(encodeValueToken(w.value));
      // Request readback confirmation so live mirror updates from actual console response
      frames.push(encodeDataRequest(w.path));
    }

    this.sendAudioEnginePayload(Buffer.concat(frames));
    return { ok: true, written: writes.length };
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
    this.meterRing.clear();
  }

  /**
   * Triggers a fresh read-only sync of all tracked subtrees from the connected desk.
   */
  requestFullSync(): void {
    if (!this.socket || !this.connected) return;
    this.synced = false;
    this.emit('state', 'syncing');

    // Request node definitions first so hashes are resolved, then subtree values.
    const frames: Buffer[] = [];
    this.pendingSyncEndMarkers = TRACKED_WING_SUBTREES.length * 2;
    for (const subtree of TRACKED_WING_SUBTREES) {
      frames.push(encodeDefRequest(subtree));
    }
    for (const subtree of TRACKED_WING_SUBTREES) {
      frames.push(encodeDataRequest(subtree));
    }
    this.sendAudioEnginePayload(Buffer.concat(frames));
  }

  private connectNow(): void {
    if (this.stopped) return;
    this.clearTimers();

    this.tx.reset();
    this.rx.reset();
    this.streamDecoder.reset();
    this.meterDecoder.reset();
    this.currentPath = [];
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
      this.clearTimers();
      this.socket = null;
      if (!this.stopped) {
        this.emit('state', 'disconnected');
        this.scheduleReconnect();
      }
    });
  }

  private sendAudioEnginePayload(payload: Buffer): void {
    if (!this.socket || this.socket.destroyed) return;
    const wire = this.tx.encode(WING_CH_AUDIO_ENGINE, payload);
    this.socket.write(wire);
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
      if (!this.socket || !this.connected) return;
      // Read-only heartbeat keeps the 10-second WING TCP session alive and refreshes tcplock
      this.sendAudioEnginePayload(encodeDataRequest('$syscfg.tcplock'));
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

  private handleTokens(tokens: WingStreamToken[]): void {
    let mutatedLive = false;

    for (const tok of tokens) {
      switch (tok.kind) {
        case 'root':
          this.currentPath = [];
          break;
        case 'up':
          if (this.currentPath.length > 0) this.currentPath.pop();
          break;
        case 'nodeName':
          this.currentPath.push(tok.name);
          break;
        case 'nodeIndex':
          this.currentPath.push(String(tok.index));
          break;
        case 'nodeHash': {
          const resolved = this.resolvePathFromHash(tok.hash);
          if (resolved) {
            this.currentPath = resolved.split('.');
          } else {
            this.currentPath = [];
          }
          break;
        }
        case 'nodeDef':
          this.registerNodeDef(tok.def);
          break;
        case 'endReq':
          if (this.pendingSyncEndMarkers > 0) {
            this.pendingSyncEndMarkers -= 1;
            if (this.pendingSyncEndMarkers === 0) {
              this.synced = true;
              this.emit('state', 'live');
              this.emit('snapshot', this.toSyntheticSnapJson());
              if (this.meterStreamingEnabled) {
                this.ensureMeterPollTimer();
                this.sendMeterRequestNow();
              }
            }
          }
          break;
        case 'int':
        case 'float':
        case 'rawFloat':
        case 'string': {
          if (this.currentPath.length === 0) break;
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

  private registerNodeDef(def: WingNodeDefinition): void {
    this.defByHash.set(def.hash, def);
    // Reconstruct dotted path via parent chain if known
    const segment = def.name || (def.index > 0 ? String(def.index) : '');
    if (!segment) return;

    if (def.parentHash === 0) {
      this.hashToPath.set(def.hash, segment);
      return;
    }

    const parentPath = this.resolvePathFromHash(def.parentHash);
    if (parentPath) {
      this.hashToPath.set(def.hash, `${parentPath}.${segment}`);
    }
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
        this.hashToPath.set(hash, full);
        return full;
      }
      const def = this.defByHash.get(curHash);
      if (!def) return undefined;
      const seg = def.name || (def.index > 0 ? String(def.index) : '');
      if (seg) chain.unshift(seg);
      curHash = def.parentHash;
    }

    if (chain.length === 0) return undefined;
    const full = chain.join('.');
    this.hashToPath.set(hash, full);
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

