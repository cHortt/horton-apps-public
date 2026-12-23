import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BridgeAuditEntry,
  BridgeClientMessage,
  BridgeControlMode,
  BridgeControlModeInfo,
  BridgeServerMessage,
  ConsoleBinding,
  LiveArmSessionStatus,
  LiveBridgeHealth,
  LiveChangeEvent,
  LiveConsoleMeters,
  LiveMeterReading,
  LivePushConfirmations,
  LivePushPreview,
  LiveRollbackRecord,
  WingPrimitiveValue,
} from '../schema/live';
import type { StagedPatchEntry } from '../schema/patch';
import type { RigDocument } from '../schema/rig';

export const STORAGE_KEY_BRIDGE_URL = 'wing-rig:bridge-url:v1';

export type LiveConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export type ConsoleMetersMap = Record<string, Record<string, LiveMeterReading>>;

const DEFAULT_SESSION: LiveArmSessionStatus = {
  armed: false,
  pinConfigured: false,
  readOnlyEnforced: false,
};

/**
 * Pure helper: prepends an incoming BridgeAuditEntry (deduping by id) and links
 * `undoneBy` on the reverted entry when `incoming.revertsRollbackId` is set.
 */
export function mergeAuditEntry(
  prev: BridgeAuditEntry[],
  incoming: BridgeAuditEntry,
  maxEntries = 100,
): BridgeAuditEntry[] {
  const updated = prev
    .filter((item) => item.id !== incoming.id)
    .map((item) => {
      if (
        incoming.revertsRollbackId &&
        item.rollbackId === incoming.revertsRollbackId &&
        !item.undoneBy
      ) {
        return { ...item, undoneBy: incoming.rollbackId };
      }
      return item;
    });
  return [incoming, ...updated].slice(0, Math.max(1, maxEntries));
}

/**
 * Pure helper: determines whether a booth UI mode transition is allowed directly
 * (1-click emergency kill-switch drop) or requires PIN arming first.
 */
export function evaluateBoothModeTransition(
  currentMode: BridgeControlMode,
  targetMode: BridgeControlMode,
  isPinArmed: boolean,
  readOnlyEnforced: boolean,
): { allowed: boolean; needsPin: boolean; reason?: string } {
  if (readOnlyEnforced) {
    return {
      allowed: false,
      needsPin: false,
      reason: 'Bridge is hard-locked to Read-Only (--read-only CLI flag).',
    };
  }
  if (currentMode === targetMode) {
    return { allowed: true, needsPin: false };
  }
  const requiresPin =
    targetMode === 'rehearsal' ||
    (currentMode === 'service-lock' && targetMode !== 'service-lock');
  if (requiresPin && !isPinArmed) {
    return {
      allowed: false,
      needsPin: true,
      reason:
        currentMode === 'service-lock'
          ? 'Enter bridge PIN to unlock Service Lock.'
          : 'Enter bridge PIN to enable Rehearsal mode.',
    };
  }
  return { allowed: true, needsPin: false };
}

/**
 * Formats an audit entry ISO timestamp as a concise relative string ("just now", "2m ago", or local time).
 */
export function formatRelativeAuditTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

/**
 * Maps a dBFS meter reading (-60..0 dBFS) onto a 0..100 bar percentage for UI rendering.
 */
export function meterDbToPercent(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  if (db >= 0) return 100;
  // Slightly expanded upper range so -24..-6 dBFS reads clearly like hardware LED ladders
  const normalized = (db + 60) / 60;
  return Math.round(Math.pow(normalized, 1.35) * 1000) / 10;
}

/**
 * Formats a dBFS reading cleanly for compact monospace strip readouts.
 */
export function formatMeterDb(db: number): string {
  if (!Number.isFinite(db) || db <= -60) return '-∞';
  if (db >= -0.05) return '0.0';
  return `${db.toFixed(db > -10 ? 1 : 0)}`;
}

/**
 * Merges incoming console meter frames into a fast O(1) lookup map keyed by
 * `consoleNodeId -> "${kind}:${index}"`.
 */
