import crypto from 'node:crypto';
import type {
  BridgeAuditChange,
  BridgeAuditEntry,
  BridgeControlMode,
  BridgeControlModeInfo,
  LiveConsoleStatus,
  LiveDriftConflict,
  WingPrimitiveValue,
} from '../../src/schema/live';
import type { PathAuditIssue, StagedPatchEntry } from '../../src/schema/patch';
import type { PortGroupCode, RigDocument } from '../../src/schema/rig';
import { compileStagedEntriesToWingBatches } from '../../src/parser/wingPatchCompiler';
import { inferConsoleLinkConfig, verifyRigPaths } from '../../src/parser/snapVerifier';
import type { AuditLogStore } from '../store/auditLog';

export const TIER1_MAX_FADER_DELTA_DB = 6;
export const WING_FADER_MIN_DB = -90;
export const WING_FADER_MAX_DB = 10;
export const WING_INFINITY_DB = -144;
export const WING_PREAMP_MIN_DB = -18;
export const WING_PREAMP_MAX_DB = 60;
export const DEFAULT_CONFIRM_TOKEN_TTL_MS = 5 * 60 * 1000;

export interface WriteServiceConsoleHandle {
  consoleNodeId: string;
  consoleName: string;
  state: LiveConsoleStatus['state'];
  isSynced: boolean;
  isTcpLocked: boolean;
  getParameterValue: (dottedPath: string) => WingPrimitiveValue | undefined;
  writeParametersAndConfirm: (
    writes: Array<{ path: string; value: string | number | boolean }>,
  ) => Promise<{ ok: true; written: number } | { ok: false; error: string }>;
}

export interface WriteServiceAdapter {
  isReadOnlyEnforced: () => boolean;
  getRigDocument: () => RigDocument;
  getConsoleHandle: (consoleNodeId: string) => WriteServiceConsoleHandle | undefined;
  auditLog: AuditLogStore;
  onControlModeChanged?: (info: BridgeControlModeInfo) => void;
  onAuditEntryAppended?: (entry: BridgeAuditEntry) => void;
  /** Optional override for confirmToken TTL in ms (default 5 minutes) */
  confirmTokenTtlMs?: number;
}

export interface WriteErrorResult {
  ok: false;
  status: number;
  code: string;
  error: string;
  escalateToTier2?: boolean;
  details?: Record<string, unknown>;
}

export interface Tier1WriteSuccess {
  ok: true;
  rollbackId: string;
  consoleNodeId: string;
  changes: BridgeAuditChange[];
  auditEntry: BridgeAuditEntry;
}

export type Tier1WriteResult = Tier1WriteSuccess | WriteErrorResult;

export interface Tier1MuteInput {
  consoleNodeId: string;
  kind: string;
  index: number;
  muted: boolean;
  reason: string;
}

export interface Tier1FaderInput {
  consoleNodeId: string;
  kind: string;
  index: number;
  levelDb?: number;
  deltaDb?: number;
  reason: string;
}

export interface Tier1BusSendInput {
  consoleNodeId: string;
  kind: string;
  index: number;
  busIndex: number;
  on?: boolean;
  levelDb?: number;
  deltaDb?: number;
  reason: string;
}

export interface Tier1ProcessingInput {
  consoleNodeId: string;
  index: number;
  gateOn?: boolean;
  dynOn?: boolean;
  preInsertOn?: boolean;
  postInsertOn?: boolean;
  reason: string;
}

export type Tier2Operation =
  | {
      type: 'phantom48v';
      consoleNodeId: string;
      group: PortGroupCode;
      slot: number;
      enabled: boolean;
    }
  | {
      type: 'preamp_gain';
      consoleNodeId: string;
      group: PortGroupCode;
      slot: number;
      gainDb: number;
    }
  | {
      type: 'fader_jump';
      consoleNodeId: string;
      kind: 'ch' | 'aux' | 'bus' | 'main' | 'mtx' | 'dca';
      index: number;
      levelDb: number;
    }
  | {
      type: 'send_jump';
      consoleNodeId: string;
      kind: 'ch' | 'aux';
      index: number;
      busIndex: number;
      on?: boolean;
      levelDb?: number;
    }
  | {
      type: 'master_mute';
      consoleNodeId: string;
      kind: 'main' | 'mtx' | 'dca';
      index: number;
      muted: boolean;
    }
  | {
      type: 'linked_route';
      entries: StagedPatchEntry[];
      headampOwnerConsoleId?: string;
      expectedValues?: Record<string, Record<string, WingPrimitiveValue>>;
    };

export interface Tier2StageInput {
  operations?: Tier2Operation[];
  /** Optional shorthand for staging linked StagedPatchEntry[] directly */
  entries?: StagedPatchEntry[];
  headampOwnerConsoleId?: string;
  expectedValues?: Record<string, Record<string, WingPrimitiveValue>>;
  summary?: string;
}

export interface Tier2RiskFlags {
  touchesPhantom48v: boolean;
  touchesOutputRouting: boolean;
  touchesLargeGainJump: boolean;
  touchesMasterOrDcaMute: boolean;
  touchesNonHeadampOwner: boolean;
  hasDriftConflicts: boolean;
}

export interface Tier2PreviewWrite {
  consoleNodeId: string;
  consoleName: string;
  path: string;
  before: WingPrimitiveValue | undefined;
  after: string | number | boolean;
  summary: string;
  drifted?: boolean;
}

export interface Tier2StagePreview {
  summary: string;
  action: string;
  headampOwnerConsoleId: string;
  consoleNodeIds: string[];
  writes: Tier2PreviewWrite[];
  risks: Tier2RiskFlags;
  requiredConfirmations: string[];
  conflicts: LiveDriftConflict[];
  pathWarnings: PathAuditIssue[];
  totalWrites: number;
}

export interface Tier2StageSuccess {
  ok: true;
  confirmToken: string;
  expiresAt: string;
  preview: Tier2StagePreview;
}

export type Tier2StageResult = Tier2StageSuccess | WriteErrorResult;

export interface Tier2ConfirmInput {
  confirmToken: string;
  reason: string;
  confirmPhantom48v?: boolean;
  confirmOutputRouting?: boolean;
  confirmLargeGainJump?: boolean;
  confirmMasterOrDcaMute?: boolean;
  confirmNonHeadampOwner?: boolean;
  acknowledgeDrift?: boolean;
}

export interface Tier2ConfirmSuccess {
  ok: true;
  rollbackId: string;
  consoleNodeId: string;
  changes: BridgeAuditChange[];
  auditEntry: BridgeAuditEntry;
}

export type Tier2ConfirmResult = Tier2ConfirmSuccess | WriteErrorResult;

export interface UndoActionInput {
  rollbackId: string;
  reason?: string;
  actorSource: 'agent' | 'booth-ui';
  isPinArmed?: boolean;
}

export interface UndoActionSuccess {
  ok: true;
  rollbackId: string;
  revertedRollbackId: string;
  restoredWrites: number;
  changes: BridgeAuditChange[];
  auditEntry: BridgeAuditEntry;
}

