import type { RigDocument } from './rig';
import type { StagedPatchEntry } from './patch';
import type {
  MixActionResponse,
  MixBusSnapshot,
  MixCatalog,
  MixChangeSummary,
  MixHistoryEntry,
  MixOrigin,
  MixResolverKind,
  MixSendMode,
  MixSourceKind,
} from '../mix/types';

export type WingPrimitiveValue = string | number | boolean | null;

/**
 * Result of a Behringer WING UDP port 2222 discovery broadcast ("WING?").
 * Format: WING,<ip>,<name>,<model>,<serial>,<firmware>
 */
export interface WingDiscoveryInfo {
  ip: string;
  port: number;
  name: string;
  model: string;
  serial: string;
  firmware: string;
  discoveredAt: string;
  simulated?: boolean;
}

/**
 * Hardware-identity binding between a logical console node in RigDocument
 * (e.g. "stage-wing", "foh-wing") and a physical (or simulated) WING console.
 * Binding by serial number prevents DHCP IP changes from ever swapping consoles.
 */
export interface ConsoleBinding {
  consoleNodeId: string;
  serial: string;
  expectedName: string;
  model?: string;
  mac?: string;
  /** Optional static IP fallback for routed VLANs where UDP broadcast cannot reach */
  staticIp?: string;
  port?: number;
  role?: 'stage' | 'foh' | 'other';
}

export type LiveConsoleConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'syncing'
  | 'live'
  | 'error';

export interface LiveConsoleStatus {
  consoleNodeId: string;
  binding: ConsoleBinding;
  state: LiveConsoleConnectionState;
  mode: 'real' | 'simulator';
  ip?: string;
  port?: number;
  name?: string;
  model?: string;
  serial?: string;
  firmware?: string;
  /** Reflects WING $syscfg.tcplock — when true, the console refuses remote changes */
  tcpLocked?: boolean;
  lastSyncedAt?: string;
  lastChangeAt?: string;
  error?: string;
  stats?: {
    activeInputs: number;
    activeOutputs: number;
    activeChannels: number;
    namedBuses: number;
  };
}

export interface LiveChangeEvent {
  id: string;
  timestamp: string;
  consoleNodeId: string;
  consoleName: string;
  path: string;
  previousValue?: WingPrimitiveValue;
  value: WingPrimitiveValue;
}

export type WingWriteRisk = 'standard' | 'phantom48v' | 'output-routing' | 'headamp-gain';

export interface WingParameterWrite {
  path: string;
  value: string | number | boolean;
  summary: string;
  risk: WingWriteRisk;
}

export interface LivePushConfirmations {
  phantom48v?: boolean;
  outputRouting?: boolean;
  headampOwnership?: boolean;
  acknowledgeDrift?: boolean;
}

export interface LiveDriftConflict {
  consoleNodeId: string;
  consoleName: string;
  path: string;
  expectedValue: WingPrimitiveValue;
  liveValue: WingPrimitiveValue;
  stagedValue: string | number | boolean;
  summary: string;
}

export interface LivePushConsolePlan {
  consoleNodeId: string;
  consoleName: string;
  ready: boolean;
  blocker?: string;
  tcpLocked?: boolean;
  writes: Array<
    WingParameterWrite & {
      liveValue?: WingPrimitiveValue;
      drifted?: boolean;
    }
  >;
}

export interface LivePushPreview {
  previewId: string;
  createdAt: string;
  canPush: boolean;
  blockers: string[];
  consoles: LivePushConsolePlan[];
  conflicts: LiveDriftConflict[];
  risks: {
    touchesPhantom48v: boolean;
    touchesOutputRouting: boolean;
    touchesNonHeadampOwner: boolean;
    hasDriftConflicts: boolean;
  };
  totalWrites: number;
}

export interface LiveRollbackRecord {
  id: string;
  pushedAt: string;
  summary: string;
  consoleNodeIds: string[];
  totalRestorableWrites: number;
  rolledBackAt?: string;
}

export interface LiveArmSessionStatus {
  armed: boolean;
  expiresAt?: string;
  pinConfigured: boolean;
  readOnlyEnforced: boolean;
  lockedOutUntil?: string;
}

export type MeterEntityKind = 'ch' | 'aux' | 'bus' | 'main' | 'mtx';

export interface LiveMeterStageReading {
  /** Short-window peak level in dBFS (floor -90) */
  peakDb: number;
  /** Short-window RMS level in dBFS (floor -90) */
  rmsDb: number;
}