export function applyIncomingMeterFrame(
  prev: ConsoleMetersMap,
  consoles: LiveConsoleMeters[],
): ConsoleMetersMap {
  if (consoles.length === 0) return prev;
  const next: ConsoleMetersMap = { ...prev };
  for (const cm of consoles) {
    const byKey: Record<string, LiveMeterReading> = {};
    for (const r of cm.readings) {
      byKey[`${r.kind}:${r.index}`] = r;
    }
    next[cm.consoleNodeId] = byKey;
  }
  return next;
}

/**
 * Returns true only for loopback or private LAN hostnames where wing-bridge
 * may be serving the app directly. Guarantees zero automatic network calls
 * when hosted publicly on GitHub Pages (chortt.github.io).
 */
export function isLocalLanHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) {
    return true;
  }
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m172) {
    const second = Number.parseInt(m172[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function buildDefaultBridgeWsUrl(loc?: {
  protocol: string;
  host: string;
  hostname: string;
}): string {
  if (!loc) return 'ws://localhost:8765/ws';
  if (isLocalLanHostname(loc.hostname)) {
    const wsProto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${loc.host}/ws`;
  }
  return 'ws://localhost:8765/ws';
}

export function normalizeBridgeWsUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return 'ws://localhost:8765/ws';
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return trimmed.endsWith('/ws') ? trimmed : `${trimmed.replace(/\/+$/, '')}/ws`;
  }
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const u = new URL(trimmed);
    const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    const basePath = u.pathname === '/' ? '/ws' : u.pathname;
    return `${proto}//${u.host}${basePath}`;
  }
  return `ws://${trimmed.replace(/\/+$/, '')}/ws`;
}

function readSavedBridgeUrl(): string {
  if (typeof window === 'undefined') return 'ws://localhost:8765/ws';
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY_BRIDGE_URL);
    if (saved && saved.trim()) return saved.trim();
  } catch {
    // Ignore storage access errors
  }
  return buildDefaultBridgeWsUrl(window.location);
}

function writeSavedBridgeUrl(url: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY_BRIDGE_URL, url);
  } catch {
    // Ignore storage access errors
  }
}

export interface LivePushExecutionResult {
  ok: boolean;
  error?: string;
  pushedConsoleIds?: string[];
  totalWrites?: number;
  rollback?: LiveRollbackRecord;
}

export interface LiveRollbackExecutionResult {
  ok: boolean;
  error?: string;
  rollbackId: string;
  restoredWrites?: number;
}

export interface LiveModeChangeResult {
  ok: boolean;
  error?: string;
  controlMode?: BridgeControlModeInfo;
}

export interface LiveUndoAuditResult {
  ok: boolean;
  error?: string;
  rollbackId?: string;
  revertedRollbackId: string;
  restoredWrites?: number;
  auditEntry?: BridgeAuditEntry;
}

export interface UseLiveBridgeOptions {
  /** Disabled completely when viewing an embedded/locked read-only share link */
  disabled?: boolean;
  onReceiveRig: (rig: RigDocument, source: 'live-console' | 'layer2-edit' | 'initial') => void;
}