export type UndoActionResult = UndoActionSuccess | WriteErrorResult;

export interface ControlModeChangeResult {
  ok: boolean;
  status: number;
  error?: string;
  controlMode: BridgeControlModeInfo;
}

interface StoredTier2Plan {
  token: string;
  createdAtMs: number;
  expiresAtMs: number;
  used: boolean;
  action: string;
  summary: string;
  risks: Tier2RiskFlags;
  writes: Array<{
    consoleNodeId: string;
    path: string;
    value: string | number | boolean;
    baselineBefore: WingPrimitiveValue | undefined;
    summary: string;
  }>;
}

const VALID_PORT_GROUPS = new Set<string>([
  'LCL',
  'AUX',
  'A',
  'B',
  'C',
  'SC',
  'USB',
  'CRD',
  'MOD',
  'PLAY',
  'AES',
  'USR',
  'OSC',
]);

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function valuesDiffer(a: WingPrimitiveValue | undefined, b: WingPrimitiveValue | undefined): boolean {
  if (a === b) return false;
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) > 0.001;
  }
  return true;
}

function isValidIndex(kind: string, index: number): boolean {
  if (!Number.isInteger(index) || index < 1) return false;
  switch (kind) {
    case 'ch':
      return index <= 40;
    case 'aux':
      return index <= 8;
    case 'bus':
      return index <= 16;
    case 'main':
      return index <= 4;
    case 'mtx':
      return index <= 8;
    case 'dca':
      return index <= 16;
    default:
      return false;
  }
}

function isValidSlot(group: string, slot: number): boolean {
  if (!Number.isInteger(slot) || slot < 1) return false;
  if (!VALID_PORT_GROUPS.has(group.toUpperCase())) return false;
  return slot <= 64;
}

/**
 * Unified Phase 2 write, safety-mode, Tier 1, Tier 2 staged confirmToken, and Undo service.
 * Shared across authenticated REST `/api/v1/*`, Streamable HTTP `/mcp`, and Booth UI `/ws`.
 */
export class BridgeWriteService {
  private readonly adapter: WriteServiceAdapter;
  private readonly confirmTokenTtlMs: number;
  private controlModeInfo: BridgeControlModeInfo;
  private readonly stagedPlans = new Map<string, StoredTier2Plan>();

  constructor(adapter: WriteServiceAdapter) {
    this.adapter = adapter;
    this.confirmTokenTtlMs = Math.max(
      100,
      adapter.confirmTokenTtlMs ?? DEFAULT_CONFIRM_TOKEN_TTL_MS,
    );
    this.controlModeInfo = {
      mode: 'read-only',
      readOnlyEnforced: adapter.isReadOnlyEnforced(),
      updatedAt: new Date().toISOString(),
      updatedBy: 'boot',
      reason: adapter.isReadOnlyEnforced()
        ? 'Bridge started with --read-only hard lock.'
        : 'Default safe read-only mode on boot.',
    };
  }

  getControlModeInfo(): BridgeControlModeInfo {
    return {
      ...this.controlModeInfo,
      readOnlyEnforced: this.adapter.isReadOnlyEnforced(),
    };
  }

  getControlMode(): BridgeControlMode {
    return this.adapter.isReadOnlyEnforced() ? 'read-only' : this.controlModeInfo.mode;
  }

  /**
   * Agent-initiated mode change: STRICTLY read or de-escalate only.
   * Agents can NEVER escalate into `rehearsal` and can NEVER unlock `service-lock`.
   */
  setControlModeByAgent(targetMode: BridgeControlMode, reason?: string): ControlModeChangeResult {
    const current = this.getControlMode();

    if (this.adapter.isReadOnlyEnforced()) {
      return {
        ok: false,
        status: 403,
        error: 'Bridge was started with --read-only; runtime mode is permanently locked to read-only.',
        controlMode: this.getControlModeInfo(),
      };
    }

    if (targetMode === 'rehearsal') {
      return {
        ok: false,
        status: 403,
        error:
          'Agents cannot escalate bridge control mode into rehearsal. A PIN-authenticated booth UI operator must enable rehearsal mode.',
        controlMode: this.getControlModeInfo(),
      };
    }

    if (current === 'service-lock' && targetMode !== 'service-lock') {
      return {
        ok: false,
        status: 403,
        error:
          'Agents cannot unlock service-lock. A PIN-authenticated booth UI operator must unlock service-lock.',
        controlMode: this.getControlModeInfo(),
      };
    }

    const nextInfo: BridgeControlModeInfo = {
      mode: targetMode,
      readOnlyEnforced: false,
      updatedAt: new Date().toISOString(),
      updatedBy: 'agent',
      reason: reason?.trim() || `Agent safety lock set to ${targetMode}.`,
    };
    this.controlModeInfo = nextInfo;
    this.adapter.onControlModeChanged?.(this.getControlModeInfo());
    return { ok: true, status: 200, controlMode: this.getControlModeInfo() };
  }

  /**
   * Booth UI-initiated mode change over WebSocket:
   * - Hard `--read-only` cannot be changed.
   * - Dropping down (rehearsal -> service-lock / read-only, or read-only -> service-lock)
   *   works in 1 click WITHOUT requiring a PIN.
   * - Escalating into `rehearsal` or unlocking `service-lock` REQUIRES a PIN-armed booth UI session.
   */
  setControlModeByBoothUi(
    targetMode: BridgeControlMode,
    isPinArmed: boolean,
    reason?: string,
  ): ControlModeChangeResult {
    const current = this.getControlMode();

    if (this.adapter.isReadOnlyEnforced()) {
      return {
        ok: false,
        status: 403,
        error: 'Bridge was started with --read-only; runtime mode is permanently locked to read-only.',
        controlMode: this.getControlModeInfo(),
      };
    }

    const needsPin =
      targetMode === 'rehearsal' || (current === 'service-lock' && targetMode !== 'service-lock');

    if (needsPin && !isPinArmed) {
      return {
        ok: false,
        status: 403,
        error:
          current === 'service-lock'
            ? 'PIN arming is required to unlock Service Lock.'
            : 'PIN arming is required to escalate bridge mode into Rehearsal.',
        controlMode: this.getControlModeInfo(),
      };
    }

    const nextInfo: BridgeControlModeInfo = {
      mode: targetMode,
      readOnlyEnforced: false,
      updatedAt: new Date().toISOString(),
      updatedBy: 'booth-ui',
      reason:
        reason?.trim() ||
        (targetMode === 'service-lock'
          ? 'Booth UI engaged Service Lock kill switch.'
          : targetMode === 'read-only'
            ? 'Booth UI returned bridge to Read-Only mode.'
            : 'Booth UI PIN-armed Rehearsal mode.'),
    };
    this.controlModeInfo = nextInfo;
    this.adapter.onControlModeChanged?.(this.getControlModeInfo());
    return { ok: true, status: 200, controlMode: this.getControlModeInfo() };
  }

