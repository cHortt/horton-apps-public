export type MixSourceKind = 'ch' | 'aux';

export type MixOrigin = 'chat' | 'quick-action' | 'fader' | 'undo' | 'reset';

export type MixResolverKind = 'local' | 'webhook' | 'local-llm' | 'simulated-webhook';

export type MixConnectionStatus = 'connected' | 'reconnecting' | 'demo' | 'offline';

export interface MixBusInfo {
  /** 1-based Behringer WING bus index (1..16) */
  busIndex: number;
  /** Console label for this bus (e.g. "Worship Leader", "Keys") */
  name: string;
  /** Behringer WING scribble-strip color index (1..18) */
  col: number;
  /** Behringer WING console icon index */
  icon: number;
  mono: boolean;
  faderDb: number;
  muted: boolean;
  isUnused: boolean;
}

export interface MixSourceInfo {
  /** Stable identifier: "ch:1".."ch:40" or "aux:1".."aux:8" */
  id: string;
  kind: MixSourceKind;
  /** 1-based index (ch: 1..40, aux: 1..8) */
  index: number;
  name: string;
  /** Behringer WING scribble-strip color index (1..18) */
  col: number;
  /** Behringer WING console icon index */
  icon: number;
  isStereo?: boolean;
  /** If part of a linked L/R stereo pair across two strips, partner sourceId */
  stereoPairId?: string;
  /** True when channel is unpatched/unlabeled so "Hide unused/unlabeled channels" can filter it */
  isUnused: boolean;
  tags?: string;
}

export type MixSendMode = 'PRE' | 'POST';

export interface MixSendState {
  sourceId: string;
  kind: MixSourceKind;
  index: number;
  /** Send level in dB (-144 = -∞, normal range -90..+10) */
  levelDb: number;
  /** Send ON state */
  on: boolean;
  /** Stereo pan (-100 = L100, 0 = C, +100 = R100) */
  pan: number;
  /** Behringer WING native send mode ('PRE' = Tap Point, 'POST' = Post-Fader) */
  mode: MixSendMode;
}

export interface MixCustomGroup {
  id: string;
  name: string;
  /** Behringer WING scribble-strip color index (1..12) */
  col: number;
  /** Member sourceIds ("ch:1".."ch:40", "aux:1".."aux:8") */
  sourceIds: string[];
}

export interface MixBusSnapshot {
  busIndex: number;
  masterDb: number;
  sends: Record<string, MixSendState>;
  sessionStartedAt: string;
  updatedAt: string;
}

export interface MixCatalog {
  consoleNodeId: string;
  consoleName: string;
  readOnlyEnforced: boolean;
  tcpLocked?: boolean;
  mode: 'live' | 'simulator' | 'demo';
  buses: MixBusInfo[];
  sources: MixSourceInfo[];
  updatedAt: string;
}

export interface MixChangeSummary {
  sourceId: string;
  kind: MixSourceKind;
  index: number;
  sourceName: string;
  col: number;
  /** Canonical WING dot path, e.g. "ch.11.send.3.lvl" */
  path: string;
  param: 'lvl' | 'on' | 'pan' | 'mode';
  before: number | boolean | MixSendMode;
  after: number | boolean | MixSendMode;
}

export interface MixHistoryEntry {
  id: string;
  rollbackId: string;
  busIndex: number;
  timestamp: string;
  origin: MixOrigin;
  requestText: string;
  summary: string;
  changes: MixChangeSummary[];
  revertsRollbackId?: string;
  undoneBy?: string;
  resolverSource?: MixResolverKind;
  simulated?: boolean;
}

export type MixIntentAction =
  | {
      type: 'adjust_send';
      sourceId: string;
      kind: MixSourceKind;
      index: number;
      deltaDb: number;
    }
  | {
      type: 'set_send';
      sourceId: string;
      kind: MixSourceKind;
      index: number;
      levelDb?: number;
      on?: boolean;
      pan?: number;
      mode?: MixSendMode;
    }
  | {
      type: 'undo';
      rollbackId?: string;
    }
  | {
      type: 'reset_session';
    };

export interface MixClarificationOption {
  label: string;
  sourceIds: string[];
  /** Natural language prompt sent when the musician taps this chip */
  resolvedPrompt: string;
}

export type MixResolveResult =
  | {
      status: 'resolved';
      actions: MixIntentAction[];
      explanation: string;
      resolver: MixResolverKind;
      simulated?: boolean;
      notes?: string[];
    }
  | {
      status: 'ambiguous';
      prompt: string;
      options: MixClarificationOption[];
      resolver: MixResolverKind;
      simulated?: boolean;
    }
  | {
      status: 'unresolved';
      message: string;
      resolver: MixResolverKind;
      simulated?: boolean;
    };

export interface MixIntentContext {
  busIndex: number;
  busName: string;
  sources: MixSourceInfo[];
  sends: Record<string, MixSendState>;
  meSourceIds: string[];
  stepSizeDb?: number;
}

export interface MixIntentResolver {
  readonly name: MixResolverKind;
  resolve(requestText: string, ctx: MixIntentContext): Promise<MixResolveResult>;
}

export interface MixChatMessage {
  id: string;
  role: 'musician' | 'console' | 'system';
  timestamp: string;
  text: string;
  busIndex: number;
  changes?: MixChangeSummary[];
  /** Rollback identifier for mix-changing or local app-setting replies that support inline Undo */
  rollbackId?: string;
  /** True when this bubble supports inline Undo even without console send changes (e.g. Me / custom group edits) */
  canUndo?: boolean;
  /** True once this bubble's applied change has been undone */
  undone?: boolean;
  clarification?: {
    prompt: string;
    options: MixClarificationOption[];
    resolved?: boolean;
  };
  notes?: string[];
  simulated?: boolean;
  error?: boolean;
}

export type MixQuickStepDb = 1 | 2 | 3;

export interface MixPreferences {
  selectedBusIndex: number;
  /** Per-bus custom "Me" channel mapping overrides (sourceIds); absent means auto-inferred */
  meMappingByBus: Record<number, string[]>;
  quickStepDb: MixQuickStepDb;
  autoSendDictation: boolean;
  hideUnusedChannels: boolean;
  /** 'auto' tries bridge on local LAN and falls back to demo; 'on' forces demo; 'off' prefers live */
  demoModeOverride: 'auto' | 'on' | 'off';
}

export interface MixActionResponse {
  ok: boolean;
  busIndex: number;
  code?: string;
  error?: string;
  resolveResult?: MixResolveResult;
  historyEntry?: MixHistoryEntry;
  snapshot?: MixBusSnapshot;
  history?: MixHistoryEntry[];
}