export interface LiveMeterReading {
  kind: MeterEntityKind;
  /** 1-based channel/aux/bus/main/mtx index */
  index: number;
  /** Input / preamp stage (channels & auxes) */
  inputDb: number;
  /** Pre-fader stage peak/RMS dBFS */
  preFaderDb: number;
  /** Post-fader stage peak/RMS dBFS */
  postFaderDb: number;
  /** Short-window peak across primary stage (post-fader for active, pre-fader fallback info in stages) */
  peakDb: number;
  /** Short-window RMS dBFS */
  rmsDb: number;
  /** Optional stage breakdown for detailed diagnostics */
  stages?: {
    input?: LiveMeterStageReading;
    preFader: LiveMeterStageReading;
    postFader: LiveMeterStageReading;
  };
  /** True when peak exceeds signal presence threshold (-60 dBFS) */
  signalPresent: boolean;
  /** True when peak hits or exceeds clip threshold (-0.5 dBFS) */
  clip: boolean;
}

export interface LiveConsoleMeters {
  consoleNodeId: string;
  timestamp: string;
  windowMs: number;
  sampleCount: number;
  readings: LiveMeterReading[];
}

export interface MixMeterReading {
  kind: MixSourceKind;
  /** 1-based channel (1..40) or aux (1..8) index */
  index: number;
  /** Short-window pre-fader peak level in dBFS (floor -90) */
  preFaderDb: number;
  /** Optional short-window post-fader peak level in dBFS (floor -90); absent on older bridges */
  postFaderDb?: number;
}

export type BridgeControlMode = 'read-only' | 'rehearsal' | 'service-lock';

export interface BridgeControlModeInfo {
  mode: BridgeControlMode;
  readOnlyEnforced: boolean;
  updatedAt: string;
  updatedBy: 'boot' | 'booth-ui' | 'agent';
  reason?: string;
}

export interface BridgeAuditChange {
  consoleNodeId: string;
  path: string;
  before: WingPrimitiveValue | undefined;
  after: WingPrimitiveValue;
  summary: string;
}

export interface BridgeAuditEntry {
  id: string;
  rollbackId: string;
  timestamp: string;
  actor: 'agent' | 'booth-ui' | 'undo' | 'musician';
  tier: 1 | 2;
  mode: BridgeControlMode;
  action: string;
  reason: string;
  consoleNodeId: string;
  changes: BridgeAuditChange[];
  revertsRollbackId?: string;
  undoneBy?: string;
  /** Optional 1-based monitor bus index for Phase 3 musician /mix session history */
  busIndex?: number;
  musicianMeta?: {
    origin: MixOrigin;
    requestText: string;
    changes?: MixChangeSummary[];
    resolverSource?: MixResolverKind;
    simulated?: boolean;
  };
}

export interface LiveBridgeHealth {
  bridgeVersion: string;
  mode: 'live' | 'simulator';
  /** Runtime bridge safety mode (defaults to 'read-only' on boot) */
  controlMode: BridgeControlMode;
  controlModeUpdatedAt?: string;
  controlModeReason?: string;
  /** True when the bridge was started in strict --read-only mode (disables all console writes) */
  readOnlyEnforced: boolean;
  pinConfigured: boolean;
  uptimeSec: number;
  connectedClients: number;
  meterSubscribers?: number;
  meterStreamingActive?: boolean;
  consoles: LiveConsoleStatus[];
  discoveredConsoles: WingDiscoveryInfo[];
  recentChanges: LiveChangeEvent[];
  rollbacks: LiveRollbackRecord[];
  /** Recent persistent audit entries for the Activity Feed & Undo drawer */
  auditEntries?: BridgeAuditEntry[];
}