export interface LiveBridgeController {
  connectionState: LiveConnectionState;
  bridgeUrl: string;
  setBridgeUrl: (url: string) => void;
  health: LiveBridgeHealth | null;
  controlMode: BridgeControlMode;
  controlModeInfo: BridgeControlModeInfo | null;
  session: LiveArmSessionStatus;
  armMessage: string | null;
  recentChanges: LiveChangeEvent[];
  auditEntries: BridgeAuditEntry[];
  metersByConsole: ConsoleMetersMap;
  metersSubscribed: boolean;
  lastError: string | null;
  connect: (urlOverride?: string) => void;
  disconnect: () => void;
  discover: () => void;
  syncNow: (consoleNodeId?: string) => void;
  subscribeMeters: (intervalMs?: number) => void;
  unsubscribeMeters: () => void;
  bindConsole: (binding: ConsoleBinding) => void;
  unbindConsole: (consoleNodeId: string) => void;
  publishLayer2Rig: (rig: RigDocument) => void;
  setupPin: (newPin: string, currentPin?: string) => void;
  armSession: (pin: string) => void;
  disarmSession: () => void;
  setControlMode: (
    mode: BridgeControlMode,
    options?: { reason?: string; pin?: string },
  ) => Promise<LiveModeChangeResult>;
  refreshAuditHistory: (limit?: number) => void;
  undoAuditAction: (rollbackId: string, reason?: string) => Promise<LiveUndoAuditResult>;
  previewPush: (
    entries: StagedPatchEntry[],
    headampOwnerConsoleId?: string,
    expectedValues?: Record<string, Record<string, WingPrimitiveValue>>,
  ) => Promise<LivePushPreview>;
  executePush: (
    entries: StagedPatchEntry[],
    confirmations: LivePushConfirmations,
    headampOwnerConsoleId?: string,
    expectedValues?: Record<string, Record<string, WingPrimitiveValue>>,
  ) => Promise<LivePushExecutionResult>;
  rollbackPush: (rollbackId: string) => Promise<LiveRollbackExecutionResult>;
  simulateMutation: (consoleNodeId: string, path: string, value: string | number | boolean) => void;
}