  private checkAgentWriteMode(): WriteErrorResult | null {
    if (this.adapter.isReadOnlyEnforced()) {
      return {
        ok: false,
        status: 403,
        code: 'READ_ONLY_ENFORCED',
        error: 'Bridge was started with --read-only; all console writes are permanently disabled.',
      };
    }
    const mode = this.getControlMode();
    if (mode !== 'rehearsal') {
      return {
        ok: false,
        status: 403,
        code: mode === 'service-lock' ? 'SERVICE_LOCK_ACTIVE' : 'READ_ONLY_MODE',
        error:
          mode === 'service-lock'
            ? 'Bridge is in service-lock mode; all agent and high-risk console writes are blocked.'
            : 'Bridge is in read-only mode; a booth operator must enable rehearsal mode before writes are permitted.',
      };
    }
    return null;
  }

  private checkConsoleReady(
    consoleNodeId: string,
  ): { ok: true; handle: WriteServiceConsoleHandle } | WriteErrorResult {
    const id = consoleNodeId?.trim();
    if (!id) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_CONSOLE',
        error: 'consoleNodeId is required.',
      };
    }
    const handle = this.adapter.getConsoleHandle(id);
    if (!handle) {
      return {
        ok: false,
        status: 404,
        code: 'CONSOLE_NOT_FOUND',
        error: `Console "${id}" is not bound on this bridge.`,
      };
    }
    if (handle.state !== 'live' || !handle.isSynced) {
      return {
        ok: false,
        status: 409,
        code: 'CONSOLE_NOT_LIVE',
        error: `Console "${handle.consoleName}" (${id}) is currently ${handle.state} and must be live & synced before writing.`,
      };
    }
    if (handle.isTcpLocked) {
      return {
        ok: false,
        status: 409,
        code: 'CONSOLE_TCP_LOCKED',
        error: `Console "${handle.consoleName}" (${id}) has $syscfg.tcplock ON; desk is blocking remote writes.`,
      };
    }
    return { ok: true, handle };
  }

  private requireReason(reason: string | undefined): WriteErrorResult | null {
    if (!reason || !reason.trim()) {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_REASON',
        error: 'A non-empty "reason" is required for every live console write.',
      };
    }
    return null;
  }

  // =========================================================================
  // Tier 1 Structured Live Mix Controls
  // =========================================================================

  async tier1SetMute(input: Tier1MuteInput): Promise<Tier1WriteResult> {
    const reasonErr = this.requireReason(input.reason);
    if (reasonErr) return reasonErr;

    const kind = (input.kind ?? '').trim().toLowerCase();
    if (kind === 'main' || kind === 'mtx' || kind === 'dca') {
      return {
        ok: false,
        status: 403,
        code: 'TIER2_REQUIRED',
        escalateToTier2: true,
        error: `Muting ${kind.toUpperCase()} strips is a Tier 2 high-risk operation. Stage via POST /api/v1/tier2/stage (MCP: stage_high_risk_change) with operation type "master_mute" and confirmMasterOrDcaMute: true.`,
      };
    }

    if (kind !== 'ch' && kind !== 'aux' && kind !== 'bus') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_STRIP_KIND',
        error: `Unsupported Tier 1 mute kind "${input.kind}". Allowed: ch, aux, bus.`,
      };
    }

    if (!isValidIndex(kind, input.index)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INDEX',
        error: `Invalid ${kind} index ${input.index}.`,
      };
    }

    const modeErr = this.checkAgentWriteMode();
    if (modeErr) return modeErr;

    const ready = this.checkConsoleReady(input.consoleNodeId);
    if (!ready.ok) return ready;

    const path = `${kind}.${input.index}.mute`;
    const before = ready.handle.getParameterValue(path);
    const after = Boolean(input.muted);
    const summary = `${after ? 'Mute' : 'Unmute'} ${kind.toUpperCase()} ${input.index}`;

    const writeRes = await ready.handle.writeParametersAndConfirm([{ path, value: after }]);
    if (!writeRes.ok) {
      return {
        ok: false,
        status: 502,
        code: 'WRITE_FAILED',
        error: `Failed to write ${path} on ${ready.handle.consoleName}: ${writeRes.error}`,
      };
    }

    const changes: BridgeAuditChange[] = [
      {
        consoleNodeId: ready.handle.consoleNodeId,
        path,
        before,
        after,
        summary,
      },
    ];

    const auditEntry = this.adapter.auditLog.append({
      actor: 'agent',
      tier: 1,
      mode: this.getControlMode(),
      action: 'tier1.mute',
      reason: input.reason.trim(),
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
    });
    this.adapter.onAuditEntryAppended?.(auditEntry);

    return {
      ok: true,
      rollbackId: auditEntry.rollbackId,
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
      auditEntry,
    };
  }

  async tier1SetFader(input: Tier1FaderInput): Promise<Tier1WriteResult> {
    const reasonErr = this.requireReason(input.reason);
    if (reasonErr) return reasonErr;

    const kind = (input.kind ?? '').trim().toLowerCase();
    if (kind === 'main' || kind === 'mtx' || kind === 'dca') {
      return {
        ok: false,
        status: 403,
        code: 'TIER2_REQUIRED',
        escalateToTier2: true,
        error: `Adjusting ${kind.toUpperCase()} faders requires Tier 2 staging (operation type "fader_jump").`,
      };
    }

    if (kind !== 'ch' && kind !== 'aux' && kind !== 'bus') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_STRIP_KIND',
        error: `Unsupported Tier 1 fader kind "${input.kind}". Allowed: ch, aux, bus.`,
      };
    }

    if (!isValidIndex(kind, input.index)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INDEX',
        error: `Invalid ${kind} index ${input.index}.`,
      };
    }

    if (input.levelDb === undefined && input.deltaDb === undefined) {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_LEVEL',
        error: 'Provide either "levelDb" (absolute) or "deltaDb" (relative) for a fader change.',
      };
    }

    if (
      (input.levelDb !== undefined && !Number.isFinite(input.levelDb)) ||
      (input.deltaDb !== undefined && !Number.isFinite(input.deltaDb))
    ) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_NUMBER',
        error: 'levelDb / deltaDb must be finite numbers.',
      };
    }

    const modeErr = this.checkAgentWriteMode();
    if (modeErr) return modeErr;

    const ready = this.checkConsoleReady(input.consoleNodeId);
    if (!ready.ok) return ready;

    const path = `${kind}.${input.index}.fdr`;
    const before = ready.handle.getParameterValue(path);
    if (typeof before !== 'number' || !Number.isFinite(before)) {
      return {
        ok: false,
        status: 400,
        code: 'CURRENT_LEVEL_UNAVAILABLE',
        error: `Cannot read current live fader value at ${path} on ${ready.handle.consoleName}; refusing blind move.`,
      };
    }

    const rawTarget =
      input.levelDb !== undefined ? input.levelDb : before + (input.deltaDb ?? 0);
    const targetDb = round1(rawTarget);

    if (targetDb < WING_FADER_MIN_DB || targetDb > WING_FADER_MAX_DB) {
      return {
        ok: false,
        status: 400,
        code: 'OUT_OF_RANGE',
        error: `Requested fader level ${targetDb} dB is outside Tier 1 range [${WING_FADER_MIN_DB}, +${WING_FADER_MAX_DB}] dB.`,
      };
    }

    const delta = round1(targetDb - before);
    if (Math.abs(delta) > TIER1_MAX_FADER_DELTA_DB + 0.001) {
      return {
        ok: false,
        status: 403,
        code: 'TIER2_REQUIRED',
        escalateToTier2: true,
        error: `Fader move of ${delta > 0 ? '+' : ''}${delta} dB (${round1(before)} dB -> ${targetDb} dB) exceeds the Tier 1 ±${TIER1_MAX_FADER_DELTA_DB} dB safety cap. Stage via POST /api/v1/tier2/stage (MCP: stage_high_risk_change) with operation type "fader_jump".`,
        details: {
          currentDb: round1(before),
          requestedDb: targetDb,
          deltaDb: delta,
          maxTier1DeltaDb: TIER1_MAX_FADER_DELTA_DB,
        },
      };
    }

    const summary = `Set ${kind.toUpperCase()} ${input.index} fader ${round1(before)} dB -> ${targetDb} dB (${delta >= 0 ? '+' : ''}${delta} dB)`;
    const writeRes = await ready.handle.writeParametersAndConfirm([{ path, value: targetDb }]);
    if (!writeRes.ok) {
      return {
        ok: false,
        status: 502,
        code: 'WRITE_FAILED',
        error: `Failed to write ${path} on ${ready.handle.consoleName}: ${writeRes.error}`,
      };
    }

    const changes: BridgeAuditChange[] = [
      {
        consoleNodeId: ready.handle.consoleNodeId,
        path,
        before: round1(before),
        after: targetDb,
        summary,
      },
    ];

    const auditEntry = this.adapter.auditLog.append({
      actor: 'agent',
      tier: 1,
      mode: this.getControlMode(),
      action: 'tier1.fader',
      reason: input.reason.trim(),
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
    });
    this.adapter.onAuditEntryAppended?.(auditEntry);

    return {
      ok: true,
      rollbackId: auditEntry.rollbackId,
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
      auditEntry,
    };
  }

  async tier1SetBusSend(input: Tier1BusSendInput): Promise<Tier1WriteResult> {
    const reasonErr = this.requireReason(input.reason);
    if (reasonErr) return reasonErr;

    const kind = (input.kind ?? '').trim().toLowerCase();
    if (kind !== 'ch' && kind !== 'aux') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_STRIP_KIND',
        error: `Unsupported Tier 1 bus send source kind "${input.kind}". Allowed: ch, aux.`,
      };
    }

    if (!isValidIndex(kind, input.index)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INDEX',
        error: `Invalid ${kind} index ${input.index}.`,
      };
    }

    if (!isValidIndex('bus', input.busIndex)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_BUS_INDEX',
        error: `Invalid busIndex ${input.busIndex} (expected 1..16).`,
      };
    }

    if (input.on === undefined && input.levelDb === undefined && input.deltaDb === undefined) {
      return {
        ok: false,
        status: 400,
        code: 'NO_CHANGES_REQUESTED',
        error: 'Provide at least one of "on", "levelDb", or "deltaDb" for a bus send update.',
      };
    }

    const modeErr = this.checkAgentWriteMode();
    if (modeErr) return modeErr;

    const ready = this.checkConsoleReady(input.consoleNodeId);
    if (!ready.ok) return ready;

    const writes: Array<{ path: string; value: string | number | boolean }> = [];
    const changes: BridgeAuditChange[] = [];

    if (input.on !== undefined) {
      const onPath = `${kind}.${input.index}.send.${input.busIndex}.on`;
      const beforeOn = ready.handle.getParameterValue(onPath);
      const afterOn = Boolean(input.on);
      writes.push({ path: onPath, value: afterOn });
      changes.push({
        consoleNodeId: ready.handle.consoleNodeId,
        path: onPath,
        before: beforeOn,
        after: afterOn,
        summary: `${afterOn ? 'Enable' : 'Disable'} ${kind.toUpperCase()} ${input.index} -> Bus ${input.busIndex} send`,
      });
    }

    if (input.levelDb !== undefined || input.deltaDb !== undefined) {
      if (
        (input.levelDb !== undefined && !Number.isFinite(input.levelDb)) ||
        (input.deltaDb !== undefined && !Number.isFinite(input.deltaDb))
      ) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_NUMBER',
          error: 'levelDb / deltaDb must be finite numbers.',
        };
      }

      const lvlPath = `${kind}.${input.index}.send.${input.busIndex}.lvl`;
      const beforeLvl = ready.handle.getParameterValue(lvlPath);
      if (typeof beforeLvl !== 'number' || !Number.isFinite(beforeLvl)) {
        return {
          ok: false,
          status: 400,
          code: 'CURRENT_LEVEL_UNAVAILABLE',
          error: `Cannot read current live bus send level at ${lvlPath} on ${ready.handle.consoleName}.`,
        };
      }

      const rawTarget =
        input.levelDb !== undefined ? input.levelDb : beforeLvl + (input.deltaDb ?? 0);
      const targetDb = round1(rawTarget);

      if (targetDb < WING_FADER_MIN_DB || targetDb > WING_FADER_MAX_DB) {
        return {
          ok: false,
          status: 400,
          code: 'OUT_OF_RANGE',
          error: `Requested bus send level ${targetDb} dB is outside Tier 1 range [${WING_FADER_MIN_DB}, +${WING_FADER_MAX_DB}] dB.`,
        };
      }

      const delta = round1(targetDb - beforeLvl);
      if (Math.abs(delta) > TIER1_MAX_FADER_DELTA_DB + 0.001) {
        return {
          ok: false,
          status: 403,
          code: 'TIER2_REQUIRED',
          escalateToTier2: true,
          error: `Bus send level move of ${delta > 0 ? '+' : ''}${delta} dB (${round1(beforeLvl)} dB -> ${targetDb} dB) exceeds the Tier 1 ±${TIER1_MAX_FADER_DELTA_DB} dB safety cap. Stage via POST /api/v1/tier2/stage (MCP: stage_high_risk_change) with operation type "send_jump".`,
          details: {
            currentDb: round1(beforeLvl),
            requestedDb: targetDb,
            deltaDb: delta,
            maxTier1DeltaDb: TIER1_MAX_FADER_DELTA_DB,
          },
        };
      }

      writes.push({ path: lvlPath, value: targetDb });
      changes.push({
        consoleNodeId: ready.handle.consoleNodeId,
        path: lvlPath,
        before: round1(beforeLvl),
        after: targetDb,
        summary: `Set ${kind.toUpperCase()} ${input.index} -> Bus ${input.busIndex} send ${round1(beforeLvl)} dB -> ${targetDb} dB`,
      });
    }

    const writeRes = await ready.handle.writeParametersAndConfirm(writes);
    if (!writeRes.ok) {
      return {
        ok: false,
        status: 502,
        code: 'WRITE_FAILED',
        error: `Failed to update bus send on ${ready.handle.consoleName}: ${writeRes.error}`,
      };
    }

    const auditEntry = this.adapter.auditLog.append({
      actor: 'agent',
      tier: 1,
      mode: this.getControlMode(),
      action: 'tier1.send',
      reason: input.reason.trim(),
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
    });
    this.adapter.onAuditEntryAppended?.(auditEntry);

    return {
      ok: true,
      rollbackId: auditEntry.rollbackId,
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
      auditEntry,
    };
  }

  async tier1SetProcessing(input: Tier1ProcessingInput): Promise<Tier1WriteResult> {
    const reasonErr = this.requireReason(input.reason);
    if (reasonErr) return reasonErr;

    if (!isValidIndex('ch', input.index)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INDEX',
        error: `Invalid channel index ${input.index} (expected 1..40).`,
      };
    }

    const toggles: Array<{ key: 'gate' | 'dyn' | 'preins' | 'postins'; label: string; value: boolean }> =
      [];
    if (input.gateOn !== undefined) toggles.push({ key: 'gate', label: 'Gate', value: Boolean(input.gateOn) });
    if (input.dynOn !== undefined) toggles.push({ key: 'dyn', label: 'Dynamics', value: Boolean(input.dynOn) });
    if (input.preInsertOn !== undefined)
      toggles.push({ key: 'preins', label: 'Pre-Insert', value: Boolean(input.preInsertOn) });
    if (input.postInsertOn !== undefined)
      toggles.push({ key: 'postins', label: 'Post-Insert', value: Boolean(input.postInsertOn) });

    if (toggles.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_CHANGES_REQUESTED',
        error: 'Provide at least one of gateOn, dynOn, preInsertOn, or postInsertOn.',
      };
    }

    const modeErr = this.checkAgentWriteMode();
    if (modeErr) return modeErr;

    const ready = this.checkConsoleReady(input.consoleNodeId);
    if (!ready.ok) return ready;

    const writes: Array<{ path: string; value: boolean }> = [];
    const changes: BridgeAuditChange[] = [];

    for (const t of toggles) {
      const path = `ch.${input.index}.${t.key}.on`;
      const before = ready.handle.getParameterValue(path);
      writes.push({ path, value: t.value });
      changes.push({
        consoleNodeId: ready.handle.consoleNodeId,
        path,
        before,
        after: t.value,
        summary: `${t.value ? 'Enable' : 'Bypass'} CH ${input.index} ${t.label}`,
      });
    }

    const writeRes = await ready.handle.writeParametersAndConfirm(writes);
    if (!writeRes.ok) {
      return {
        ok: false,
        status: 502,
        code: 'WRITE_FAILED',
        error: `Failed to update channel processing on ${ready.handle.consoleName}: ${writeRes.error}`,
      };
    }

    const auditEntry = this.adapter.auditLog.append({
      actor: 'agent',
      tier: 1,
      mode: this.getControlMode(),
      action: 'tier1.processing',
      reason: input.reason.trim(),
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
    });
    this.adapter.onAuditEntryAppended?.(auditEntry);

    return {
      ok: true,
      rollbackId: auditEntry.rollbackId,
      consoleNodeId: ready.handle.consoleNodeId,
      changes,
      auditEntry,
    };
  }

  // =========================================================================
  // Tier 2 Staged Preview + Single-Use 5-Min confirmToken
  // =========================================================================

  stageTier2Change(input: Tier2StageInput): Tier2StageResult {
    this.pruneExpiredTokens();

    const ops: Tier2Operation[] = [...(input.operations ?? [])];
    if (input.entries && input.entries.length > 0) {
      ops.push({
        type: 'linked_route',
        entries: input.entries,
        headampOwnerConsoleId: input.headampOwnerConsoleId,
        expectedValues: input.expectedValues,
      });
    }

    if (ops.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'EMPTY_STAGE',
        error: 'Provide at least one Tier 2 operation or staged patch entry to preview.',
      };
    }

    const rig = this.adapter.getRigDocument();
    const inferredLink = inferConsoleLinkConfig(rig);
    const defaultHeadampOwner =
      input.headampOwnerConsoleId?.trim() || inferredLink.headampOwnerConsoleId;

    const risks: Tier2RiskFlags = {
      touchesPhantom48v: false,
      touchesOutputRouting: false,
      touchesLargeGainJump: false,
      touchesMasterOrDcaMute: false,
      touchesNonHeadampOwner: false,
      hasDriftConflicts: false,
    };

    const plannedWrites: Array<{
      consoleNodeId: string;
      consoleName: string;
      path: string;
      value: string | number | boolean;
      before: WingPrimitiveValue | undefined;
      summary: string;
      drifted?: boolean;
    }> = [];
    const conflicts: LiveDriftConflict[] = [];
    const pathWarnings: PathAuditIssue[] = [];
    const actionTags = new Set<string>();

    const checkConsole = (consoleNodeId: string) => this.checkConsoleReady(consoleNodeId);

    for (const op of ops) {
      switch (op.type) {
        case 'phantom48v': {
          const grp = String(op.group ?? '').toUpperCase();
          if (!isValidSlot(grp, op.slot)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_SLOT',
              error: `Invalid input slot ${op.group}.${op.slot} for +48V phantom power.`,
            };
          }
          const ready = checkConsole(op.consoleNodeId);
          if (!ready.ok) return ready;

          const path = `io.in.${grp}.${op.slot}.vph`;
          const before = ready.handle.getParameterValue(path);
          const after = Boolean(op.enabled);
          risks.touchesPhantom48v = true;
          if (defaultHeadampOwner && ready.handle.consoleNodeId !== defaultHeadampOwner) {
            risks.touchesNonHeadampOwner = true;
          }
          actionTags.add('tier2.phantom48v');
          plannedWrites.push({
            consoleNodeId: ready.handle.consoleNodeId,
            consoleName: ready.handle.consoleName,
            path,
            value: after,
            before,
            summary: `${after ? 'Enable' : 'Disable'} +48V phantom power on ${grp}.${op.slot}`,
          });
          break;
        }

        case 'preamp_gain': {
          const grp = String(op.group ?? '').toUpperCase();
          if (!isValidSlot(grp, op.slot)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_SLOT',
              error: `Invalid input slot ${op.group}.${op.slot} for preamp gain.`,
            };
          }
          if (
            typeof op.gainDb !== 'number' ||
            !Number.isFinite(op.gainDb) ||
            op.gainDb < WING_PREAMP_MIN_DB ||
            op.gainDb > WING_PREAMP_MAX_DB
          ) {
            return {
              ok: false,
              status: 400,
              code: 'OUT_OF_RANGE',
              error: `Preamp gain ${op.gainDb} dB is outside valid range [${WING_PREAMP_MIN_DB}, +${WING_PREAMP_MAX_DB}] dB.`,
            };
          }
          const ready = checkConsole(op.consoleNodeId);
          if (!ready.ok) return ready;

          const path = `io.in.${grp}.${op.slot}.g`;
          const before = ready.handle.getParameterValue(path);
          const after = round1(op.gainDb);
          risks.touchesLargeGainJump = true;
          if (defaultHeadampOwner && ready.handle.consoleNodeId !== defaultHeadampOwner) {
            risks.touchesNonHeadampOwner = true;
          }
          actionTags.add('tier2.preamp_gain');
          plannedWrites.push({
            consoleNodeId: ready.handle.consoleNodeId,
            consoleName: ready.handle.consoleName,
            path,
            value: after,
            before,
            summary: `Set preamp gain ${grp}.${op.slot} to ${after} dB`,
          });
          break;
        }

        case 'fader_jump': {
          if (!isValidIndex(op.kind, op.index)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_INDEX',
              error: `Invalid ${op.kind} index ${op.index} for fader_jump.`,
            };
          }
          if (
            typeof op.levelDb !== 'number' ||
            !Number.isFinite(op.levelDb) ||
            op.levelDb < WING_INFINITY_DB ||
            op.levelDb > WING_FADER_MAX_DB
          ) {
            return {
              ok: false,
              status: 400,
              code: 'OUT_OF_RANGE',
              error: `Fader level ${op.levelDb} dB is outside valid range [${WING_INFINITY_DB}, +${WING_FADER_MAX_DB}] dB.`,
            };
          }
          const ready = checkConsole(op.consoleNodeId);
          if (!ready.ok) return ready;

          const path = `${op.kind}.${op.index}.fdr`;
          const before = ready.handle.getParameterValue(path);
          const after = round1(op.levelDb);
          risks.touchesLargeGainJump = true;
          actionTags.add('tier2.fader_jump');
          plannedWrites.push({
            consoleNodeId: ready.handle.consoleNodeId,
            consoleName: ready.handle.consoleName,
            path,
            value: after,
            before,
            summary: `Jump ${op.kind.toUpperCase()} ${op.index} fader to ${after} dB`,
          });
          break;
        }

        case 'send_jump': {
          if ((op.kind !== 'ch' && op.kind !== 'aux') || !isValidIndex(op.kind, op.index)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_INDEX',
              error: `Invalid ${op.kind} index ${op.index} for send_jump.`,
            };
          }
          if (!isValidIndex('bus', op.busIndex)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_BUS_INDEX',
              error: `Invalid busIndex ${op.busIndex} for send_jump.`,
            };
          }
          if (op.on === undefined && op.levelDb === undefined) {
            return {
              ok: false,
              status: 400,
              code: 'NO_CHANGES_REQUESTED',
              error: 'send_jump requires "on" and/or "levelDb".',
            };
          }
          const ready = checkConsole(op.consoleNodeId);
          if (!ready.ok) return ready;

          actionTags.add('tier2.send_jump');
          if (op.on !== undefined) {
            const onPath = `${op.kind}.${op.index}.send.${op.busIndex}.on`;
            plannedWrites.push({
              consoleNodeId: ready.handle.consoleNodeId,
              consoleName: ready.handle.consoleName,
              path: onPath,
              value: Boolean(op.on),
              before: ready.handle.getParameterValue(onPath),
              summary: `${op.on ? 'Enable' : 'Disable'} ${op.kind.toUpperCase()} ${op.index} -> Bus ${op.busIndex} send`,
            });
          }
          if (op.levelDb !== undefined) {
            if (
              !Number.isFinite(op.levelDb) ||
              op.levelDb < WING_INFINITY_DB ||
              op.levelDb > WING_FADER_MAX_DB
            ) {
              return {
                ok: false,
                status: 400,
                code: 'OUT_OF_RANGE',
                error: `Send level ${op.levelDb} dB is outside valid range [${WING_INFINITY_DB}, +${WING_FADER_MAX_DB}] dB.`,
              };
            }
            const lvlPath = `${op.kind}.${op.index}.send.${op.busIndex}.lvl`;
            const after = round1(op.levelDb);
            risks.touchesLargeGainJump = true;
            plannedWrites.push({
              consoleNodeId: ready.handle.consoleNodeId,
              consoleName: ready.handle.consoleName,
              path: lvlPath,
              value: after,
              before: ready.handle.getParameterValue(lvlPath),
              summary: `Jump ${op.kind.toUpperCase()} ${op.index} -> Bus ${op.busIndex} send to ${after} dB`,
            });
          }
          break;
        }

        case 'master_mute': {
          if (
            (op.kind !== 'main' && op.kind !== 'mtx' && op.kind !== 'dca') ||
            !isValidIndex(op.kind, op.index)
          ) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_INDEX',
              error: `Invalid master_mute target ${op.kind} ${op.index}.`,
            };
          }
          const ready = checkConsole(op.consoleNodeId);
          if (!ready.ok) return ready;

          const path = `${op.kind}.${op.index}.mute`;
          const before = ready.handle.getParameterValue(path);
          const after = Boolean(op.muted);
          risks.touchesMasterOrDcaMute = true;
          actionTags.add('tier2.master_mute');
          plannedWrites.push({
            consoleNodeId: ready.handle.consoleNodeId,
            consoleName: ready.handle.consoleName,
            path,
            value: after,
            before,
            summary: `${after ? 'Mute' : 'Unmute'} ${op.kind.toUpperCase()} ${op.index}`,
          });
          break;
        }

        case 'linked_route': {
          if (!Array.isArray(op.entries) || op.entries.length === 0) {
            return {
              ok: false,
              status: 400,
              code: 'EMPTY_ENTRIES',
              error: 'linked_route requires a non-empty StagedPatchEntry[] array.',
            };
          }

          const batches = compileStagedEntriesToWingBatches(op.entries);
          if (batches.length === 0) {
            return {
              ok: false,
              status: 400,
              code: 'EMPTY_ENTRIES',
              error: 'Staged patch entries compiled to zero parameter writes.',
            };
          }

          const effectiveOwner = op.headampOwnerConsoleId?.trim() || defaultHeadampOwner;
          const expectedValues = op.expectedValues ?? input.expectedValues;
          actionTags.add('tier2.linked_route');

          for (const batch of batches) {
            const ready = checkConsole(batch.consoleNodeId);
            if (!ready.ok) return ready;

            if (batch.touchesPhantom48v) risks.touchesPhantom48v = true;
            if (batch.touchesOutputRouting) risks.touchesOutputRouting = true;
            if (
              batch.touchesHeadampParams &&
              effectiveOwner &&
              batch.consoleNodeId !== effectiveOwner
            ) {
              risks.touchesNonHeadampOwner = true;
            }

            const expectedMap = expectedValues?.[batch.consoleNodeId];
            for (const w of batch.writes) {
              const liveValue = ready.handle.getParameterValue(w.path);
              let drifted = false;
              if (
                expectedMap &&
                Object.prototype.hasOwnProperty.call(expectedMap, w.path) &&
                liveValue !== undefined &&
                valuesDiffer(expectedMap[w.path], liveValue)
              ) {
                drifted = true;
                risks.hasDriftConflicts = true;
                conflicts.push({
                  consoleNodeId: batch.consoleNodeId,
                  consoleName: ready.handle.consoleName,
                  path: w.path,
                  expectedValue: expectedMap[w.path],
                  liveValue,
                  stagedValue: w.value,
                  summary: w.summary,
                });
              }

              if (w.risk === 'headamp-gain') {
                risks.touchesLargeGainJump = true;
              }
              if (/^(main|mtx|dca)\.\d+\.mute$/.test(w.path)) {
                risks.touchesMasterOrDcaMute = true;
              }

              plannedWrites.push({
                consoleNodeId: batch.consoleNodeId,
                consoleName: ready.handle.consoleName,
                path: w.path,
                value: w.value,
                before: liveValue,
                summary: w.summary,
                drifted: drifted || undefined,
              });
            }
          }

          // Run path verifier warnings against current rig + staged entries
          const linkCfg = {
            ...inferredLink,
            headampOwnerConsoleId: effectiveOwner,
          };
          const issues = verifyRigPaths(rig, linkCfg, {}, op.entries);
          for (const issue of issues) {
            if (!pathWarnings.some((existing) => existing.id === issue.id)) {
              pathWarnings.push(issue);
            }
          }
          break;
        }
      }
    }

    if (plannedWrites.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_WRITES',
        error: 'Staged Tier 2 request produced zero parameter writes.',
      };
    }

    const requiredConfirmations: string[] = [];
    if (risks.touchesPhantom48v) requiredConfirmations.push('confirmPhantom48v');
    if (risks.touchesOutputRouting) requiredConfirmations.push('confirmOutputRouting');
    if (risks.touchesLargeGainJump) requiredConfirmations.push('confirmLargeGainJump');
    if (risks.touchesMasterOrDcaMute) requiredConfirmations.push('confirmMasterOrDcaMute');
    if (risks.touchesNonHeadampOwner) requiredConfirmations.push('confirmNonHeadampOwner');
    if (risks.hasDriftConflicts) requiredConfirmations.push('acknowledgeDrift');

    const nowMs = Date.now();
    const expiresAtMs = nowMs + this.confirmTokenTtlMs;
    const confirmToken = crypto.randomBytes(24).toString('base64url');
    const action =
      actionTags.size === 1 ? Array.from(actionTags)[0] : 'tier2.batch';
    const summary =
      input.summary?.trim() ||
      plannedWrites
        .slice(0, 3)
        .map((w) => w.summary)
        .join('; ') + (plannedWrites.length > 3 ? ` (+${plannedWrites.length - 3} more)` : '');

    this.stagedPlans.set(confirmToken, {
      token: confirmToken,
      createdAtMs: nowMs,
      expiresAtMs,
      used: false,
      action,
      summary,
      risks,
      writes: plannedWrites.map((w) => ({
        consoleNodeId: w.consoleNodeId,
        path: w.path,
        value: w.value,
        baselineBefore: w.before,
        summary: w.summary,
      })),
    });

    const uniqueConsoleIds = Array.from(new Set(plannedWrites.map((w) => w.consoleNodeId)));

    return {
      ok: true,
      confirmToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
      preview: {
        summary,
        action,
        headampOwnerConsoleId: defaultHeadampOwner,
        consoleNodeIds: uniqueConsoleIds,
        writes: plannedWrites.map((w) => ({
          consoleNodeId: w.consoleNodeId,
          consoleName: w.consoleName,
          path: w.path,
          before: w.before,
          after: w.value,
          summary: w.summary,
          drifted: w.drifted,
        })),
        risks,
        requiredConfirmations,
        conflicts,
        pathWarnings,
        totalWrites: plannedWrites.length,
      },
    };
  }

  async confirmTier2Change(input: Tier2ConfirmInput): Promise<Tier2ConfirmResult> {
    const reasonErr = this.requireReason(input.reason);
    if (reasonErr) return reasonErr;

    const token = input.confirmToken?.trim();
    if (!token) {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_CONFIRM_TOKEN',
        error: 'A valid confirmToken from stage_high_risk_change is required.',
      };
    }

    const plan = this.stagedPlans.get(token);
    if (!plan) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_CONFIRM_TOKEN',
        error: 'Unknown or invalid confirmToken. Stage the Tier 2 operation again to obtain a fresh preview token.',
      };
    }

    if (plan.used) {
      return {
        ok: false,
        status: 409,
        code: 'CONFIRM_TOKEN_ALREADY_USED',
        error: 'This confirmToken has already been consumed. Tokens are strictly single-use.',
      };
    }

    if (Date.now() > plan.expiresAtMs) {
      this.stagedPlans.delete(token);
      return {
        ok: false,
        status: 400,
        code: 'CONFIRM_TOKEN_EXPIRED',
        error: 'This confirmToken has expired (5-minute TTL). Stage the change again for a fresh preview.',
      };
    }

    const modeErr = this.checkAgentWriteMode();
    if (modeErr) return modeErr;

    // Enforce explicit confirmation booleans matching every triggered risk flag
    const missing: string[] = [];
    if (plan.risks.touchesPhantom48v && !input.confirmPhantom48v) {
      missing.push('confirmPhantom48v');
    }
    if (plan.risks.touchesOutputRouting && !input.confirmOutputRouting) {
      missing.push('confirmOutputRouting');
    }
    if (plan.risks.touchesLargeGainJump && !input.confirmLargeGainJump) {
      missing.push('confirmLargeGainJump');
    }
    if (plan.risks.touchesMasterOrDcaMute && !input.confirmMasterOrDcaMute) {
      missing.push('confirmMasterOrDcaMute');
    }
    if (plan.risks.touchesNonHeadampOwner && !input.confirmNonHeadampOwner) {
      missing.push('confirmNonHeadampOwner');
    }
    if (plan.risks.hasDriftConflicts && !input.acknowledgeDrift) {
      missing.push('acknowledgeDrift');
    }

    if (missing.length > 0) {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_RISK_CONFIRMATION',
        error: `Explicit risk confirmation required: ${missing.join(', ')}.`,
        details: { missingConfirmations: missing },
      };
    }

    // Group writes by console and verify every target console is still live & unlocked
    const writesByConsole = new Map<
      string,
      Array<{
        path: string;
        value: string | number | boolean;
        summary: string;
      }>
    >();

    for (const w of plan.writes) {
      let list = writesByConsole.get(w.consoleNodeId);
      if (!list) {
        list = [];
        writesByConsole.set(w.consoleNodeId, list);
      }
      list.push({ path: w.path, value: w.value, summary: w.summary });
    }

    const handles = new Map<string, WriteServiceConsoleHandle>();
    for (const cid of writesByConsole.keys()) {
      const ready = this.checkConsoleReady(cid);
      if (!ready.ok) return ready;
      handles.set(cid, ready.handle);
    }

    // Snapshot exact live pre-write values right before executing
    const changes: BridgeAuditChange[] = [];
    for (const [cid, list] of writesByConsole.entries()) {
      const handle = handles.get(cid)!;
      for (const w of list) {
        changes.push({
          consoleNodeId: cid,
          path: w.path,
          before: handle.getParameterValue(w.path),
          after: w.value,
          summary: w.summary,
        });
      }
    }

    // Consume single-use token before transmitting so concurrent replays are impossible
    plan.used = true;

    for (const [cid, list] of writesByConsole.entries()) {
      const handle = handles.get(cid)!;
      const res = await handle.writeParametersAndConfirm(
        list.map((w) => ({ path: w.path, value: w.value })),
      );
      if (!res.ok) {
        return {
          ok: false,
          status: 502,
          code: 'WRITE_FAILED',
          error: `Tier 2 write failed on ${handle.consoleName}: ${res.error}`,
        };
      }
    }

    const consoleIds = Array.from(writesByConsole.keys());
    const auditEntry = this.adapter.auditLog.append({
      actor: 'agent',
      tier: 2,
      mode: this.getControlMode(),
      action: plan.action,
      reason: input.reason.trim(),
      consoleNodeId: consoleIds.length === 1 ? consoleIds[0] : 'multi',
      changes,
    });
    this.adapter.onAuditEntryAppended?.(auditEntry);

    return {
      ok: true,
      rollbackId: auditEntry.rollbackId,
      consoleNodeId: auditEntry.consoleNodeId,
      changes,
      auditEntry,
    };
  }

  // =========================================================================
  // Persistent Audit Undo (Agent REST/MCP + Booth UI WS)
  // =========================================================================

  async undoAction(input: UndoActionInput): Promise<UndoActionResult> {
    const targetRollbackId = input.rollbackId?.trim();
    if (!targetRollbackId) {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_ROLLBACK_ID',
        error: 'rollbackId is required to undo an action.',
      };
    }

    if (this.adapter.isReadOnlyEnforced()) {
      return {
        ok: false,
        status: 403,
        code: 'READ_ONLY_ENFORCED',
        error: 'Bridge was started with --read-only; undo writes are disabled.',
      };
    }

    const currentMode = this.getControlMode();
    if (input.actorSource === 'agent') {
      if (currentMode !== 'rehearsal') {
        return {
          ok: false,
          status: 403,
          code: currentMode === 'service-lock' ? 'SERVICE_LOCK_ACTIVE' : 'READ_ONLY_MODE',
          error: `Agent undo is blocked while bridge control mode is "${currentMode}".`,
        };
      }
    } else {
      // Booth UI undo: allowed when not --read-only and PIN-armed
      if (!input.isPinArmed) {
        return {
          ok: false,
          status: 403,
          code: 'PIN_REQUIRED',
          error: 'Booth UI session must be PIN-armed to undo live console writes.',
        };
      }
    }

    const entry = this.adapter.auditLog.findByRollbackId(targetRollbackId);
    if (!entry) {
      return {
        ok: false,
        status: 404,
        code: 'ROLLBACK_NOT_FOUND',
        error: `Audit action with rollbackId "${targetRollbackId}" was not found.`,
      };
    }

    if (entry.undoneBy) {
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_UNDONE',
        error: `Action "${targetRollbackId}" has already been undone by "${entry.undoneBy}".`,
      };
    }

    // Group restorable writes by console (last occurrence of a path restores its earliest before value)
    const restoreByConsole = new Map<
      string,
      Array<{ path: string; value: string | number | boolean; summary: string }>
    >();

    for (const ch of entry.changes) {
      if (
        typeof ch.before !== 'string' &&
        typeof ch.before !== 'number' &&
        typeof ch.before !== 'boolean'
      ) {
        continue;
      }
      let list = restoreByConsole.get(ch.consoleNodeId);
      if (!list) {
        list = [];
        restoreByConsole.set(ch.consoleNodeId, list);
      }
      list.push({
        path: ch.path,
        value: ch.before,
        summary: `Restore ${ch.path} -> ${String(ch.before)}`,
      });
    }

    if (restoreByConsole.size === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NOT_RESTORABLE',
        error: `Audit entry "${targetRollbackId}" has no recorded prior primitive values to restore.`,
      };
    }

    const handles = new Map<string, WriteServiceConsoleHandle>();
    for (const cid of restoreByConsole.keys()) {
      const ready = this.checkConsoleReady(cid);
      if (!ready.ok) return ready;
      handles.set(cid, ready.handle);
    }

    // Snapshot current live values BEFORE restoring prior values
    const undoChanges: BridgeAuditChange[] = [];
    for (const [cid, list] of restoreByConsole.entries()) {
      const handle = handles.get(cid)!;
      for (const w of list) {
        undoChanges.push({
          consoleNodeId: cid,
          path: w.path,
          before: handle.getParameterValue(w.path),
          after: w.value,
          summary: w.summary,
        });
      }
    }

    let restoredWrites = 0;
    for (const [cid, list] of restoreByConsole.entries()) {
      const handle = handles.get(cid)!;
      const res = await handle.writeParametersAndConfirm(
        list.map((w) => ({ path: w.path, value: w.value })),
      );
      if (!res.ok) {
        return {
          ok: false,
          status: 502,
          code: 'UNDO_WRITE_FAILED',
          error: `Undo write failed on ${handle.consoleName}: ${res.error}`,
        };
      }
      restoredWrites += res.written;
    }

    const consoleIds = Array.from(restoreByConsole.keys());
    const auditEntry = this.adapter.auditLog.append({
      actor: 'undo',
      tier: entry.tier,
      mode: currentMode,
      action: 'undo',
      reason:
        input.reason?.trim() ||
        `Undo ${entry.action} (${entry.rollbackId})`,
      consoleNodeId: consoleIds.length === 1 ? consoleIds[0] : 'multi',
      changes: undoChanges,
      revertsRollbackId: entry.rollbackId,
    });
    this.adapter.onAuditEntryAppended?.(auditEntry);

    return {
      ok: true,
      rollbackId: auditEntry.rollbackId,
      revertedRollbackId: entry.rollbackId,
      restoredWrites,
      changes: undoChanges,
      auditEntry,
    };
  }

  private pruneExpiredTokens(nowMs = Date.now()): void {
    for (const [token, plan] of this.stagedPlans.entries()) {
      // Keep recently used tokens briefly so immediate replays receive 409 ALREADY_USED,
      // and purge anything past TTL + 5 minutes.
      if (nowMs > plan.expiresAtMs + 5 * 60 * 1000) {
        this.stagedPlans.delete(token);
      }
    }
  }
}