export type BridgeServerMessage =
  | {
      type: 'hello';
      health: LiveBridgeHealth;
      rig: RigDocument;
      session: LiveArmSessionStatus;
      auditEntries?: BridgeAuditEntry[];
    }
  | {
      type: 'rig_state';
      rig: RigDocument;
      source: 'live-console' | 'layer2-edit' | 'initial';
      consoleNodeId?: string;
      updatedAt: string;
    }
  | {
      type: 'health';
      health: LiveBridgeHealth;
    }
  | {
      type: 'control_mode';
      controlMode: BridgeControlModeInfo;
    }
  | {
      type: 'mode_result';
      requestId: string;
      ok: boolean;
      error?: string;
      controlMode: BridgeControlModeInfo;
    }
  | {
      type: 'audit_entry';
      entry: BridgeAuditEntry;
    }
  | {
      type: 'audit_history';
      entries: BridgeAuditEntry[];
    }
  | {
      type: 'undo_result';
      requestId: string;
      ok: boolean;
      error?: string;
      rollbackId?: string;
      revertedRollbackId: string;
      restoredWrites?: number;
      auditEntry?: BridgeAuditEntry;
    }
  | {
      type: 'live_change';
      event: LiveChangeEvent;
    }
  | {
      type: 'meters';
      consoles: LiveConsoleMeters[];
    }
  | {
      type: 'arm_status';
      session: LiveArmSessionStatus;
      message?: string;
    }
  | {
      type: 'push_preview';
      requestId: string;
      preview: LivePushPreview;
    }
  | {
      type: 'push_result';
      requestId: string;
      ok: boolean;
      error?: string;
      pushedConsoleIds?: string[];
      totalWrites?: number;
      rollback?: LiveRollbackRecord;
    }
  | {
      type: 'rollback_result';
      requestId: string;
      ok: boolean;
      error?: string;
      rollbackId: string;
      restoredWrites?: number;
    }
  | {
      type: 'mix_catalog';
      requestId?: string;
      catalog: MixCatalog;
    }
  | {
      type: 'mix_bus_state';
      requestId?: string;
      busIndex: number;
      snapshot: MixBusSnapshot;
      history: MixHistoryEntry[];
    }
  | {
      type: 'mix_action_result';
      requestId: string;
      result: MixActionResponse;
    }
  | {
      type: 'mix_bus_updated';
      busIndex: number;
      snapshot: MixBusSnapshot;
      historyEntry?: MixHistoryEntry;
    }
  | {
      type: 'mix_meters';
      consoleNodeId: string;
      timestamp: string;
      readings: MixMeterReading[];
    }
  | {
      type: 'error';
      code: string;
      message: string;
    }
  | {
      type: 'pong';
      ts: number;
    };

export type BridgeClientMessage =
  | { type: 'ping'; ts: number }
  | { type: 'discover' }
  | { type: 'sync_now'; consoleNodeId?: string }
  | { type: 'subscribe_meters'; intervalMs?: number }
  | { type: 'unsubscribe_meters' }
  | {
      type: 'mix_get_catalog';
      requestId?: string;
    }
  | {
      type: 'mix_get_bus';
      requestId?: string;
      busIndex: number;
    }
  | {
      type: 'mix_set_send';
      requestId?: string;
      busIndex: number;
      kind: MixSourceKind;
      index: number;
      levelDb?: number;
      on?: boolean;
      pan?: number;
      mode?: MixSendMode;
      path?: string;
      commit?: boolean;
      dragStartLevelDb?: number;
      origin?: MixOrigin;
      requestText?: string;
    }
  | {
      type: 'mix_set_master';
      requestId?: string;
      busIndex: number;
      levelDb: number;
      path?: string;
    }
  | {
      type: 'mix_chat';
      requestId: string;
      busIndex: number;
      text: string;
      meSourceIds?: string[];
      stepSizeDb?: number;
      origin?: MixOrigin;
    }
  | {
      type: 'mix_undo';
      requestId: string;
      busIndex: number;
      rollbackId: string;
    }
  | {
      type: 'mix_reset';
      requestId: string;
      busIndex: number;
    }
  | {
      type: 'bind_console';
      binding: ConsoleBinding;
    }
  | {
      type: 'unbind_console';
      consoleNodeId: string;
    }
  | {
      type: 'update_layer2_rig';
      rig: RigDocument;
    }
  | {
      type: 'setup_pin';
      newPin: string;
      currentPin?: string;
    }
  | {
      type: 'arm_session';
      pin: string;
    }
  | {
      type: 'disarm_session';
    }
  | {
      type: 'set_control_mode';
      requestId?: string;
      mode: BridgeControlMode;
      reason?: string;
      pin?: string;
    }
  | {
      type: 'get_audit_history';
      limit?: number;
    }
  | {
      type: 'undo_audit';
      requestId: string;
      rollbackId: string;
      reason?: string;
    }
  | {
      type: 'preview_push';
      requestId: string;
      entries: StagedPatchEntry[];
      headampOwnerConsoleId?: string;
      /** Map of consoleNodeId -> { dottedPath: expectedValueFromUI } for external desk drift detection */
      expectedValues?: Record<string, Record<string, WingPrimitiveValue>>;
    }
  | {
      type: 'execute_push';
      requestId: string;
      entries: StagedPatchEntry[];
      headampOwnerConsoleId?: string;
      expectedValues?: Record<string, Record<string, WingPrimitiveValue>>;
      confirmations: LivePushConfirmations;
    }
  | {
      type: 'rollback_push';
      requestId: string;
      rollbackId: string;
    }
  | {
      /** Simulator-only test helper to trigger a simulated desk knob/label change */
      type: 'sim_mutate';
      consoleNodeId: string;
      path: string;
      value: string | number | boolean;
    };
