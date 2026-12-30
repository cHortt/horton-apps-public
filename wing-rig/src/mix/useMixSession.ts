import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BridgeClientMessage, BridgeServerMessage } from '../schema/live';
import { buildDefaultBridgeWsUrl, isLocalLanHostname } from '../store/useLiveBridge';
import { inferMeSourceIds, sampleDemoMeters } from './demoData';
import { DemoMixEngine, type DemoEnginePersistedState } from './demoEngine';
import {
  STORAGE_KEY_MIX_DEMO_STATE,
  parseMixUrlParams,
  readMixPreferences,
  writeMixPreferences,
} from './preferences';
import {
  deleteCustomGroupForBus,
  readCustomGroupsByBus,
  upsertCustomGroupForBus,
  writeCustomGroupsByBus,
  type CustomGroupsByBus,
} from './customGroups';
import { MixChatOrchestrator } from './chatCommands';
import {
  clampMusicianFaderLevelDb,
  clampMusicianPan,
  isValidBusIndex,
  isValidMixSendMode,
} from './sandbox';
import { formatMixDb } from './wingColors';
import type {
  MixActionResponse,
  MixBusInfo,
  MixBusSnapshot,
  MixCatalog,
  MixChatMessage,
  MixConnectionStatus,
  MixCustomGroup,
  MixHistoryEntry,
  MixOrigin,
  MixPreferences,
  MixQuickStepDb,
  MixSendMode,
  MixSourceInfo,
} from './types';

const CONNECT_FALLBACK_TIMEOUT_MS = 2200;
const FADER_THROTTLE_MS = 50;

function readDemoPersistedState(): DemoEnginePersistedState | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_MIX_DEMO_STATE);
    if (!raw) return undefined;
    return JSON.parse(raw) as DemoEnginePersistedState;
  } catch {
    return undefined;
  }
}

function writeDemoPersistedState(state: DemoEnginePersistedState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY_MIX_DEMO_STATE, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export interface MixSessionController {
  isDemoMode: boolean;
  demoReason: string | null;
  connectionStatus: MixConnectionStatus;
  latencyMs: number | null;
  catalog: MixCatalog;
  activeBus: MixBusInfo;
  activeBusIndex: number;
  snapshot: MixBusSnapshot;
  history: MixHistoryEntry[];
  messages: MixChatMessage[];
  metersBySourceId: Record<string, number>;
  postFaderMetersBySourceId?: Record<string, number>;
  prefs: MixPreferences;
  inferredMeSourceIds: string[];
  effectiveMeSourceIds: string[];
  customGroups: MixCustomGroup[];
  busy: boolean;
  selectBus: (busIndex: number) => void;
  submitChat: (text: string, origin?: MixOrigin) => Promise<void>;
  selectClarificationOption: (messageId: string, resolvedPrompt: string, label: string) => Promise<void>;
  triggerQuickAction: (target: 'me' | 'click', direction: 1 | -1) => Promise<void>;
  dragFader: (source: MixSourceInfo, levelDb: number) => void;
  commitFader: (source: MixSourceInfo, levelDb: number, dragStartLevelDb: number) => Promise<void>;
  toggleSendOn: (source: MixSourceInfo) => Promise<void>;
  dragSendPan: (source: MixSourceInfo, pan: number) => void;
  commitSendPan: (source: MixSourceInfo, pan: number) => Promise<void>;
  setSendMode: (source: MixSourceInfo, mode: MixSendMode) => Promise<void>;
  dragMultipleFaders: (updates: Array<{ source: MixSourceInfo; levelDb: number }>) => void;
  commitMultipleFaders: (
    updates: Array<{ source: MixSourceInfo; levelDb: number; dragStartLevelDb: number }>,
  ) => Promise<void>;
  setMultipleSendOn: (sources: MixSourceInfo[], on: boolean) => Promise<void>;
  saveCustomGroup: (group: MixCustomGroup) => void;
  deleteCustomGroup: (groupId: string) => void;
  dragMaster: (levelDb: number) => void;
  commitMaster: (levelDb: number) => Promise<void>;
  undoEntry: (rollbackId: string) => Promise<void>;
  resetToSessionStart: () => Promise<void>;
  setMeMappingOverride: (busIndex: number, sourceIds: string[] | null) => void;
  setQuickStepDb: (step: MixQuickStepDb) => void;
  setAutoSendDictation: (enabled: boolean) => void;
  setHideUnusedChannels: (hidden: boolean) => void;
  setDemoMode: (enabled: boolean) => void;
  clearChatScreen: () => void;
  refreshLabels: () => void;
  reconnect: () => void;
  setMetersActive: (active: boolean) => void;
}

import {
  buildMixBridgeWsUrl,
  extractMixMeterStagesFromMessage,
  extractMixMetersFromMessage,
} from './wsProtocol';
export {
  buildMixBridgeWsUrl,
  extractMixMeterStagesFromMessage,
  extractMixMetersFromMessage,
};

export function markMessageUndoneByRollbackId(
  messages: MixChatMessage[],
  rollbackId: string,
): MixChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    if (m.rollbackId === rollbackId && !m.undone) {
      changed = true;
      return { ...m, undone: true };
    }
    return m;
  });
  return changed ? next : messages;
}