export function useLiveBridge({
  disabled = false,
  onReceiveRig,
}: UseLiveBridgeOptions): LiveBridgeController {
  const [bridgeUrl, setBridgeUrlState] = useState<string>(readSavedBridgeUrl);
  const [connectionState, setConnectionState] = useState<LiveConnectionState>('disconnected');
  const [health, setHealth] = useState<LiveBridgeHealth | null>(null);
  const [controlMode, setControlModeState] = useState<BridgeControlMode>('read-only');
  const [controlModeInfo, setControlModeInfo] = useState<BridgeControlModeInfo | null>(null);
  const [session, setSession] = useState<LiveArmSessionStatus>(DEFAULT_SESSION);
  const [armMessage, setArmMessage] = useState<string | null>(null);
  const [recentChanges, setRecentChanges] = useState<LiveChangeEvent[]>([]);
  const [auditEntries, setAuditEntries] = useState<BridgeAuditEntry[]>([]);
  const [metersByConsole, setMetersByConsole] = useState<ConsoleMetersMap>({});
  const [metersSubscribed, setMetersSubscribed] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shouldReconnectRef = useRef(false);
  const wantMetersRef = useRef(false);
  const meterIntervalRef = useRef<number | undefined>(undefined);
  const activeUrlRef = useRef(bridgeUrl);
  const onReceiveRigRef = useRef(onReceiveRig);
  const reqSeqRef = useRef(1);

  const pendingPreviewRef = useRef<Map<string, (preview: LivePushPreview) => void>>(new Map());
  const pendingPushRef = useRef<Map<string, (res: LivePushExecutionResult) => void>>(new Map());
  const pendingRollbackRef = useRef<Map<string, (res: LiveRollbackExecutionResult) => void>>(
    new Map(),
  );
  const pendingModeRef = useRef<Map<string, (res: LiveModeChangeResult) => void>>(new Map());
  const pendingUndoRef = useRef<Map<string, (res: LiveUndoAuditResult) => void>>(new Map());

  useEffect(() => {
    onReceiveRigRef.current = onReceiveRig;
  }, [onReceiveRig]);

  const setBridgeUrl = useCallback((next: string) => {
    setBridgeUrlState(next);
    activeUrlRef.current = next;
    writeSavedBridgeUrl(next);
  }, []);

  const clearReconnectTimer = () => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  };

  const sendMessage = useCallback((msg: BridgeClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }, []);

  const disconnect = useCallback(() => {
    shouldReconnectRef.current = false;
    wantMetersRef.current = false;
    clearReconnectTimer();
    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'unsubscribe_meters' } satisfies BridgeClientMessage));
        }
        wsRef.current.close(1000, 'User disconnected');
      } catch {
        // Ignore close errors
      }
      wsRef.current = null;
    }
    setConnectionState('disconnected');
    setHealth(null);
    setControlModeState('read-only');
    setControlModeInfo(null);
    setSession(DEFAULT_SESSION);
    setArmMessage(null);
    setAuditEntries([]);
    setMetersByConsole({});
    setMetersSubscribed(false);
    setLastError(null);
  }, []);

  const openSocket = useCallback((targetUrl: string) => {
    clearReconnectTimer();
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onmessage = null;
      try {
        wsRef.current.close();
      } catch {
        // Ignore
      }
      wsRef.current = null;
    }

    const normalized = normalizeBridgeWsUrl(targetUrl);
    activeUrlRef.current = normalized;
    setBridgeUrlState(normalized);
    writeSavedBridgeUrl(normalized);
    setLastError(null);
    setConnectionState((prev) => (prev === 'reconnecting' ? 'reconnecting' : 'connecting'));

    let ws: WebSocket;
    try {
      ws = new WebSocket(normalized);
    } catch (err) {
      setConnectionState('disconnected');
      setLastError(err instanceof Error ? err.message : 'Invalid WebSocket URL');
      return;
    }

    wsRef.current = ws;

    ws.onopen = () => {
      setConnectionState('connected');
      setLastError(null);
      if (wantMetersRef.current) {
        try {
          ws.send(
            JSON.stringify({
              type: 'subscribe_meters',
              intervalMs: meterIntervalRef.current,
            } satisfies BridgeClientMessage),
          );
          setMetersSubscribed(true);
        } catch {
          // Ignore send errors
        }
      }
    };

    ws.onmessage = (ev) => {
      let msg: BridgeServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as BridgeServerMessage;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'hello':
          setHealth(msg.health);
          setControlModeState(msg.health.controlMode ?? 'read-only');
          setControlModeInfo({
            mode: msg.health.controlMode ?? 'read-only',
            readOnlyEnforced: msg.health.readOnlyEnforced,
            updatedAt: msg.health.controlModeUpdatedAt ?? new Date().toISOString(),
            updatedBy: 'boot',
            reason: msg.health.controlModeReason,
          });
          setSession(msg.session ?? DEFAULT_SESSION);
          setRecentChanges(msg.health.recentChanges ?? []);
          setAuditEntries(msg.auditEntries ?? msg.health.auditEntries ?? []);
          onReceiveRigRef.current(msg.rig, 'initial');
          break;
        case 'health':
          setHealth(msg.health);
          if (msg.health.controlMode) {
            setControlModeState(msg.health.controlMode);
          }
          setSession((prev) => ({
            ...prev,
            pinConfigured: msg.health.pinConfigured,
            readOnlyEnforced: msg.health.readOnlyEnforced,
          }));
          if (msg.health.recentChanges) {
            setRecentChanges(msg.health.recentChanges);
          }
          if (msg.health.auditEntries) {
            setAuditEntries(msg.health.auditEntries);
          }
          break;
        case 'control_mode':
          setControlModeState(msg.controlMode.mode);
          setControlModeInfo(msg.controlMode);
          break;
        case 'mode_result': {
          setControlModeState(msg.controlMode.mode);
          setControlModeInfo(msg.controlMode);
          const resolve = pendingModeRef.current.get(msg.requestId);
          if (resolve) {
            pendingModeRef.current.delete(msg.requestId);
            resolve({
              ok: msg.ok,
              error: msg.error,
              controlMode: msg.controlMode,
            });
          }
          break;
        }
        case 'audit_entry':
          setAuditEntries((prev) => mergeAuditEntry(prev, msg.entry));
          break;
        case 'audit_history':
          setAuditEntries(msg.entries);
          break;
        case 'undo_result': {
          if (msg.auditEntry) {
            setAuditEntries((prev) => mergeAuditEntry(prev, msg.auditEntry!));
          }
          const resolve = pendingUndoRef.current.get(msg.requestId);
          if (resolve) {
            pendingUndoRef.current.delete(msg.requestId);
            resolve({
              ok: msg.ok,
              error: msg.error,
              rollbackId: msg.rollbackId,
              revertedRollbackId: msg.revertedRollbackId,
              restoredWrites: msg.restoredWrites,
              auditEntry: msg.auditEntry,
            });
          }
          break;
        }
        case 'rig_state':
          onReceiveRigRef.current(msg.rig, msg.source);
          break;
        case 'live_change':
          setRecentChanges((prev) => [msg.event, ...prev].slice(0, 60));
          break;
        case 'meters':
          setMetersByConsole((prev) => applyIncomingMeterFrame(prev, msg.consoles));
          break;
        case 'arm_status':
          setSession(msg.session);
          if (msg.message) setArmMessage(msg.message);
          break;
        case 'push_preview': {
          const resolve = pendingPreviewRef.current.get(msg.requestId);
          if (resolve) {
            pendingPreviewRef.current.delete(msg.requestId);
            resolve(msg.preview);
          }
          break;
        }
        case 'push_result': {
          const resolve = pendingPushRef.current.get(msg.requestId);
          if (resolve) {
            pendingPushRef.current.delete(msg.requestId);
            resolve({
              ok: msg.ok,
              error: msg.error,
              pushedConsoleIds: msg.pushedConsoleIds,
              totalWrites: msg.totalWrites,
              rollback: msg.rollback,
            });
          }
          break;
        }
        case 'rollback_result': {
          const resolve = pendingRollbackRef.current.get(msg.requestId);
          if (resolve) {
            pendingRollbackRef.current.delete(msg.requestId);
            resolve({
              ok: msg.ok,
              error: msg.error,
              rollbackId: msg.rollbackId,
              restoredWrites: msg.restoredWrites,
            });
          }
          break;
        }
        case 'error':
          setLastError(msg.message);
          break;
        default:
          break;
      }
    };

    ws.onerror = () => {
      setLastError(`Could not reach WING bridge at ${normalized}`);
    };

    ws.onclose = () => {
      wsRef.current = null;
      setSession(DEFAULT_SESSION);
      setMetersByConsole({});
      setMetersSubscribed(false);
      if (shouldReconnectRef.current) {
        setConnectionState('reconnecting');
        reconnectTimerRef.current = setTimeout(() => {
          openSocket(activeUrlRef.current);
        }, 2500);
      } else {
        setConnectionState('disconnected');
      }
    };
  }, []);

  const connect = useCallback(
    (urlOverride?: string) => {
      if (disabled) return;
      shouldReconnectRef.current = true;
      openSocket(urlOverride ?? activeUrlRef.current);
    },
    [disabled, openSocket],
  );

  // Auto-detect same-origin LAN bridge ONLY when hosted on localhost/LAN (never on GitHub Pages)
  useEffect(() => {
    if (disabled || typeof window === 'undefined') return;
    const isLan = isLocalLanHostname(window.location.hostname);
    const params = new URLSearchParams(window.location.search);
    const explicitLive = params.get('live') === '1';
    if (!isLan && !explicitLive) return;

    let cancelled = false;
    const sameOriginHealthUrl = `${window.location.origin}/api/health`;
    const wsUrl = buildDefaultBridgeWsUrl(window.location);

    fetch(sameOriginHealthUrl, { method: 'GET' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: Partial<LiveBridgeHealth> | null) => {
        if (cancelled) return;
        if (data && typeof data.bridgeVersion === 'string') {
          shouldReconnectRef.current = true;
          openSocket(wsUrl);
        }
      })
      .catch(() => {
        // Not served by wing-bridge (e.g. plain Vite dev server) — stay quietly offline
      });

    return () => {
      cancelled = true;
      disconnect();
    };
  }, [disabled, openSocket, disconnect]);

  const discover = useCallback(() => {
    sendMessage({ type: 'discover' });
  }, [sendMessage]);

  const syncNow = useCallback(
    (consoleNodeId?: string) => {
      sendMessage({ type: 'sync_now', consoleNodeId });
    },
    [sendMessage],
  );

  const subscribeMeters = useCallback(
    (intervalMs?: number) => {
      wantMetersRef.current = true;
      meterIntervalRef.current = intervalMs;
      const sent = sendMessage({ type: 'subscribe_meters', intervalMs });
      if (sent) {
        setMetersSubscribed(true);
      }
    },
    [sendMessage],
  );

  const unsubscribeMeters = useCallback(() => {
    wantMetersRef.current = false;
    meterIntervalRef.current = undefined;
    sendMessage({ type: 'unsubscribe_meters' });
    setMetersSubscribed(false);
    setMetersByConsole({});
  }, [sendMessage]);

  const bindConsole = useCallback(
    (binding: ConsoleBinding) => {
      sendMessage({ type: 'bind_console', binding });
    },
    [sendMessage],
  );

  const unbindConsole = useCallback(
    (consoleNodeId: string) => {
      sendMessage({ type: 'unbind_console', consoleNodeId });
    },
    [sendMessage],
  );

  const publishLayer2Rig = useCallback(
    (rig: RigDocument) => {
      sendMessage({ type: 'update_layer2_rig', rig });
    },
    [sendMessage],
  );

  const setupPin = useCallback(
    (newPin: string, currentPin?: string) => {
      setArmMessage(null);
      sendMessage({ type: 'setup_pin', newPin, currentPin });
    },
    [sendMessage],
  );

  const armSession = useCallback(
    (pin: string) => {
      setArmMessage(null);
      sendMessage({ type: 'arm_session', pin });
    },
    [sendMessage],
  );

  const disarmSession = useCallback(() => {
    setArmMessage(null);
    sendMessage({ type: 'disarm_session' });
  }, [sendMessage]);

  const setControlMode = useCallback(
    (
      mode: BridgeControlMode,
      options?: { reason?: string; pin?: string },
    ): Promise<LiveModeChangeResult> => {
      return new Promise((resolve) => {
        const requestId = `md-${Date.now().toString(36)}-${reqSeqRef.current++}`;
        const timer = window.setTimeout(() => {
          pendingModeRef.current.delete(requestId);
          resolve({ ok: false, error: 'Timed out waiting for bridge mode change.' });
        }, 6000);

        pendingModeRef.current.set(requestId, (result) => {
          window.clearTimeout(timer);
          resolve(result);
        });

        const sent = sendMessage({
          type: 'set_control_mode',
          requestId,
          mode,
          reason: options?.reason,
          pin: options?.pin,
        });
        if (!sent) {
          window.clearTimeout(timer);
          pendingModeRef.current.delete(requestId);
          resolve({ ok: false, error: 'Not connected to LAN bridge.' });
        }
      });
    },
    [sendMessage],
  );

  const refreshAuditHistory = useCallback(
    (limit = 60) => {
      sendMessage({ type: 'get_audit_history', limit });
    },
    [sendMessage],
  );

  const undoAuditAction = useCallback(
    (rollbackId: string, reason?: string): Promise<LiveUndoAuditResult> => {
      return new Promise((resolve) => {
        const requestId = `ua-${Date.now().toString(36)}-${reqSeqRef.current++}`;
        const timer = window.setTimeout(() => {
          pendingUndoRef.current.delete(requestId);
          resolve({
            ok: false,
            revertedRollbackId: rollbackId,
            error: 'Timed out waiting for undo confirmation.',
          });
        }, 10_000);

        pendingUndoRef.current.set(requestId, (result) => {
          window.clearTimeout(timer);
          resolve(result);
        });

        const sent = sendMessage({
          type: 'undo_audit',
          requestId,
          rollbackId,
          reason,
        });
        if (!sent) {
          window.clearTimeout(timer);
          pendingUndoRef.current.delete(requestId);
          resolve({
            ok: false,
            revertedRollbackId: rollbackId,
            error: 'Not connected to LAN bridge.',
          });
        }
      });
    },
    [sendMessage],
  );

  const previewPush = useCallback(
    (
      entries: StagedPatchEntry[],
      headampOwnerConsoleId?: string,
      expectedValues?: Record<string, Record<string, WingPrimitiveValue>>,
    ): Promise<LivePushPreview> => {
      return new Promise((resolve, reject) => {
        const requestId = `pv-${Date.now().toString(36)}-${reqSeqRef.current++}`;
        const timer = window.setTimeout(() => {
          pendingPreviewRef.current.delete(requestId);
          reject(new Error('Timed out waiting for bridge push preview.'));
        }, 6000);

        pendingPreviewRef.current.set(requestId, (preview) => {
          window.clearTimeout(timer);
          resolve(preview);
        });

        const sent = sendMessage({
          type: 'preview_push',
          requestId,
          entries,
          headampOwnerConsoleId,
          expectedValues,
        });
        if (!sent) {
          window.clearTimeout(timer);
          pendingPreviewRef.current.delete(requestId);
          reject(new Error('Not connected to LAN bridge.'));
        }
      });
    },
    [sendMessage],
  );

  const executePush = useCallback(
    (
      entries: StagedPatchEntry[],
      confirmations: LivePushConfirmations,
      headampOwnerConsoleId?: string,
      expectedValues?: Record<string, Record<string, WingPrimitiveValue>>,
    ): Promise<LivePushExecutionResult> => {
      return new Promise((resolve) => {
        const requestId = `ex-${Date.now().toString(36)}-${reqSeqRef.current++}`;
        const timer = window.setTimeout(() => {
          pendingPushRef.current.delete(requestId);
          resolve({ ok: false, error: 'Timed out waiting for bridge push confirmation.' });
        }, 10_000);

        pendingPushRef.current.set(requestId, (result) => {
          window.clearTimeout(timer);
          resolve(result);
        });

        const sent = sendMessage({
          type: 'execute_push',
          requestId,
          entries,
          headampOwnerConsoleId,
          expectedValues,
          confirmations,
        });
        if (!sent) {
          window.clearTimeout(timer);
          pendingPushRef.current.delete(requestId);
          resolve({ ok: false, error: 'Not connected to LAN bridge.' });
        }
      });
    },
    [sendMessage],
  );

  const rollbackPush = useCallback(
    (rollbackId: string): Promise<LiveRollbackExecutionResult> => {
      return new Promise((resolve) => {
        const requestId = `rb-${Date.now().toString(36)}-${reqSeqRef.current++}`;
        const timer = window.setTimeout(() => {
          pendingRollbackRef.current.delete(requestId);
          resolve({
            ok: false,
            rollbackId,
            error: 'Timed out waiting for rollback confirmation.',
          });
        }, 10_000);

        pendingRollbackRef.current.set(requestId, (result) => {
          window.clearTimeout(timer);
          resolve(result);
        });

        const sent = sendMessage({
          type: 'rollback_push',
          requestId,
          rollbackId,
        });
        if (!sent) {
          window.clearTimeout(timer);
          pendingRollbackRef.current.delete(requestId);
          resolve({ ok: false, rollbackId, error: 'Not connected to LAN bridge.' });
        }
      });
    },
    [sendMessage],
  );

  const simulateMutation = useCallback(
    (consoleNodeId: string, path: string, value: string | number | boolean) => {
      sendMessage({ type: 'sim_mutate', consoleNodeId, path, value });
    },
    [sendMessage],
  );

  return {
    connectionState,
    bridgeUrl,
    setBridgeUrl,
    health,
    controlMode,
    controlModeInfo,
    session,
    armMessage,
    recentChanges,
    auditEntries,
    metersByConsole,
    metersSubscribed,
    lastError,
    connect,
    disconnect,
    discover,
    syncNow,
    subscribeMeters,
    unsubscribeMeters,
    bindConsole,
    unbindConsole,
    publishLayer2Rig,
    setupPin,
    armSession,
    disarmSession,
    setControlMode,
    refreshAuditHistory,
    undoAuditAction,
    previewPush,
    executePush,
    rollbackPush,
    simulateMutation,
  };
}