export function applyConsoleReplyToMessages(
  prev: MixChatMessage[],
  busIndex: number,
  res: MixActionResponse,
): MixChatMessage[] {
  const now = new Date().toISOString();
  const id = `con-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  if (!res.ok) {
    return [
      ...prev,
      {
        id,
        role: 'console',
        timestamp: now,
        busIndex,
        text: res.error ?? 'Could not apply mix change.',
        error: true,
      },
    ];
  }

  const rr = res.resolveResult;
  if (rr?.status === 'ambiguous') {
    return [
      ...prev,
      {
        id,
        role: 'console',
        timestamp: now,
        busIndex,
        text: rr.prompt,
        clarification: {
          prompt: rr.prompt,
          options: rr.options,
          resolved: false,
        },
        simulated: rr.simulated,
      },
    ];
  }

  if (rr?.status === 'unresolved') {
    return [
      ...prev,
      {
        id,
        role: 'console',
        timestamp: now,
        busIndex,
        text: rr.message,
        simulated: rr.simulated,
        error: true,
      },
    ];
  }

  const changes = res.historyEntry?.changes ?? [];
  const isUndoReply = res.historyEntry?.origin === 'undo';
  const revertedRollbackId = res.historyEntry?.revertsRollbackId;
  const canUndoInline = Boolean(
    res.historyEntry?.rollbackId && !isUndoReply && changes.length > 0,
  );

  const header = isUndoReply
    ? `Undone on Bus ${busIndex}:`
    : res.historyEntry?.origin === 'reset'
      ? `Reset Bus ${busIndex} to start of session:`
      : changes.length > 0
        ? `Done on Bus ${busIndex}:`
        : `No change needed on Bus ${busIndex}.`;

  const updatedPrev = revertedRollbackId
    ? markMessageUndoneByRollbackId(prev, revertedRollbackId)
    : prev;

  return [
    ...updatedPrev,
    {
      id,
      role: 'console',
      timestamp: now,
      busIndex,
      text: header,
      changes: changes.length > 0 ? changes : undefined,
      ...(canUndoInline
        ? { rollbackId: res.historyEntry!.rollbackId, undone: false }
        : {}),
      notes: rr?.status === 'resolved' ? rr.notes : undefined,
      simulated: rr?.simulated || res.historyEntry?.simulated,
    },
  ];
}

export function applyUndoResultToMessages(
  prev: MixChatMessage[],
  busIndex: number,
  rollbackId: string,
  res: MixActionResponse,
): MixChatMessage[] {
  if (res.ok && res.historyEntry) {
    const marked = markMessageUndoneByRollbackId(prev, rollbackId);
    return [
      ...marked,
      {
        id: `con-undo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'console',
        timestamp: new Date().toISOString(),
        busIndex,
        text: `Undone on Bus ${busIndex}:`,
        changes: res.historyEntry.changes,
      },
    ];
  }

  if (!res.ok && res.code === 'ALREADY_UNDONE') {
    return markMessageUndoneByRollbackId(prev, rollbackId);
  }

  if (!res.ok) {
    return [
      ...prev,
      {
        id: `con-undo-err-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'console',
        timestamp: new Date().toISOString(),
        busIndex,
        text: res.error ?? 'Could not undo that change.',
        error: true,
      },
    ];
  }

  return prev;
}

function makeWelcomeMessage(bus: MixBusInfo, isDemo: boolean): MixChatMessage {
  return {
    id: `sys-welcome-${bus.busIndex}-${Date.now()}`,
    role: 'system',
    timestamp: new Date().toISOString(),
    busIndex: bus.busIndex,
    text: isDemo
      ? `Ready on ${bus.name} · Bus ${bus.busIndex}. Try "a little more piano", "more guitar", "less bass", or tap Quick Actions.`
      : `Connected to ${bus.name} · Bus ${bus.busIndex}. Ask for any send change or open the fader mixer.`,
  };
}

export function useMixSession(): MixSessionController {
  const urlParams = useMemo(
    () => (typeof window !== 'undefined' ? parseMixUrlParams(window.location.search) : {}),
    [],
  );

  const [prefs, setPrefs] = useState<MixPreferences>(() => {
    const saved = readMixPreferences();
    return {
      ...saved,
      selectedBusIndex: urlParams.busIndex ?? saved.selectedBusIndex,
      demoModeOverride:
        urlParams.demoParam === 'on'
          ? 'on'
          : urlParams.demoParam === 'off'
            ? 'off'
            : saved.demoModeOverride,
    };
  });

  const demoEngineRef = useRef<DemoMixEngine | null>(null);
  if (!demoEngineRef.current) {
    demoEngineRef.current = new DemoMixEngine(readDemoPersistedState());
  }

  const shouldStartInDemoImmediately = useCallback(
    (override: MixPreferences['demoModeOverride']): { demo: boolean; reason: string | null } => {
      if (override === 'on') {
        return { demo: true, reason: 'Demo Mode enabled' };
      }
      if (typeof window === 'undefined') {
        return { demo: true, reason: 'Offline Demo Mode' };
      }
      if (override === 'auto' && !isLocalLanHostname(window.location.hostname)) {
        return { demo: true, reason: 'Demo Mode — not connected to a console' };
      }
      return { demo: false, reason: null };
    },
    [],
  );

  const initialDemoCheck = shouldStartInDemoImmediately(prefs.demoModeOverride);
  const [isDemoMode, setIsDemoMode] = useState<boolean>(initialDemoCheck.demo);
  const [demoReason, setDemoReason] = useState<string | null>(initialDemoCheck.reason);
  const [connectionStatus, setConnectionStatus] = useState<MixConnectionStatus>(
    initialDemoCheck.demo ? 'demo' : 'reconnecting',
  );
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const [catalog, setCatalog] = useState<MixCatalog>(() => demoEngineRef.current!.catalog);
  const [snapshot, setSnapshot] = useState<MixBusSnapshot>(() =>
    demoEngineRef.current!.getBusSnapshot(prefs.selectedBusIndex),
  );
  const [history, setHistory] = useState<MixHistoryEntry[]>(() =>
    demoEngineRef.current!.getBusHistory(prefs.selectedBusIndex),
  );
  const [metersBySourceId, setMetersBySourceId] = useState<Record<string, number>>({});
  const [postFaderMetersBySourceId, setPostFaderMetersBySourceId] = useState<
    Record<string, number>
  >({});
  const [metersActive, setMetersActive] = useState(false);

  const activeBus = useMemo<MixBusInfo>(() => {
    return (
      catalog.buses.find((b) => b.busIndex === prefs.selectedBusIndex) ??
      catalog.buses[0] ?? {
        busIndex: prefs.selectedBusIndex,
        name: `Bus ${prefs.selectedBusIndex}`,
        col: 1,
        icon: 0,
        mono: false,
        faderDb: 0,
        muted: false,
        isUnused: false,
      }
    );
  }, [catalog.buses, prefs.selectedBusIndex]);

  const [messages, setMessages] = useState<MixChatMessage[]>(() => [
    makeWelcomeMessage(
      demoEngineRef.current!.catalog.buses.find((b) => b.busIndex === prefs.selectedBusIndex) ??
        demoEngineRef.current!.catalog.buses[0],
      initialDemoCheck.demo,
    ),
  ]);

  const inferredMeSourceIds = useMemo(
    () => inferMeSourceIds(activeBus.name, catalog.sources),
    [activeBus.name, catalog.sources],
  );

  const effectiveMeSourceIds = useMemo(() => {
    const custom = prefs.meMappingByBus[prefs.selectedBusIndex];
    if (Array.isArray(custom) && custom.length > 0) {
      return custom;
    }
    return inferredMeSourceIds;
  }, [prefs.meMappingByBus, prefs.selectedBusIndex, inferredMeSourceIds]);

  const [customGroupsByBus, setCustomGroupsByBus] = useState<CustomGroupsByBus>(() =>
    readCustomGroupsByBus(),
  );

  const customGroups = useMemo(
    () => customGroupsByBus[prefs.selectedBusIndex] ?? [],
    [customGroupsByBus, prefs.selectedBusIndex],
  );

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const customGroupsByBusRef = useRef(customGroupsByBus);
  customGroupsByBusRef.current = customGroupsByBus;
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const inferredMeSourceIdsRef = useRef(inferredMeSourceIds);
  inferredMeSourceIdsRef.current = inferredMeSourceIds;
  const chatOrchestratorRef = useRef<MixChatOrchestrator | null>(null);
  if (!chatOrchestratorRef.current) {
    chatOrchestratorRef.current = new MixChatOrchestrator();
  }

  // Persist preferences under wing-rig:mix:prefs:v1
  useEffect(() => {
    writeMixPreferences(prefs);
  }, [prefs]);

  // Persist custom groups per bus under wing-rig:mix:groups:v1
  useEffect(() => {
    writeCustomGroupsByBus(customGroupsByBus);
  }, [customGroupsByBus]);

  const persistDemo = useCallback(() => {
    if (demoEngineRef.current) {
      writeDemoPersistedState(demoEngineRef.current.exportState());
    }
  }, []);

  // WebSocket plumbing for live bridge mode
  const wsRef = useRef<WebSocket | null>(null);
  const reqSeqRef = useRef(1);
  const pendingRequestsRef = useRef<
    Map<string, { resolve: (res: MixActionResponse) => void; timer: ReturnType<typeof setTimeout> }>
  >(new Map());
  const selectedBusRef = useRef(prefs.selectedBusIndex);
  selectedBusRef.current = prefs.selectedBusIndex;
  const metersActiveRef = useRef(metersActive);
  metersActiveRef.current = metersActive;
  const reconnectNonceRef = useRef(0);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const sendWs = useCallback((msg: BridgeClientMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const sendWsAction = useCallback(
    (
      buildMsg: (requestId: string) => BridgeClientMessage,
      timeoutMs = 5000,
    ): Promise<MixActionResponse> => {
      const requestId = `mix-${Date.now().toString(36)}-${reqSeqRef.current++}`;
      return new Promise((resolve) => {
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          resolve({
            ok: false,
            busIndex: selectedBusRef.current,
            code: 'OFFLINE',
            error: 'Not connected to the Bridge Host.',
          });
          return;
        }
        const timer = setTimeout(() => {
          pendingRequestsRef.current.delete(requestId);
          resolve({
            ok: false,
            busIndex: selectedBusRef.current,
            code: 'TIMEOUT',
            error: 'Bridge request timed out.',
          });
        }, timeoutMs);
        pendingRequestsRef.current.set(requestId, { resolve, timer });
        ws.send(JSON.stringify(buildMsg(requestId)));
      });
    },
    [],
  );

  // Manage live WS connection vs offline demo fallback
  useEffect(() => {
    if (isDemoMode) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setConnectionStatus('demo');
      setLatencyMs(null);
      setCatalog(demoEngineRef.current!.catalog);
      setSnapshot(demoEngineRef.current!.getBusSnapshot(selectedBusRef.current));
      setHistory(demoEngineRef.current!.getBusHistory(selectedBusRef.current));
      return;
    }

    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      setIsDemoMode(true);
      setDemoReason('Demo Mode — not connected to a console');
      setConnectionStatus('demo');
      return;
    }

    let cancelled = false;
    let openedOnce = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const wsUrl = buildMixBridgeWsUrl(
      buildDefaultBridgeWsUrl(window.location),
      selectedBusRef.current,
    );
    setConnectionStatus('reconnecting');

    const enterAutoFallback = () => {
      if (cancelled) return;
      if (prefs.demoModeOverride === 'off') {
        setConnectionStatus('offline');
        return;
      }
      setIsDemoMode(true);
      setDemoReason('Demo Mode — not connected to a console');
      setConnectionStatus('demo');
    };

    fallbackTimer = setTimeout(() => {
      if (!openedOnce) {
        wsRef.current?.close();
        enterAutoFallback();
      }
    }, CONNECT_FALLBACK_TIMEOUT_MS);

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
      wsRef.current = ws;
    } catch {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      enterAutoFallback();
      return;
    }

    ws.addEventListener('open', () => {
      if (cancelled) return;
      openedOnce = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      setConnectionStatus('connected');
      setDemoReason(null);

      ws.send(JSON.stringify({ type: 'mix_get_catalog' } satisfies BridgeClientMessage));
      ws.send(
        JSON.stringify({
          type: 'mix_get_bus',
          busIndex: selectedBusRef.current,
        } satisfies BridgeClientMessage),
      );
      if (metersActiveRef.current) {
        ws.send(
          JSON.stringify({
            type: 'subscribe_meters',
            intervalMs: 100,
          } satisfies BridgeClientMessage),
        );
      }

      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() } satisfies BridgeClientMessage));
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping', ts: Date.now() } satisfies BridgeClientMessage));
        }
      }, 6000);
    });

    ws.addEventListener('message', (ev) => {
      if (cancelled) return;
      let msg: BridgeServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as BridgeServerMessage;
      } catch {
        return;
      }

      if (msg.type === 'pong') {
        const rtt = Math.max(1, Date.now() - msg.ts);
        setLatencyMs(rtt);
        return;
      }

      if (msg.type === 'mix_catalog') {
        setCatalog(msg.catalog);
        return;
      }

      if (msg.type === 'mix_bus_state') {
        if (msg.busIndex === selectedBusRef.current) {
          setSnapshot(msg.snapshot);
          setHistory(msg.history);
        }
        return;
      }

      if (msg.type === 'mix_bus_updated') {
        if (msg.busIndex === selectedBusRef.current) {
          setSnapshot(msg.snapshot);
          if (msg.historyEntry) {
            setHistory((prev) => {
              const updated = prev
                .filter((e) => e.id !== msg.historyEntry!.id)
                .map((e) =>
                  msg.historyEntry!.revertsRollbackId &&
                  e.rollbackId === msg.historyEntry!.revertsRollbackId &&
                  !e.undoneBy
                    ? { ...e, undoneBy: msg.historyEntry!.rollbackId }
                    : e,
                );
              return [msg.historyEntry!, ...updated].slice(0, 100);
            });
            if (msg.historyEntry.revertsRollbackId) {
              const revertedId = msg.historyEntry.revertsRollbackId;
              chatOrchestratorRef.current?.markConsoleUndone(revertedId);
              setMessages((prev) => markMessageUndoneByRollbackId(prev, revertedId));
            } else if (
              msg.historyEntry.rollbackId &&
              msg.historyEntry.origin !== 'undo' &&
              msg.historyEntry.origin !== 'fader' &&
              msg.historyEntry.changes.length > 0
            ) {
              chatOrchestratorRef.current?.recordConsoleAction(
                msg.busIndex,
                msg.historyEntry.rollbackId,
              );
            }
          }
        }
        return;
      }

      if (msg.type === 'mix_action_result') {
        const pending = pendingRequestsRef.current.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingRequestsRef.current.delete(msg.requestId);
          pending.resolve(msg.result);
        }
        if (msg.result.busIndex === selectedBusRef.current) {
          if (msg.result.snapshot) setSnapshot(msg.result.snapshot);
          if (msg.result.history) setHistory(msg.result.history);
        }
        return;
      }

      if (msg.type === 'mix_meters' || msg.type === 'meters') {
        const nextMeters = extractMixMeterStagesFromMessage(msg);
        if (nextMeters) {
          setMetersBySourceId(nextMeters.preFaderBySourceId);
          setPostFaderMetersBySourceId(nextMeters.postFaderBySourceId);
        }
      }
    });

    ws.addEventListener('error', () => {
      if (cancelled) return;
      if (!openedOnce) {
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        enterAutoFallback();
      }
    });

    ws.addEventListener('close', () => {
      if (cancelled) return;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (!openedOnce) {
        enterAutoFallback();
      } else {
        setConnectionStatus('reconnecting');
      }
    });

    return () => {
      cancelled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (pingTimer) clearInterval(pingTimer);
      for (const [id, pending] of pendingRequestsRef.current.entries()) {
        clearTimeout(pending.timer);
        pending.resolve({
          ok: false,
          busIndex: selectedBusRef.current,
          code: 'DISCONNECTED',
          error: 'Disconnected from bridge.',
        });
        pendingRequestsRef.current.delete(id);
      }
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [isDemoMode, prefs.demoModeOverride, reconnectNonce]);

  // Meter streaming (demo animated meters OR bridge WS subscribe_meters)
  useEffect(() => {
    if (!metersActive) {
      if (!isDemoMode) {
        sendWs({ type: 'unsubscribe_meters' });
      }
      return;
    }

    if (isDemoMode) {
      const tick = () => {
        const sampled = sampleDemoMeters(catalog.sources, Date.now());
        setMetersBySourceId(sampled);
        setPostFaderMetersBySourceId(sampled);
      };
      tick();
      const timer = setInterval(tick, 110);
      return () => clearInterval(timer);
    }

    setMetersBySourceId({});
    setPostFaderMetersBySourceId({});
    sendWs({ type: 'subscribe_meters', intervalMs: 100 });
    return () => {
      sendWs({ type: 'unsubscribe_meters' });
    };
  }, [metersActive, isDemoMode, catalog.sources, sendWs]);

  // Keep snapshot/history synced and clear chat cleanly whenever the active bus changes
  const selectBus = useCallback(
    (busIndex: number) => {
      if (!isValidBusIndex(busIndex)) return;
      if (busIndex === selectedBusRef.current) return;

      selectedBusRef.current = busIndex;
      setPrefs((prev) =>
        prev.selectedBusIndex === busIndex ? prev : { ...prev, selectedBusIndex: busIndex },
      );
      setMessages([]);

      if (isDemoMode) {
        setSnapshot(demoEngineRef.current!.getBusSnapshot(busIndex));
        setHistory(demoEngineRef.current!.getBusHistory(busIndex));
      } else {
        sendWs({ type: 'mix_get_bus', busIndex });
      }
    },
    [isDemoMode, sendWs],
  );

  // Safety net: clear chat if selectedBusIndex ever changes via another path
  const prevBusIndexRef = useRef(prefs.selectedBusIndex);
  useEffect(() => {
    if (prevBusIndexRef.current !== prefs.selectedBusIndex) {
      prevBusIndexRef.current = prefs.selectedBusIndex;
      setMessages([]);
    }
  }, [prefs.selectedBusIndex]);

  // Apply runtime ?bus=N deep link changes (e.g. browser history navigation)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onPopState = () => {
      const parsed = parseMixUrlParams(window.location.search);
      if (parsed.busIndex && parsed.busIndex !== selectedBusRef.current) {
        selectBus(parsed.busIndex);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [selectBus]);

  const appendConsoleReplyFromResponse = useCallback(
    (busIndex: number, res: MixActionResponse) => {
      if (selectedBusRef.current !== busIndex) return;
      setMessages((prev) => applyConsoleReplyToMessages(prev, busIndex, res));
    },
    [],
  );

  const sendMixChatToBackend = useCallback(
    async (params: {
      busIndex: number;
      text: string;
      meSourceIds: string[];
      stepSizeDb: number;
      origin: MixOrigin;
    }): Promise<MixActionResponse> => {
      if (isDemoMode) {
        const res = await demoEngineRef.current!.handleChat(params.busIndex, {
          text: params.text,
          meSourceIds: params.meSourceIds,
          stepSizeDb: params.stepSizeDb,
          origin: params.origin,
        });
        if (res.snapshot) setSnapshot(res.snapshot);
        if (res.history) setHistory(res.history);
        persistDemo();
        return res;
      }
      return sendWsAction((requestId) => ({
        type: 'mix_chat',
        requestId,
        busIndex: params.busIndex,
        text: params.text,
        meSourceIds: params.meSourceIds,
        stepSizeDb: params.stepSizeDb,
        origin: params.origin,
      }));
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const undoConsoleOnBackend = useCallback(
    async (busIndex: number, rollbackId: string): Promise<MixActionResponse> => {
      if (isDemoMode) {
        const res = demoEngineRef.current!.undo(busIndex, rollbackId);
        if (res.snapshot) setSnapshot(res.snapshot);
        if (res.history) setHistory(res.history);
        persistDemo();
        return res;
      }
      return sendWsAction((requestId) => ({
        type: 'mix_undo',
        requestId,
        busIndex,
        rollbackId,
      }));
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const executeChatPrompt = useCallback(
    async (busIndex: number, promptText: string, origin: MixOrigin) => {
      setBusy(true);
      try {
        const busInfo = catalogRef.current.buses.find((b) => b.busIndex === busIndex);
        const inferredForBus =
          busIndex === selectedBusRef.current
            ? inferredMeSourceIdsRef.current
            : inferMeSourceIds(busInfo?.name ?? '', catalogRef.current.sources);

        const result = await chatOrchestratorRef.current!.executePrompt(promptText, origin, {
          busIndex,
          sources: catalogRef.current.sources,
          prefs: prefsRef.current,
          groupsByBus: customGroupsByBusRef.current,
          inferredMeSourceIds: inferredForBus,
          setPrefs: (next) => {
            prefsRef.current = next;
            setPrefs(next);
          },
          setGroupsByBus: (next) => {
            customGroupsByBusRef.current = next;
            setCustomGroupsByBus(next);
          },
          sendMixChat: sendMixChatToBackend,
          undoConsole: undoConsoleOnBackend,
        });

        if (selectedBusRef.current !== busIndex) return;

        if (result.kind === 'local_message') {
          setMessages((prev) => [...prev, result.message]);
          return;
        }

        if (result.kind === 'local_undone') {
          setMessages((prev) => [
            ...markMessageUndoneByRollbackId(prev, result.rollbackId),
            result.message,
          ]);
          return;
        }

        if (result.kind === 'local_undo_error') {
          setMessages((prev) =>
            result.code === 'ALREADY_UNDONE'
              ? markMessageUndoneByRollbackId(prev, result.rollbackId)
              : [...prev, result.message],
          );
          return;
        }

        appendConsoleReplyFromResponse(busIndex, result.response);
      } finally {
        setBusy(false);
      }
    },
    [appendConsoleReplyFromResponse, sendMixChatToBackend, undoConsoleOnBackend],
  );

  const submitChat = useCallback(
    async (rawText: string, origin: MixOrigin = 'chat') => {
      const text = rawText.trim();
      if (!text) return;
      const busIndex = selectedBusRef.current;

      setMessages((prev) => [
        ...prev,
        {
          id: `mus-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'musician',
          timestamp: new Date().toISOString(),
          busIndex,
          text,
        },
      ]);

      await executeChatPrompt(busIndex, text, origin);
    },
    [executeChatPrompt],
  );

  const selectClarificationOption = useCallback(
    async (messageId: string, resolvedPrompt: string, label: string) => {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.clarification
            ? { ...m, clarification: { ...m.clarification, resolved: true } }
            : m,
        ),
      );
      const busIndex = selectedBusRef.current;
      setMessages((prev) => [
        ...prev,
        {
          id: `mus-chip-${Date.now().toString(36)}`,
          role: 'musician',
          timestamp: new Date().toISOString(),
          busIndex,
          text: label,
        },
      ]);
      await executeChatPrompt(busIndex, resolvedPrompt, 'chat');
    },
    [executeChatPrompt],
  );

  const triggerQuickAction = useCallback(
    async (target: 'me' | 'click', direction: 1 | -1) => {
      const step = prefsRef.current.quickStepDb;
      const sign = direction > 0 ? '+' : '-';
      const label =
        target === 'me'
          ? `${direction > 0 ? 'More' : 'Less'} Me (${sign}${step} dB)`
          : `${direction > 0 ? 'More' : 'Less'} Click (${sign}${step} dB)`;
      await submitChat(label, 'quick-action');
    },
    [submitChat],
  );

  // Throttled live fader drag (~50ms); manual fader & master moves never create history/undo entries
  const lastDragSendMsRef = useRef<Record<string, number>>({});

  const dragFader = useCallback(
    (source: MixSourceInfo, levelDb: number) => {
      const busIndex = selectedBusRef.current;

      // Optimistic local UI update for smooth 60fps thumb movement
      setSnapshot((prev) => {
        const cur = prev.sends[source.id];
        if (!cur) return prev;
        return {
          ...prev,
          sends: {
            ...prev.sends,
            [source.id]: { ...cur, levelDb },
          },
        };
      });

      const now = Date.now();
      const last = lastDragSendMsRef.current[source.id] ?? 0;
      if (now - last < FADER_THROTTLE_MS) {
        return;
      }
      lastDragSendMsRef.current[source.id] = now;

      if (isDemoMode) {
        demoEngineRef.current!.setSend(busIndex, {
          kind: source.kind,
          index: source.index,
          levelDb,
          commit: false,
          origin: 'fader',
        });
      } else {
        sendWs({
          type: 'mix_set_send',
          busIndex,
          kind: source.kind,
          index: source.index,
          levelDb,
          commit: false,
          origin: 'fader',
        });
      }
    },
    [isDemoMode, sendWs],
  );

  const commitFader = useCallback(
    async (source: MixSourceInfo, levelDb: number, dragStartLevelDb: number) => {
      const busIndex = selectedBusRef.current;
      lastDragSendMsRef.current[source.id] = Date.now();

      if (isDemoMode) {
        const res = demoEngineRef.current!.setSend(busIndex, {
          kind: source.kind,
          index: source.index,
          levelDb,
          dragStartLevelDb,
          commit: true,
          origin: 'fader',
          requestText: 'Manual fader',
        });
        if (res.snapshot) setSnapshot(res.snapshot);
        if (res.history) setHistory(res.history);
        persistDemo();
        return;
      }

      const res = await sendWsAction((requestId) => ({
        type: 'mix_set_send',
        requestId,
        busIndex,
        kind: source.kind,
        index: source.index,
        levelDb,
        dragStartLevelDb,
        commit: true,
        origin: 'fader',
        requestText: 'Manual fader',
      }));
      if (res.snapshot) setSnapshot(res.snapshot);
      if (res.history) setHistory(res.history);
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const toggleSendOn = useCallback(
    async (source: MixSourceInfo) => {
      const busIndex = selectedBusRef.current;
      const cur = snapshot.sends[source.id];
      const nextOn = !(cur?.on ?? false);

      setSnapshot((prev) => {
        const existing = prev.sends[source.id];
        if (!existing) return prev;
        return {
          ...prev,
          sends: {
            ...prev.sends,
            [source.id]: { ...existing, on: nextOn },
          },
        };
      });

      if (isDemoMode) {
        const res = demoEngineRef.current!.setSend(busIndex, {
          kind: source.kind,
          index: source.index,
          on: nextOn,
          commit: true,
          origin: 'fader',
          requestText: `${nextOn ? 'Unmute' : 'Mute'} ${source.name}`,
        });
        if (res.snapshot) setSnapshot(res.snapshot);
        if (res.history) setHistory(res.history);
        persistDemo();
        return;
      }

      await sendWsAction((requestId) => ({
        type: 'mix_set_send',
        requestId,
        busIndex,
        kind: source.kind,
        index: source.index,
        on: nextOn,
        commit: true,
        origin: 'fader',
        requestText: `${nextOn ? 'Unmute' : 'Mute'} ${source.name}`,
      }));
    },
    [snapshot.sends, isDemoMode, persistDemo, sendWsAction],
  );

  const dragSendPan = useCallback(
    (source: MixSourceInfo, rawPan: number) => {
      const busIndex = selectedBusRef.current;
      const pan = clampMusicianPan(rawPan);

      setSnapshot((prev) => {
        const cur = prev.sends[source.id];
        if (!cur) return prev;
        return {
          ...prev,
          sends: {
            ...prev.sends,
            [source.id]: { ...cur, pan },
          },
        };
      });

      const now = Date.now();
      const key = `pan:${source.id}`;
      const last = lastDragSendMsRef.current[key] ?? 0;
      if (now - last < FADER_THROTTLE_MS) {
        return;
      }
      lastDragSendMsRef.current[key] = now;

      if (isDemoMode) {
        demoEngineRef.current!.setSend(busIndex, {
          kind: source.kind,
          index: source.index,
          pan,
          commit: false,
          origin: 'fader',
        });
      } else {
        sendWs({
          type: 'mix_set_send',
          busIndex,
          kind: source.kind,
          index: source.index,
          pan,
          commit: false,
          origin: 'fader',
        });
      }
    },
    [isDemoMode, sendWs],
  );

  const commitSendPan = useCallback(
    async (source: MixSourceInfo, rawPan: number) => {
      const busIndex = selectedBusRef.current;
      const pan = clampMusicianPan(rawPan);
      lastDragSendMsRef.current[`pan:${source.id}`] = Date.now();

      setSnapshot((prev) => {
        const cur = prev.sends[source.id];
        if (!cur) return prev;
        return {
          ...prev,
          sends: {
            ...prev.sends,
            [source.id]: { ...cur, pan },
          },
        };
      });

      if (isDemoMode) {
        const res = demoEngineRef.current!.setSend(busIndex, {
          kind: source.kind,
          index: source.index,
          pan,
          commit: true,
          origin: 'fader',
        });
        if (res.snapshot) setSnapshot(res.snapshot);
        persistDemo();
        return;
      }

      const res = await sendWsAction((requestId) => ({
        type: 'mix_set_send',
        requestId,
        busIndex,
        kind: source.kind,
        index: source.index,
        pan,
        commit: true,
        origin: 'fader',
      }));
      if (res.snapshot && selectedBusRef.current === busIndex) {
        setSnapshot(res.snapshot);
      }
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const setSendMode = useCallback(
    async (source: MixSourceInfo, mode: MixSendMode) => {
      if (!isValidMixSendMode(mode)) return;
      const busIndex = selectedBusRef.current;

      setSnapshot((prev) => {
        const cur = prev.sends[source.id];
        if (!cur) return prev;
        return {
          ...prev,
          sends: {
            ...prev.sends,
            [source.id]: { ...cur, mode },
          },
        };
      });

      if (isDemoMode) {
        const res = demoEngineRef.current!.setSend(busIndex, {
          kind: source.kind,
          index: source.index,
          mode,
          commit: true,
          origin: 'fader',
        });
        if (res.snapshot) setSnapshot(res.snapshot);
        persistDemo();
        return;
      }

      const res = await sendWsAction((requestId) => ({
        type: 'mix_set_send',
        requestId,
        busIndex,
        kind: source.kind,
        index: source.index,
        mode,
        commit: true,
        origin: 'fader',
      }));
      if (res.snapshot && selectedBusRef.current === busIndex) {
        setSnapshot(res.snapshot);
      }
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const dragMultipleFaders = useCallback(
    (updates: Array<{ source: MixSourceInfo; levelDb: number }>) => {
      if (updates.length === 0) return;
      const busIndex = selectedBusRef.current;

      setSnapshot((prev) => {
        const nextSends = { ...prev.sends };
        for (const u of updates) {
          const cur = nextSends[u.source.id];
          if (!cur) continue;
          nextSends[u.source.id] = { ...cur, levelDb: clampMusicianFaderLevelDb(u.levelDb) };
        }
        return { ...prev, sends: nextSends };
      });

      const now = Date.now();
      const last = lastDragSendMsRef.current['group-drag'] ?? 0;
      if (now - last < FADER_THROTTLE_MS) {
        return;
      }
      lastDragSendMsRef.current['group-drag'] = now;

      for (const u of updates) {
        const levelDb = clampMusicianFaderLevelDb(u.levelDb);
        if (isDemoMode) {
          demoEngineRef.current!.setSend(busIndex, {
            kind: u.source.kind,
            index: u.source.index,
            levelDb,
            commit: false,
            origin: 'fader',
          });
        } else {
          sendWs({
            type: 'mix_set_send',
            busIndex,
            kind: u.source.kind,
            index: u.source.index,
            levelDb,
            commit: false,
            origin: 'fader',
          });
        }
      }
    },
    [isDemoMode, sendWs],
  );

  const commitMultipleFaders = useCallback(
    async (
      updates: Array<{ source: MixSourceInfo; levelDb: number; dragStartLevelDb: number }>,
    ) => {
      if (updates.length === 0) return;
      const busIndex = selectedBusRef.current;
      lastDragSendMsRef.current['group-drag'] = Date.now();

      setSnapshot((prev) => {
        const nextSends = { ...prev.sends };
        for (const u of updates) {
          const cur = nextSends[u.source.id];
          if (!cur) continue;
          nextSends[u.source.id] = { ...cur, levelDb: clampMusicianFaderLevelDb(u.levelDb) };
        }
        return { ...prev, sends: nextSends };
      });

      if (isDemoMode) {
        let lastSnap: MixBusSnapshot | undefined;
        for (const u of updates) {
          const res = demoEngineRef.current!.setSend(busIndex, {
            kind: u.source.kind,
            index: u.source.index,
            levelDb: clampMusicianFaderLevelDb(u.levelDb),
            dragStartLevelDb: u.dragStartLevelDb,
            commit: true,
            origin: 'fader',
          });
          if (res.snapshot) lastSnap = res.snapshot;
        }
        if (lastSnap) setSnapshot(lastSnap);
        persistDemo();
        return;
      }

      const results = await Promise.all(
        updates.map((u) =>
          sendWsAction((requestId) => ({
            type: 'mix_set_send',
            requestId,
            busIndex,
            kind: u.source.kind,
            index: u.source.index,
            levelDb: clampMusicianFaderLevelDb(u.levelDb),
            dragStartLevelDb: u.dragStartLevelDb,
            commit: true,
            origin: 'fader',
          })),
        ),
      );
      const lastSnap = results[results.length - 1]?.snapshot;
      if (lastSnap && selectedBusRef.current === busIndex) {
        setSnapshot(lastSnap);
      }
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const setMultipleSendOn = useCallback(
    async (sources: MixSourceInfo[], on: boolean) => {
      if (sources.length === 0) return;
      const busIndex = selectedBusRef.current;

      setSnapshot((prev) => {
        const nextSends = { ...prev.sends };
        for (const s of sources) {
          const cur = nextSends[s.id];
          if (!cur) continue;
          nextSends[s.id] = { ...cur, on };
        }
        return { ...prev, sends: nextSends };
      });

      if (isDemoMode) {
        let lastSnap: MixBusSnapshot | undefined;
        for (const s of sources) {
          const res = demoEngineRef.current!.setSend(busIndex, {
            kind: s.kind,
            index: s.index,
            on,
            commit: true,
            origin: 'fader',
          });
          if (res.snapshot) lastSnap = res.snapshot;
        }
        if (lastSnap) setSnapshot(lastSnap);
        persistDemo();
        return;
      }

      const results = await Promise.all(
        sources.map((s) =>
          sendWsAction((requestId) => ({
            type: 'mix_set_send',
            requestId,
            busIndex,
            kind: s.kind,
            index: s.index,
            on,
            commit: true,
            origin: 'fader',
          })),
        ),
      );
      const lastSnap = results[results.length - 1]?.snapshot;
      if (lastSnap && selectedBusRef.current === busIndex) {
        setSnapshot(lastSnap);
      }
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const saveCustomGroup = useCallback((group: MixCustomGroup) => {
    const busIndex = selectedBusRef.current;
    setCustomGroupsByBus((prev) => {
      const next = upsertCustomGroupForBus(prev, busIndex, group);
      customGroupsByBusRef.current = next;
      return next;
    });
  }, []);

  const deleteCustomGroup = useCallback((groupId: string) => {
    const busIndex = selectedBusRef.current;
    setCustomGroupsByBus((prev) => {
      const next = deleteCustomGroupForBus(prev, busIndex, groupId);
      customGroupsByBusRef.current = next;
      return next;
    });
  }, []);

  const dragMaster = useCallback(
    (levelDb: number) => {
      const busIndex = selectedBusRef.current;
      const clamped = clampMusicianFaderLevelDb(levelDb);

      setSnapshot((prev) => ({ ...prev, masterDb: clamped }));

      const now = Date.now();
      const last = lastDragSendMsRef.current['master'] ?? 0;
      if (now - last < FADER_THROTTLE_MS) {
        return;
      }
      lastDragSendMsRef.current['master'] = now;

      if (isDemoMode) {
        demoEngineRef.current!.setMaster(busIndex, { levelDb: clamped });
      } else {
        sendWs({
          type: 'mix_set_master',
          busIndex,
          levelDb: clamped,
        });
      }
    },
    [isDemoMode, sendWs],
  );

  const commitMaster = useCallback(
    async (levelDb: number) => {
      const busIndex = selectedBusRef.current;
      const clamped = clampMusicianFaderLevelDb(levelDb);
      lastDragSendMsRef.current['master'] = Date.now();

      setSnapshot((prev) => ({ ...prev, masterDb: clamped }));

      if (isDemoMode) {
        const res = demoEngineRef.current!.setMaster(busIndex, { levelDb: clamped });
        if (res.snapshot) setSnapshot(res.snapshot);
        persistDemo();
        return;
      }

      const res = await sendWsAction((requestId) => ({
        type: 'mix_set_master',
        requestId,
        busIndex,
        levelDb: clamped,
      }));
      if (res.snapshot && selectedBusRef.current === busIndex) {
        setSnapshot(res.snapshot);
      }
    },
    [isDemoMode, persistDemo, sendWsAction],
  );

  const undoEntry = useCallback(
    async (rollbackId: string) => {
      if (!rollbackId) return;
      const busIndex = selectedBusRef.current;
      setBusy(true);
      try {
        const busInfo = catalogRef.current.buses.find((b) => b.busIndex === busIndex);
        const inferredForBus =
          busIndex === selectedBusRef.current
            ? inferredMeSourceIdsRef.current
            : inferMeSourceIds(busInfo?.name ?? '', catalogRef.current.sources);

        const result = await chatOrchestratorRef.current!.executeUndo(rollbackId, {
          busIndex,
          sources: catalogRef.current.sources,
          prefs: prefsRef.current,
          groupsByBus: customGroupsByBusRef.current,
          inferredMeSourceIds: inferredForBus,
          setPrefs: (next) => {
            prefsRef.current = next;
            setPrefs(next);
          },
          setGroupsByBus: (next) => {
            customGroupsByBusRef.current = next;
            setCustomGroupsByBus(next);
          },
          undoConsole: undoConsoleOnBackend,
        });

        if (selectedBusRef.current !== busIndex) return;

        if (result.kind === 'local_undone') {
          setMessages((prev) => [
            ...markMessageUndoneByRollbackId(prev, rollbackId),
            result.message,
          ]);
          return;
        }

        if (result.kind === 'local_undo_error') {
          setMessages((prev) =>
            result.code === 'ALREADY_UNDONE'
              ? markMessageUndoneByRollbackId(prev, rollbackId)
              : [...prev, result.message],
          );
          return;
        }

        setMessages((prev) => applyUndoResultToMessages(prev, busIndex, rollbackId, result.response));
      } finally {
        setBusy(false);
      }
    },
    [undoConsoleOnBackend],
  );

  const resetToSessionStart = useCallback(async () => {
    const busIndex = selectedBusRef.current;
    setBusy(true);
    try {
      let res: MixActionResponse;
      if (isDemoMode) {
        res = demoEngineRef.current!.resetToSessionStart(busIndex);
        if (res.snapshot) setSnapshot(res.snapshot);
        if (res.history) setHistory(res.history);
        persistDemo();
      } else {
        res = await sendWsAction((requestId) => ({
          type: 'mix_reset',
          requestId,
          busIndex,
        }));
      }
      if (selectedBusRef.current !== busIndex) return;
      if (res.ok) {
        if (res.historyEntry && res.historyEntry.changes.length > 0 && res.historyEntry.rollbackId) {
          chatOrchestratorRef.current?.recordConsoleAction(busIndex, res.historyEntry.rollbackId);
        }
        setMessages((prev) => [
          ...prev,
          {
            id: `con-reset-${Date.now().toString(36)}`,
            role: 'console',
            timestamp: new Date().toISOString(),
            busIndex,
            text:
              res.historyEntry && res.historyEntry.changes.length > 0
                ? `Reset Bus ${busIndex} to start of session (${res.historyEntry.changes.length} send${res.historyEntry.changes.length === 1 ? '' : 's'} restored):`
                : `Bus ${busIndex} is already at start-of-session levels (${formatMixDb(snapshot.masterDb)} master).`,
            changes: res.historyEntry?.changes.slice(0, 8),
            ...(res.historyEntry && res.historyEntry.changes.length > 0
              ? { rollbackId: res.historyEntry.rollbackId, undone: false }
              : {}),
          },
        ]);
      }
    } finally {
      setBusy(false);
    }
  }, [isDemoMode, persistDemo, sendWsAction, snapshot.masterDb]);

  const setMeMappingOverride = useCallback((busIndex: number, sourceIds: string[] | null) => {
    setPrefs((prev) => {
      const nextMap = { ...prev.meMappingByBus };
      if (!sourceIds || sourceIds.length === 0) {
        delete nextMap[busIndex];
      } else {
        nextMap[busIndex] = sourceIds;
      }
      const next = { ...prev, meMappingByBus: nextMap };
      prefsRef.current = next;
      return next;
    });
  }, []);

  const setQuickStepDb = useCallback((quickStepDb: MixQuickStepDb) => {
    setPrefs((prev) => {
      const next = { ...prev, quickStepDb };
      prefsRef.current = next;
      return next;
    });
  }, []);

  const setAutoSendDictation = useCallback((autoSendDictation: boolean) => {
    setPrefs((prev) => ({ ...prev, autoSendDictation }));
  }, []);

  const setHideUnusedChannels = useCallback((hideUnusedChannels: boolean) => {
    setPrefs((prev) => ({ ...prev, hideUnusedChannels }));
  }, []);

  const setDemoMode = useCallback((enabled: boolean) => {
    setPrefs((prev) => ({ ...prev, demoModeOverride: enabled ? 'on' : 'off' }));
    setIsDemoMode(enabled);
    setDemoReason(enabled ? 'Demo Mode enabled' : null);
    if (!enabled) {
      reconnectNonceRef.current += 1;
      setReconnectNonce(reconnectNonceRef.current);
    }
  }, []);

  const clearChatScreen = useCallback(() => {
    setMessages([]);
  }, []);

  const refreshLabels = useCallback(() => {
    if (isDemoMode) {
      setCatalog({ ...demoEngineRef.current!.catalog, updatedAt: new Date().toISOString() });
      setSnapshot(demoEngineRef.current!.getBusSnapshot(selectedBusRef.current));
      return;
    }
    sendWs({ type: 'mix_get_catalog' });
    sendWs({ type: 'mix_get_bus', busIndex: selectedBusRef.current });
  }, [isDemoMode, sendWs]);

  const reconnect = useCallback(() => {
    if (isDemoMode) {
      setDemoMode(false);
      return;
    }
    reconnectNonceRef.current += 1;
    setReconnectNonce(reconnectNonceRef.current);
  }, [isDemoMode, setDemoMode]);

  return {
    isDemoMode,
    demoReason,
    connectionStatus,
    latencyMs,
    catalog,
    activeBus,
    activeBusIndex: prefs.selectedBusIndex,
    snapshot,
    history,
    messages,
    metersBySourceId,
    postFaderMetersBySourceId,
    prefs,
    inferredMeSourceIds,
    effectiveMeSourceIds,
    customGroups,
    busy,
    selectBus,
    submitChat,
    selectClarificationOption,
    triggerQuickAction,
    dragFader,
    commitFader,
    toggleSendOn,
    dragSendPan,
    commitSendPan,
    setSendMode,
    dragMultipleFaders,
    commitMultipleFaders,
    setMultipleSendOn,
    saveCustomGroup,
    deleteCustomGroup,
    dragMaster,
    commitMaster,
    undoEntry,
    resetToSessionStart,
    setMeMappingOverride,
    setQuickStepDb,
    setAutoSendDictation,
    setHideUnusedChannels,
    setDemoMode,
    clearChatScreen,
    refreshLabels,
    reconnect,
    setMetersActive,
  };
}
