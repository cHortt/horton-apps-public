import type {
  BridgeAuditChange,
  BridgeAuditEntry,
  BridgeControlMode,
  LiveConsoleStatus,
  WingPrimitiveValue,
} from '../../src/schema/live';
import { inferMeSourceIds } from '../../src/mix/demoData';
import {
  CompositeMixIntentResolver,
  LocalLlmResolver,
  LocalRuleResolver,
} from '../../src/mix/resolver';
import {
  MIX_EAR_SAFETY_MAX_DB,
  MIX_INFINITY_DB,
  MIX_MAX_AUX_INDEX,
  MIX_MAX_BUS_INDEX,
  MIX_MAX_CH_INDEX,
  MIX_MIN_LEVEL_DB,
  buildMusicianMasterPath,
  buildMusicianSendPath,
  clampMusicianFaderLevelDb,
  clampMusicianPan,
  isValidBusIndex,
  isValidMixSendMode,
  validateMusicianMasterPath,
  validateMusicianMasterWrite,
  validateMusicianPath,
  validateMusicianWrite,
} from '../../src/mix/sandbox';
import { formatPanLabel } from '../../src/mix/customGroups';
import { formatMixDb } from '../../src/mix/wingColors';
import type {
  MixActionResponse,
  MixBusInfo,
  MixBusSnapshot,
  MixCatalog,
  MixChangeSummary,
  MixHistoryEntry,
  MixIntentResolver,
  MixOrigin,
  MixSendMode,
  MixSendState,
  MixSourceInfo,
  MixSourceKind,
} from '../../src/mix/types';
import type { AuditLogStore } from '../store/auditLog';
import { WebhookLlmResolver } from './webhookResolver';

export interface MusicianConsoleHandle {
  consoleNodeId: string;
  consoleName: string;
  role?: 'stage' | 'foh' | 'other';
  state: LiveConsoleStatus['state'];
  isSynced: boolean;
  isTcpLocked: boolean;
  getAeData: () => Record<string, unknown> | undefined;
  getParameterValue: (dottedPath: string) => WingPrimitiveValue | undefined;
  writeParametersAndConfirm: (
    writes: Array<{ path: string; value: string | number | boolean }>,
  ) => Promise<{ ok: true; written: number } | { ok: false; error: string }>;
}

export interface MusicianMixServiceAdapter {
  isReadOnlyEnforced: () => boolean;
  getBridgeMode: () => 'live' | 'simulator';
  getControlMode: () => BridgeControlMode;
  getMonitorConsoleHandle: () => MusicianConsoleHandle | undefined;
  auditLog: AuditLogStore;
  onAuditEntryAppended?: (entry: BridgeAuditEntry) => void;
  onBusUpdated?: (busIndex: number, snapshot: MixBusSnapshot, historyEntry?: MixHistoryEntry) => void;
  /** Optional custom resolvers (for tests or custom LocalLlmResolver / WebhookLlmResolver injection) */
  resolvers?: MixIntentResolver[];
  webhookUrl?: string;
  webhookSecret?: string;
  webhookTimeoutMs?: number;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  return val as Record<string, unknown>;
}

function asNumber(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function asBoolean(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function asString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function roundDb(val: number): number {
  if (!Number.isFinite(val) || val <= MIX_MIN_LEVEL_DB) return MIX_INFINITY_DB;
  return Math.round(val * 10) / 10;
}

/**
 * Phase 3 Musician IEM Mix Service (`wing-rig/bridge/api/musicianService.ts`).
 *
 * Security & Safety Invariants:
 * 1. Monitor Console ONLY — never targets the FOH console.
 * 2. Hard Per-Bus Sandbox Validator on every write: ONLY `ch.<1..40>.send.<bus>.{lvl,on}`
 *    and `aux.<1..8>.send.<bus>.{lvl,on}` for the selected monitor bus are permitted.
 * 3. Always active during rehearsal and `service-lock` (not frozen by `service-lock` and
 *    does not require `rehearsal` mode or PIN), while STILL blocked by the hard startup
 *    `--read-only` / `WING_BRIDGE_READ_ONLY=1` lock and `$syscfg.tcplock`.
 * 4. Musician endpoints can NEVER modify bridge control mode.
 * 5. Unified per-bus session history + Undo + Reset to Session Start backed by `audit.jsonl`
 *    with `actor: 'musician'`.
 */
export class MusicianMixService {
  private readonly adapter: MusicianMixServiceAdapter;
  private readonly resolver: CompositeMixIntentResolver;
  private readonly sessionStartByBus = new Map<number, MixBusSnapshot>();

  constructor(adapter: MusicianMixServiceAdapter) {
    this.adapter = adapter;
    if (adapter.resolvers && adapter.resolvers.length > 0) {
      this.resolver = new CompositeMixIntentResolver(adapter.resolvers);
    } else {
      const chain: MixIntentResolver[] = [new LocalRuleResolver(), new LocalLlmResolver()];
      const webhookUrl = adapter.webhookUrl ?? process.env.WING_MIX_WEBHOOK_URL;
      const webhookSecret = adapter.webhookSecret ?? process.env.WING_MIX_WEBHOOK_SECRET;
      const webhook = new WebhookLlmResolver({
        url: webhookUrl,
        signingSecret: webhookSecret,
        timeoutMs: adapter.webhookTimeoutMs,
      });
      if (webhook.isConfigured) {
        chain.push(webhook);
      }
      this.resolver = new CompositeMixIntentResolver(chain);
    }
  }

  private getSafeMonitorConsole():
    | { ok: true; handle: MusicianConsoleHandle }
    | { ok: false; status: number; code: string; error: string } {
    const handle = this.adapter.getMonitorConsoleHandle();
    if (!handle) {
      return {
        ok: false,
        status: 503,
        code: 'MONITOR_CONSOLE_UNAVAILABLE',
        error: 'Monitor Console is not bound on this bridge.',
      };
    }
    if (
      handle.role === 'foh' ||
      /(^|[-_])foh($|[-_])/i.test(handle.consoleNodeId)
    ) {
      return {
        ok: false,
        status: 403,
        code: 'CONSOLE_FORBIDDEN',
        error: 'FOH console is strictly forbidden from musician /mix endpoints.',
      };
    }
    return { ok: true, handle };
  }

  private checkWriteAllowed():
    | { ok: true; handle: MusicianConsoleHandle }
    | { ok: false; status: number; code: string; error: string } {
    if (this.adapter.isReadOnlyEnforced()) {
      return {
        ok: false,
        status: 403,
        code: 'READ_ONLY_ENFORCED',
        error: 'Bridge was started with --read-only; all console writes (including musician writes) are blocked.',
      };
    }
    const mon = this.getSafeMonitorConsole();
    if (!mon.ok) return mon;

    if (mon.handle.state !== 'live' || !mon.handle.isSynced) {
      return {
        ok: false,
        status: 503,
        code: 'CONSOLE_NOT_SYNCED',
        error: `Monitor Console is currently ${mon.handle.state} and not ready for live writes.`,
      };
    }
    if (mon.handle.isTcpLocked) {
      return {
        ok: false,
        status: 423,
        code: 'CONSOLE_TCP_LOCKED',
        error: 'Monitor Console has $syscfg.tcplock ON and is blocking remote writes.',
      };
    }

    return { ok: true, handle: mon.handle };
  }

  private extractBuses(ae: Record<string, unknown> | undefined): MixBusInfo[] {
    const rawBus = asRecord(ae?.bus);
    const buses: MixBusInfo[] = [];

    for (let i = 1; i <= MIX_MAX_BUS_INDEX; i += 1) {
      const b = asRecord(rawBus?.[String(i)]);
      const rawName = asString(b?.name);
      const isUnused = !rawName || rawName === '.' || rawName === '-';
      const name = isUnused ? `Bus ${i}` : rawName;
      buses.push({
        busIndex: i,
        name,
        col: asNumber(b?.col, isUnused ? 18 : 1),
        icon: asNumber(b?.icon, 0),
        mono: asBoolean(b?.busmono, false),
        faderDb: roundDb(asNumber(b?.fdr, 0)),
        muted: asBoolean(b?.mute, false),
        isUnused,
      });
    }

    return buses;
  }

  private extractSources(ae: Record<string, unknown> | undefined): MixSourceInfo[] {
    const rawIn = asRecord(asRecord(ae?.io)?.in);
    const rawCh = asRecord(ae?.ch);
    const rawAux = asRecord(ae?.aux);
    const sources: MixSourceInfo[] = [];

    const readBank = (
      bank: Record<string, unknown> | undefined,
      kind: MixSourceKind,
      count: number,
    ) => {
      for (let i = 1; i <= count; i += 1) {
        const strip = asRecord(bank?.[String(i)]);
        const conn = asRecord(asRecord(strip?.in)?.conn);
        const srcGrp = asString(conn?.grp) || 'OFF';
        const srcSlot = asNumber(conn?.in, 0);
        const clink = asBoolean(strip?.clink, false);
        const rawName = asString(strip?.name);

        const srcSlotObj =
          srcGrp !== 'OFF' && srcSlot > 0
            ? asRecord(asRecord(rawIn?.[srcGrp])?.[String(srcSlot)])
            : undefined;
        const preampName = asString(srcSlotObj?.name);

        // Verified WING clink rule: non-empty ch.name overrides; else if clink inherit io.in[grp][in]
        let name = rawName;
        if (!name && clink && preampName) {
          name = preampName;
        }
        const isUnused = (!name || name === '.') && srcGrp === 'OFF';
        const finalName = !name || name === '.' ? `${kind.toUpperCase()} ${i}` : name;

        const stripCol = typeof strip?.col === 'number' ? strip.col : undefined;
        const preampCol = typeof srcSlotObj?.col === 'number' ? srcSlotObj.col : undefined;
        const col =
          clink && !rawName && preampCol !== undefined
            ? preampCol
            : stripCol ?? preampCol ?? (isUnused ? 18 : 1);

        const stripIcon = typeof strip?.icon === 'number' ? strip.icon : 0;
        const preampIcon = typeof srcSlotObj?.icon === 'number' ? srcSlotObj.icon : 0;
        const icon =
          clink && stripIcon === 0 && preampIcon > 0 ? preampIcon : stripIcon || preampIcon;

        const isStereo = asString(srcSlotObj?.mode) === 'ST';

        sources.push({
          id: `${kind}:${i}`,
          kind,
          index: i,
          name: finalName,
          col,
          icon,
          isStereo: isStereo || undefined,
          isUnused,
          tags: asString(strip?.tags) || undefined,
        });
      }
    };

    readBank(rawCh, 'ch', MIX_MAX_CH_INDEX);
    readBank(rawAux, 'aux', MIX_MAX_AUX_INDEX);

    return sources;
  }

  private readBusSnapshot(
    handle: MusicianConsoleHandle,
    busIndex: number,
  ): MixBusSnapshot {
    const ae = handle.getAeData();
    const rawBus = asRecord(asRecord(ae?.bus)?.[String(busIndex)]);
    const masterRaw =
      handle.getParameterValue(`bus.${busIndex}.fdr`) ?? rawBus?.fdr;
    const masterDb = roundDb(asNumber(masterRaw, 0));
    const sends: Record<string, MixSendState> = {};

    const readSends = (kind: MixSourceKind, count: number) => {
      const bank = asRecord(ae?.[kind]);
      for (let i = 1; i <= count; i += 1) {
        const strip = asRecord(bank?.[String(i)]);
        const sendNode = asRecord(asRecord(strip?.send)?.[String(busIndex)]);
        const lvlRaw =
          handle.getParameterValue(`${kind}.${i}.send.${busIndex}.lvl`) ?? sendNode?.lvl;
        const onRaw =
          handle.getParameterValue(`${kind}.${i}.send.${busIndex}.on`) ?? sendNode?.on;
        const panRaw =
          handle.getParameterValue(`${kind}.${i}.send.${busIndex}.pan`) ?? sendNode?.pan;
        const modeRaw =
          handle.getParameterValue(`${kind}.${i}.send.${busIndex}.mode`) ?? sendNode?.mode;

        const sourceId = `${kind}:${i}`;
        sends[sourceId] = {
          sourceId,
          kind,
          index: i,
          levelDb: roundDb(asNumber(lvlRaw, MIX_INFINITY_DB)),
          on: asBoolean(onRaw, false),
          pan: clampMusicianPan(asNumber(panRaw, 0)),
          mode: isValidMixSendMode(modeRaw) ? modeRaw : 'PRE',
        };
      }
    };

    readSends('ch', MIX_MAX_CH_INDEX);
    readSends('aux', MIX_MAX_AUX_INDEX);

    const now = new Date().toISOString();
    let baseline = this.sessionStartByBus.get(busIndex);
    if (!baseline && handle.isSynced) {
      baseline = {
        busIndex,
        masterDb,
        sends: structuredClone(sends),
        sessionStartedAt: now,
        updatedAt: now,
      };
      this.sessionStartByBus.set(busIndex, baseline);
    }

    return {
      busIndex,
      masterDb,
      sends,
      sessionStartedAt: baseline?.sessionStartedAt ?? now,
      updatedAt: now,
    };
  }

  private toMixHistoryEntry(
    entry: BridgeAuditEntry,
    sourcesById: Map<string, MixSourceInfo>,
  ): MixHistoryEntry {
    const changes: MixChangeSummary[] =
      entry.musicianMeta?.changes && entry.musicianMeta.changes.length > 0
        ? entry.musicianMeta.changes.map((c) => ({ ...c }))
        : entry.changes
            .map((ch): MixChangeSummary | null => {
              const parsed = validateMusicianPath(ch.path, entry.busIndex ?? 0);
              if (!parsed.ok) return null;
              const src = sourcesById.get(parsed.parsed.sourceId);
              const fallbackVal = (
                raw: WingPrimitiveValue | undefined,
              ): number | boolean | MixSendMode => {
                if (parsed.parsed.param === 'on') return typeof raw === 'boolean' ? raw : false;
                if (parsed.parsed.param === 'pan') return typeof raw === 'number' ? raw : 0;
                if (parsed.parsed.param === 'mode') return isValidMixSendMode(raw) ? raw : 'PRE';
                return typeof raw === 'number' ? raw : MIX_INFINITY_DB;
              };
              return {
                sourceId: parsed.parsed.sourceId,
                kind: parsed.parsed.kind,
                index: parsed.parsed.index,
                sourceName: src?.name ?? parsed.parsed.sourceId.toUpperCase(),
                col: src?.col ?? 1,
                path: parsed.parsed.normalizedPath,
                param: parsed.parsed.param,
                before: fallbackVal(ch.before),
                after: fallbackVal(ch.after),
              };
            })
            .filter((x): x is MixChangeSummary => x !== null);

    const origin: MixOrigin =
      entry.musicianMeta?.origin ??
      (entry.action === 'musician.undo'
        ? 'undo'
        : entry.action === 'musician.reset'
          ? 'reset'
          : entry.action === 'musician.fader'
            ? 'fader'
            : entry.action === 'musician.quick_action'
              ? 'quick-action'
              : 'chat');

    return {
      id: entry.id,
      rollbackId: entry.rollbackId,
      busIndex: entry.busIndex ?? 1,
      timestamp: entry.timestamp,
      origin,
      requestText: entry.musicianMeta?.requestText ?? entry.reason,
      summary: entry.reason,
      changes,
      ...(entry.revertsRollbackId ? { revertsRollbackId: entry.revertsRollbackId } : {}),
      ...(entry.undoneBy ? { undoneBy: entry.undoneBy } : {}),
      ...(entry.musicianMeta?.resolverSource
        ? { resolverSource: entry.musicianMeta.resolverSource }
        : {}),
    };
  }

  getCatalog(): { ok: true; catalog: MixCatalog } | { ok: false; status: number; code: string; error: string } {
    const mon = this.getSafeMonitorConsole();
    if (!mon.ok) return mon;

    const ae = mon.handle.getAeData();
    const catalog: MixCatalog = {
      consoleNodeId: mon.handle.consoleNodeId,
      consoleName: 'Monitor Console',
      readOnlyEnforced: this.adapter.isReadOnlyEnforced(),
      tcpLocked: mon.handle.isTcpLocked,
      mode: this.adapter.getBridgeMode(),
      buses: this.extractBuses(ae),
      sources: this.extractSources(ae),
      updatedAt: new Date().toISOString(),
    };
    return { ok: true, catalog };
  }

  getBusState(busIndex: number):
    | { ok: true; snapshot: MixBusSnapshot; history: MixHistoryEntry[] }
    | { ok: false; status: number; code: string; error: string } {
    if (!isValidBusIndex(busIndex)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_BUS',
        error: `busIndex must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
      };
    }

    const mon = this.getSafeMonitorConsole();
    if (!mon.ok) return mon;

    const snapshot = this.readBusSnapshot(mon.handle, busIndex);
    const sources = this.extractSources(mon.handle.getAeData());
    const sourcesById = new Map(sources.map((s) => [s.id, s]));
    const history = this.adapter.auditLog
      .getRecentForBus(busIndex, 80)
      .map((e) => this.toMixHistoryEntry(e, sourcesById));

    return { ok: true, snapshot, history };
  }

  /**
   * Direct send write (used by live fader drags, ON toggles, pan/mode config, and direct REST/WS calls).
   * Validates strictly through the Hard Per-Bus Sandbox Validator before writing to TCP 2222.
   */
  async setSend(
    busIndex: number,
    input: {
      kind: MixSourceKind;
      index: number;
      levelDb?: number;
      on?: boolean;
      pan?: unknown;
      mode?: unknown;
      commit?: boolean;
      dragStartLevelDb?: number;
      origin?: MixOrigin;
      requestText?: string;
      /** Optional raw path rejected if supplied outside sandbox */
      path?: string;
    },
  ): Promise<MixActionResponse & { status: number }> {
    if (!isValidBusIndex(busIndex)) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'INVALID_BUS',
        error: `busIndex must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
      };
    }

    const ready = this.checkWriteAllowed();
    if (!ready.ok) {
      return {
        ok: false,
        status: ready.status,
        busIndex,
        code: ready.code,
        error: ready.error,
      };
    }
    const handle = ready.handle;

    // If caller tried passing a raw path directly, enforce strict sandbox check first
    if (typeof input.path === 'string') {
      const rawCheck = validateMusicianPath(input.path, busIndex);
      if (!rawCheck.ok) {
        return {
          ok: false,
          status: 403,
          busIndex,
          code: rawCheck.code,
          error: rawCheck.error,
        };
      }
    }

    if (input.kind !== 'ch' && input.kind !== 'aux') {
      return {
        ok: false,
        status: 403,
        busIndex,
        code: 'PATH_FORBIDDEN',
        error: 'Musician endpoints may only target ch or aux sends.',
      };
    }

    // Ensure session start baseline is captured BEFORE first write on this bus
    this.readBusSnapshot(handle, busIndex);

    const sources = this.extractSources(handle.getAeData());
    const sourcesById = new Map(sources.map((s) => [s.id, s]));
    const sourceId = `${input.kind}:${input.index}`;
    const src = sourcesById.get(sourceId);

    const origin = input.origin ?? 'fader';
    const shouldLogHistory = input.commit !== false && origin !== 'fader';

    const writes: Array<{ path: string; value: string | number | boolean }> = [];
    const mixChanges: MixChangeSummary[] = [];
    const auditChanges: BridgeAuditChange[] = [];

    if (typeof input.levelDb === 'number') {
      let path: string;
      try {
        path = buildMusicianSendPath(input.kind, input.index, busIndex, 'lvl');
      } catch (err) {
        return {
          ok: false,
          status: 400,
          busIndex,
          code: 'OUT_OF_RANGE',
          error: err instanceof Error ? err.message : 'Invalid channel index.',
        };
      }

      const targetLvl =
        input.levelDb <= MIX_MIN_LEVEL_DB
          ? MIX_INFINITY_DB
          : Math.round(Math.min(MIX_EAR_SAFETY_MAX_DB, input.levelDb) * 10) / 10;

      const check = validateMusicianWrite(path, targetLvl, busIndex, {
        consoleRole: handle.role,
        consoleNodeId: handle.consoleNodeId,
      });
      if (!check.ok) {
        return {
          ok: false,
          status: 403,
          busIndex,
          code: check.code,
          error: check.error,
        };
      }

      const liveBefore = roundDb(asNumber(handle.getParameterValue(path), MIX_INFINITY_DB));
      const logBefore =
        typeof input.dragStartLevelDb === 'number'
          ? roundDb(input.dragStartLevelDb)
          : liveBefore;

      writes.push({ path: check.parsed.normalizedPath, value: targetLvl });

      if (shouldLogHistory && Math.abs(logBefore - targetLvl) >= 0.05) {
        const sourceName = src?.name ?? `${input.kind.toUpperCase()} ${input.index}`;
        const summary = `${sourceName} → Bus ${busIndex} ${formatMixDb(logBefore)} → ${formatMixDb(targetLvl)}`;
        mixChanges.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName,
          col: src?.col ?? 1,
          path: check.parsed.normalizedPath,
          param: 'lvl',
          before: logBefore,
          after: targetLvl,
        });
        auditChanges.push({
          consoleNodeId: handle.consoleNodeId,
          path: check.parsed.normalizedPath,
          before: logBefore,
          after: targetLvl,
          summary,
        });
      }
    }

    if (typeof input.on === 'boolean') {
      let path: string;
      try {
        path = buildMusicianSendPath(input.kind, input.index, busIndex, 'on');
      } catch (err) {
        return {
          ok: false,
          status: 400,
          busIndex,
          code: 'OUT_OF_RANGE',
          error: err instanceof Error ? err.message : 'Invalid channel index.',
        };
      }

      const check = validateMusicianWrite(path, input.on, busIndex, {
        consoleRole: handle.role,
        consoleNodeId: handle.consoleNodeId,
      });
      if (!check.ok) {
        return {
          ok: false,
          status: 403,
          busIndex,
          code: check.code,
          error: check.error,
        };
      }

      const liveBefore = asBoolean(handle.getParameterValue(path), false);
      writes.push({ path: check.parsed.normalizedPath, value: input.on });

      if (shouldLogHistory && liveBefore !== input.on) {
        const sourceName = src?.name ?? `${input.kind.toUpperCase()} ${input.index}`;
        const summary = `${sourceName} → Bus ${busIndex} ${input.on ? 'ON' : 'OFF'}`;
        mixChanges.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName,
          col: src?.col ?? 1,
          path: check.parsed.normalizedPath,
          param: 'on',
          before: liveBefore,
          after: input.on,
        });
        auditChanges.push({
          consoleNodeId: handle.consoleNodeId,
          path: check.parsed.normalizedPath,
          before: liveBefore,
          after: input.on,
          summary,
        });
      }
    }

    if (input.pan !== undefined) {
      let path: string;
      try {
        path = buildMusicianSendPath(input.kind, input.index, busIndex, 'pan');
      } catch (err) {
        return {
          ok: false,
          status: 400,
          busIndex,
          code: 'OUT_OF_RANGE',
          error: err instanceof Error ? err.message : 'Invalid channel index.',
        };
      }

      const check = validateMusicianWrite(path, input.pan, busIndex, {
        consoleRole: handle.role,
        consoleNodeId: handle.consoleNodeId,
      });
      if (!check.ok) {
        return {
          ok: false,
          status: check.code === 'INVALID_VALUE' ? 400 : 403,
          busIndex,
          code: check.code,
          error: check.error,
        };
      }

      const targetPan = clampMusicianPan(input.pan as number);
      const liveBefore = clampMusicianPan(asNumber(handle.getParameterValue(path), 0));
      writes.push({ path: check.parsed.normalizedPath, value: targetPan });

      if (shouldLogHistory && liveBefore !== targetPan) {
        const sourceName = src?.name ?? `${input.kind.toUpperCase()} ${input.index}`;
        const summary = `${sourceName} → Bus ${busIndex} Pan ${formatPanLabel(liveBefore)} → ${formatPanLabel(targetPan)}`;
        mixChanges.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName,
          col: src?.col ?? 1,
          path: check.parsed.normalizedPath,
          param: 'pan',
          before: liveBefore,
          after: targetPan,
        });
        auditChanges.push({
          consoleNodeId: handle.consoleNodeId,
          path: check.parsed.normalizedPath,
          before: liveBefore,
          after: targetPan,
          summary,
        });
      }
    }

    if (input.mode !== undefined) {
      let path: string;
      try {
        path = buildMusicianSendPath(input.kind, input.index, busIndex, 'mode');
      } catch (err) {
        return {
          ok: false,
          status: 400,
          busIndex,
          code: 'OUT_OF_RANGE',
          error: err instanceof Error ? err.message : 'Invalid channel index.',
        };
      }

      const check = validateMusicianWrite(path, input.mode, busIndex, {
        consoleRole: handle.role,
        consoleNodeId: handle.consoleNodeId,
      });
      if (!check.ok) {
        return {
          ok: false,
          status: check.code === 'INVALID_VALUE' ? 400 : 403,
          busIndex,
          code: check.code,
          error: check.error,
        };
      }

      const targetMode = input.mode as MixSendMode;
      const liveBeforeRaw = handle.getParameterValue(path);
      const liveBefore: MixSendMode = isValidMixSendMode(liveBeforeRaw) ? liveBeforeRaw : 'PRE';
      writes.push({ path: check.parsed.normalizedPath, value: targetMode });

      if (shouldLogHistory && liveBefore !== targetMode) {
        const sourceName = src?.name ?? `${input.kind.toUpperCase()} ${input.index}`;
        const summary = `${sourceName} → Bus ${busIndex} Mode ${liveBefore} → ${targetMode}`;
        mixChanges.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName,
          col: src?.col ?? 1,
          path: check.parsed.normalizedPath,
          param: 'mode',
          before: liveBefore,
          after: targetMode,
        });
        auditChanges.push({
          consoleNodeId: handle.consoleNodeId,
          path: check.parsed.normalizedPath,
          before: liveBefore,
          after: targetMode,
          summary,
        });
      }
    }

    if (writes.length === 0) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'NO_CHANGES',
        error: 'Provide levelDb, on, pan, and/or mode to update a bus send.',
      };
    }

    const writeRes = await handle.writeParametersAndConfirm(writes);
    if (!writeRes.ok) {
      return {
        ok: false,
        status: 502,
        busIndex,
        code: 'WRITE_FAILED',
        error: `Monitor Console write failed: ${writeRes.error}`,
      };
    }

    let historyEntry: MixHistoryEntry | undefined;
    if (shouldLogHistory && auditChanges.length > 0) {
      const actionName =
        origin === 'quick-action' ? 'musician.quick_action' : 'musician.chat';
      const requestText = input.requestText?.trim() || auditChanges[0].summary;
      const summary = mixChanges
        .map((c) => {
          if (c.param === 'lvl') {
            return `${c.sourceName} ${formatMixDb(c.before as number)} → ${formatMixDb(c.after as number)}`;
          }
          if (c.param === 'pan') {
            return `${c.sourceName} Pan ${formatPanLabel(c.before as number)} → ${formatPanLabel(c.after as number)}`;
          }
          if (c.param === 'mode') {
            return `${c.sourceName} Mode ${String(c.after)}`;
          }
          return `${c.sourceName} ${c.after ? 'ON' : 'OFF'}`;
        })
        .join(', ');

      const auditEntry = this.adapter.auditLog.append({
        actor: 'musician',
        tier: 1,
        mode: this.adapter.getControlMode(),
        action: actionName,
        reason: summary,
        consoleNodeId: handle.consoleNodeId,
        changes: auditChanges,
        busIndex,
        musicianMeta: {
          origin,
          requestText,
          changes: mixChanges,
        },
      });
      this.adapter.onAuditEntryAppended?.(auditEntry);
      historyEntry = this.toMixHistoryEntry(auditEntry, sourcesById);
    }

    const snapshot = this.readBusSnapshot(handle, busIndex);
    const history = this.adapter.auditLog
      .getRecentForBus(busIndex, 80)
      .map((e) => this.toMixHistoryEntry(e, sourcesById));
    this.adapter.onBusUpdated?.(busIndex, snapshot, historyEntry);

    return {
      ok: true,
      status: 200,
      busIndex,
      historyEntry,
      snapshot,
      history,
    };
  }

  /**
   * Manual bus master fader write (`bus.<busIndex>.fdr`) for Live Fader Mixer.
   * Bus-scoped only, Monitor Console only, clamped to -90..+3 dB (or -∞),
   * and NEVER logged to undo/history or exposed to chat/Quick Actions.
   */
  async setMaster(
    busIndex: number,
    input: {
      levelDb: number;
      /** Optional raw path rejected if outside bus.<busIndex>.fdr sandbox */
      path?: string;
    },
  ): Promise<MixActionResponse & { status: number }> {
    if (!isValidBusIndex(busIndex)) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'INVALID_BUS',
        error: `busIndex must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
      };
    }

    const ready = this.checkWriteAllowed();
    if (!ready.ok) {
      return {
        ok: false,
        status: ready.status,
        busIndex,
        code: ready.code,
        error: ready.error,
      };
    }
    const handle = ready.handle;

    if (typeof input.path === 'string') {
      const rawCheck = validateMusicianMasterPath(input.path, busIndex);
      if (!rawCheck.ok) {
        return {
          ok: false,
          status: 403,
          busIndex,
          code: rawCheck.code,
          error: rawCheck.error,
        };
      }
    }

    if (typeof input.levelDb !== 'number' || !Number.isFinite(input.levelDb)) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'INVALID_VALUE',
        error: 'Provide a finite numeric levelDb for bus master gain.',
      };
    }

    // Ensure session start baseline is captured before first write on this bus
    this.readBusSnapshot(handle, busIndex);

    const targetLvl = clampMusicianFaderLevelDb(input.levelDb);
    const path = buildMusicianMasterPath(busIndex);
    const check = validateMusicianMasterWrite(path, targetLvl, busIndex, {
      consoleRole: handle.role,
      consoleNodeId: handle.consoleNodeId,
    });
    if (!check.ok) {
      return {
        ok: false,
        status: 403,
        busIndex,
        code: check.code,
        error: check.error,
      };
    }

    const writeRes = await handle.writeParametersAndConfirm([
      { path: check.parsed.normalizedPath, value: targetLvl },
    ]);
    if (!writeRes.ok) {
      return {
        ok: false,
        status: 502,
        busIndex,
        code: 'WRITE_FAILED',
        error: `Monitor Console master write failed: ${writeRes.error}`,
      };
    }

    const sources = this.extractSources(handle.getAeData());
    const sourcesById = new Map(sources.map((s) => [s.id, s]));
    const snapshot = this.readBusSnapshot(handle, busIndex);
    const history = this.adapter.auditLog
      .getRecentForBus(busIndex, 80)
      .map((e) => this.toMixHistoryEntry(e, sourcesById));
    this.adapter.onBusUpdated?.(busIndex, snapshot, undefined);

    return {
      ok: true,
      status: 200,
      busIndex,
      snapshot,
      history,
    };
  }

  /**
   * Resolves a natural-language chat or Quick Action request through the pluggable
   * MixIntentResolver chain and applies validated writes to the selected bus.
   */
  async handleChat(
    busIndex: number,
    input: {
      text: string;
      meSourceIds?: string[];
      stepSizeDb?: number;
      origin?: MixOrigin;
    },
  ): Promise<MixActionResponse & { status: number }> {
    if (!isValidBusIndex(busIndex)) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'INVALID_BUS',
        error: `busIndex must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
      };
    }

    const text = (input.text ?? '').trim();
    if (!text) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'EMPTY_REQUEST',
        error: 'A non-empty request text is required.',
      };
    }

    const mon = this.getSafeMonitorConsole();
    if (!mon.ok) {
      return { ok: false, status: mon.status, busIndex, code: mon.code, error: mon.error };
    }
    const handle = mon.handle;
    const ae = handle.getAeData();
    const buses = this.extractBuses(ae);
    const sources = this.extractSources(ae);
    const sourcesById = new Map(sources.map((s) => [s.id, s]));
    const bus = buses.find((b) => b.busIndex === busIndex);
    const snapshotBefore = this.readBusSnapshot(handle, busIndex);

    const meSourceIds =
      input.meSourceIds && input.meSourceIds.length > 0
        ? input.meSourceIds
        : inferMeSourceIds(bus?.name ?? '', sources);

    const resolveResult = await this.resolver.resolve(text, {
      busIndex,
      busName: bus?.name ?? `Bus ${busIndex}`,
      sources,
      sends: snapshotBefore.sends,
      meSourceIds,
      stepSizeDb: input.stepSizeDb ?? 2,
    });

    if (resolveResult.status !== 'resolved') {
      const history = this.adapter.auditLog
        .getRecentForBus(busIndex, 80)
        .map((e) => this.toMixHistoryEntry(e, sourcesById));
      return {
        ok: true,
        status: 200,
        busIndex,
        resolveResult,
        snapshot: snapshotBefore,
        history,
      };
    }

    // Handle chat "undo" and "reset"
    if (resolveResult.actions.some((a) => a.type === 'undo')) {
      const recent = this.adapter.auditLog.getRecentForBus(busIndex, 60);
      const latest = recent.find(
        (e) =>
          !e.undoneBy &&
          e.action !== 'musician.undo' &&
          e.action !== 'musician.fader' &&
          e.musicianMeta?.origin !== 'fader' &&
          e.changes.length > 0,
      );
      if (!latest) {
        return {
          ok: false,
          status: 400,
          busIndex,
          code: 'NOTHING_TO_UNDO',
          error: 'Nothing left to undo in this bus session.',
          resolveResult,
          snapshot: snapshotBefore,
        };
      }
      const undoRes = await this.undoBusAction(busIndex, latest.rollbackId);
      return { ...undoRes, resolveResult };
    }

    if (resolveResult.actions.some((a) => a.type === 'reset_session')) {
      const resetRes = await this.resetBusToSessionStart(busIndex);
      return { ...resetRes, resolveResult };
    }

    const ready = this.checkWriteAllowed();
    if (!ready.ok) {
      return {
        ok: false,
        status: ready.status,
        busIndex,
        code: ready.code,
        error: ready.error,
        resolveResult,
      };
    }

    const writes: Array<{ path: string; value: number | boolean }> = [];
    const mixChanges: MixChangeSummary[] = [];
    const auditChanges: BridgeAuditChange[] = [];

    for (const action of resolveResult.actions) {
      if (action.type !== 'set_send') continue;
      const src = sourcesById.get(action.sourceId);
      const current = snapshotBefore.sends[action.sourceId];
      if (!src || !current) continue;

      if (typeof action.levelDb === 'number') {
        const path = buildMusicianSendPath(action.kind, action.index, busIndex, 'lvl');
        const check = validateMusicianWrite(path, action.levelDb, busIndex, {
          consoleRole: handle.role,
          consoleNodeId: handle.consoleNodeId,
        });
        if (!check.ok) {
          return {
            ok: false,
            status: 403,
            busIndex,
            code: check.code,
            error: check.error,
            resolveResult,
          };
        }

        if (Math.abs(current.levelDb - action.levelDb) >= 0.05) {
          writes.push({ path: check.parsed.normalizedPath, value: action.levelDb });
          mixChanges.push({
            sourceId: action.sourceId,
            kind: action.kind,
            index: action.index,
            sourceName: src.name,
            col: src.col,
            path: check.parsed.normalizedPath,
            param: 'lvl',
            before: current.levelDb,
            after: action.levelDb,
          });
          auditChanges.push({
            consoleNodeId: handle.consoleNodeId,
            path: check.parsed.normalizedPath,
            before: current.levelDb,
            after: action.levelDb,
            summary: `${src.name} → Bus ${busIndex} ${formatMixDb(current.levelDb)} → ${formatMixDb(action.levelDb)}`,
          });
        }
      }

      if (typeof action.on === 'boolean') {
        const path = buildMusicianSendPath(action.kind, action.index, busIndex, 'on');
        const check = validateMusicianWrite(path, action.on, busIndex, {
          consoleRole: handle.role,
          consoleNodeId: handle.consoleNodeId,
        });
        if (!check.ok) {
          return {
            ok: false,
            status: 403,
            busIndex,
            code: check.code,
            error: check.error,
            resolveResult,
          };
        }

        if (current.on !== action.on) {
          writes.push({ path: check.parsed.normalizedPath, value: action.on });
          mixChanges.push({
            sourceId: action.sourceId,
            kind: action.kind,
            index: action.index,
            sourceName: src.name,
            col: src.col,
            path: check.parsed.normalizedPath,
            param: 'on',
            before: current.on,
            after: action.on,
          });
          auditChanges.push({
            consoleNodeId: handle.consoleNodeId,
            path: check.parsed.normalizedPath,
            before: current.on,
            after: action.on,
            summary: `${src.name} → Bus ${busIndex} ${action.on ? 'ON' : 'OFF'}`,
          });
        }
      }
    }

    let historyEntry: MixHistoryEntry | undefined;
    if (writes.length > 0) {
      const writeRes = await handle.writeParametersAndConfirm(writes);
      if (!writeRes.ok) {
        return {
          ok: false,
          status: 502,
          busIndex,
          code: 'WRITE_FAILED',
          error: `Monitor Console write failed: ${writeRes.error}`,
          resolveResult,
        };
      }

      const origin = input.origin ?? 'chat';
      const summary = mixChanges
        .map((c) =>
          c.param === 'lvl'
            ? `${c.sourceName} ${formatMixDb(c.before as number)} → ${formatMixDb(c.after as number)}`
            : `${c.sourceName} ${c.after ? 'ON' : 'OFF'}`,
        )
        .join(', ');

      const auditEntry = this.adapter.auditLog.append({
        actor: 'musician',
        tier: 1,
        mode: this.adapter.getControlMode(),
        action: origin === 'quick-action' ? 'musician.quick_action' : 'musician.chat',
        reason: summary,
        consoleNodeId: handle.consoleNodeId,
        changes: auditChanges,
        busIndex,
        musicianMeta: {
          origin,
          requestText: text,
          changes: mixChanges,
          resolverSource: resolveResult.resolver,
        },
      });
      this.adapter.onAuditEntryAppended?.(auditEntry);
      historyEntry = this.toMixHistoryEntry(auditEntry, sourcesById);
    }

    const snapshot = this.readBusSnapshot(handle, busIndex);
    const history = this.adapter.auditLog
      .getRecentForBus(busIndex, 80)
      .map((e) => this.toMixHistoryEntry(e, sourcesById));
    if (writes.length > 0) {
      this.adapter.onBusUpdated?.(busIndex, snapshot, historyEntry);
    }

    return {
      ok: true,
      status: 200,
      busIndex,
      resolveResult,
      historyEntry,
      snapshot,
      history,
    };
  }

  /**
   * Reverts one musician history entry belonging strictly to `busIndex`.
   */
  async undoBusAction(
    busIndex: number,
    rollbackId: string,
  ): Promise<MixActionResponse & { status: number }> {
    if (!isValidBusIndex(busIndex)) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'INVALID_BUS',
        error: `busIndex must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
      };
    }

    const ready = this.checkWriteAllowed();
    if (!ready.ok) {
      return { ok: false, status: ready.status, busIndex, code: ready.code, error: ready.error };
    }
    const handle = ready.handle;

    const target = this.adapter.auditLog.findByRollbackId(rollbackId?.trim() ?? '');
    if (
      !target ||
      target.actor !== 'musician' ||
      target.busIndex !== busIndex ||
      target.action === 'musician.fader' ||
      target.musicianMeta?.origin === 'fader'
    ) {
      return {
        ok: false,
        status: 404,
        busIndex,
        code: 'ROLLBACK_NOT_FOUND',
        error: `No undoable Bus ${busIndex} history entry found for "${rollbackId}".`,
      };
    }
    if (target.undoneBy) {
      return {
        ok: false,
        status: 409,
        busIndex,
        code: 'ALREADY_UNDONE',
        error: 'That change has already been undone.',
      };
    }

    const sources = this.extractSources(handle.getAeData());
    const sourcesById = new Map(sources.map((s) => [s.id, s]));

    const writes: Array<{ path: string; value: string | number | boolean }> = [];
    const mixChanges: MixChangeSummary[] = [];
    const auditChanges: BridgeAuditChange[] = [];

    for (const ch of target.changes) {
      if (
        typeof ch.before !== 'number' &&
        typeof ch.before !== 'boolean' &&
        !isValidMixSendMode(ch.before)
      ) {
        continue;
      }
      const check = validateMusicianWrite(ch.path, ch.before, busIndex, {
        allowRestoreCeiling: true,
        consoleRole: handle.role,
        consoleNodeId: handle.consoleNodeId,
      });
      if (!check.ok) {
        return {
          ok: false,
          status: 403,
          busIndex,
          code: check.code,
          error: check.error,
        };
      }

      const cur = handle.getParameterValue(check.parsed.normalizedPath);
      const src = sourcesById.get(check.parsed.sourceId);
      const sourceName = src?.name ?? check.parsed.sourceId.toUpperCase();

      writes.push({ path: check.parsed.normalizedPath, value: ch.before });
      const normalizedCur: number | boolean | MixSendMode =
        check.parsed.param === 'on'
          ? typeof cur === 'boolean'
            ? cur
            : false
          : check.parsed.param === 'pan'
            ? typeof cur === 'number'
              ? cur
              : 0
            : check.parsed.param === 'mode'
              ? isValidMixSendMode(cur)
                ? cur
                : 'PRE'
              : typeof cur === 'number'
                ? cur
                : MIX_INFINITY_DB;

      mixChanges.push({
        sourceId: check.parsed.sourceId,
        kind: check.parsed.kind,
        index: check.parsed.index,
        sourceName,
        col: src?.col ?? 1,
        path: check.parsed.normalizedPath,
        param: check.parsed.param,
        before: normalizedCur,
        after: ch.before,
      });
      auditChanges.push({
        consoleNodeId: handle.consoleNodeId,
        path: check.parsed.normalizedPath,
        before: cur,
        after: ch.before,
        summary: `Undo ${sourceName} → Bus ${busIndex} (${String(ch.before)})`,
      });
    }

    if (writes.length === 0) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'NOT_RESTORABLE',
        error: 'No restorable send parameters in that entry.',
      };
    }

    const writeRes = await handle.writeParametersAndConfirm(writes);
    if (!writeRes.ok) {
      return {
        ok: false,
        status: 502,
        busIndex,
        code: 'WRITE_FAILED',
        error: `Undo write failed: ${writeRes.error}`,
      };
    }

    const reqLabel = target.musicianMeta?.requestText ?? target.reason;
    const auditEntry = this.adapter.auditLog.append({
      actor: 'musician',
      tier: 1,
      mode: this.adapter.getControlMode(),
      action: 'musician.undo',
      reason: `Undo "${reqLabel}"`,
      consoleNodeId: handle.consoleNodeId,
      changes: auditChanges,
      revertsRollbackId: target.rollbackId,
      busIndex,
      musicianMeta: {
        origin: 'undo',
        requestText: `Undo "${reqLabel}"`,
        changes: mixChanges,
      },
    });
    this.adapter.onAuditEntryAppended?.(auditEntry);

    const snapshot = this.readBusSnapshot(handle, busIndex);
    const history = this.adapter.auditLog
      .getRecentForBus(busIndex, 80)
      .map((e) => this.toMixHistoryEntry(e, sourcesById));
    const historyEntry = this.toMixHistoryEntry(auditEntry, sourcesById);
    this.adapter.onBusUpdated?.(busIndex, snapshot, historyEntry);

    return {
      ok: true,
      status: 200,
      busIndex,
      historyEntry,
      snapshot,
      history,
    };
  }

  /**
   * Resets every changed send on `busIndex` back to the captured session-start state.
   */
  async resetBusToSessionStart(
    busIndex: number,
  ): Promise<MixActionResponse & { status: number }> {
    if (!isValidBusIndex(busIndex)) {
      return {
        ok: false,
        status: 400,
        busIndex,
        code: 'INVALID_BUS',
        error: `busIndex must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
      };
    }

    const ready = this.checkWriteAllowed();
    if (!ready.ok) {
      return { ok: false, status: ready.status, busIndex, code: ready.code, error: ready.error };
    }
    const handle = ready.handle;

    const currentSnap = this.readBusSnapshot(handle, busIndex);
    const baseline = this.sessionStartByBus.get(busIndex);
    const sources = this.extractSources(handle.getAeData());
    const sourcesById = new Map(sources.map((s) => [s.id, s]));

    if (!baseline) {
      return {
        ok: true,
        status: 200,
        busIndex,
        snapshot: currentSnap,
        history: this.adapter.auditLog
          .getRecentForBus(busIndex, 80)
          .map((e) => this.toMixHistoryEntry(e, sourcesById)),
      };
    }

    const writes: Array<{ path: string; value: string | number | boolean }> = [];
    const mixChanges: MixChangeSummary[] = [];
    const auditChanges: BridgeAuditChange[] = [];

    for (const [sourceId, baseSend] of Object.entries(baseline.sends)) {
      const curSend = currentSnap.sends[sourceId];
      const src = sourcesById.get(sourceId);
      if (!curSend) continue;
      const sourceName = src?.name ?? sourceId.toUpperCase();

      if (Math.abs(curSend.levelDb - baseSend.levelDb) >= 0.05) {
        const path = buildMusicianSendPath(baseSend.kind, baseSend.index, busIndex, 'lvl');
        const check = validateMusicianWrite(path, baseSend.levelDb, busIndex, {
          allowRestoreCeiling: true,
          consoleRole: handle.role,
          consoleNodeId: handle.consoleNodeId,
        });
        if (check.ok) {
          writes.push({ path: check.parsed.normalizedPath, value: baseSend.levelDb });
          mixChanges.push({
            sourceId,
            kind: baseSend.kind,
            index: baseSend.index,
            sourceName,
            col: src?.col ?? 1,
            path: check.parsed.normalizedPath,
            param: 'lvl',
            before: curSend.levelDb,
            after: baseSend.levelDb,
          });
          auditChanges.push({
            consoleNodeId: handle.consoleNodeId,
            path: check.parsed.normalizedPath,
            before: curSend.levelDb,
            after: baseSend.levelDb,
            summary: `Reset ${sourceName} → Bus ${busIndex} ${formatMixDb(curSend.levelDb)} → ${formatMixDb(baseSend.levelDb)}`,
          });
        }
      }

      if (curSend.on !== baseSend.on) {
        const path = buildMusicianSendPath(baseSend.kind, baseSend.index, busIndex, 'on');
        const check = validateMusicianWrite(path, baseSend.on, busIndex, {
          allowRestoreCeiling: true,
          consoleRole: handle.role,
          consoleNodeId: handle.consoleNodeId,
        });
        if (check.ok) {
          writes.push({ path: check.parsed.normalizedPath, value: baseSend.on });
          mixChanges.push({
            sourceId,
            kind: baseSend.kind,
            index: baseSend.index,
            sourceName,
            col: src?.col ?? 1,
            path: check.parsed.normalizedPath,
            param: 'on',
            before: curSend.on,
            after: baseSend.on,
          });
          auditChanges.push({
            consoleNodeId: handle.consoleNodeId,
            path: check.parsed.normalizedPath,
            before: curSend.on,
            after: baseSend.on,
            summary: `Reset ${sourceName} → Bus ${busIndex} ${baseSend.on ? 'ON' : 'OFF'}`,
          });
        }
      }

      if (curSend.pan !== baseSend.pan) {
        const path = buildMusicianSendPath(baseSend.kind, baseSend.index, busIndex, 'pan');
        const check = validateMusicianWrite(path, baseSend.pan, busIndex, {
          allowRestoreCeiling: true,
          consoleRole: handle.role,
          consoleNodeId: handle.consoleNodeId,
        });
        if (check.ok) {
          writes.push({ path: check.parsed.normalizedPath, value: baseSend.pan });
          mixChanges.push({
            sourceId,
            kind: baseSend.kind,
            index: baseSend.index,
            sourceName,
            col: src?.col ?? 1,
            path: check.parsed.normalizedPath,
            param: 'pan',
            before: curSend.pan,
            after: baseSend.pan,
          });
          auditChanges.push({
            consoleNodeId: handle.consoleNodeId,
            path: check.parsed.normalizedPath,
            before: curSend.pan,
            after: baseSend.pan,
            summary: `Reset ${sourceName} → Bus ${busIndex} Pan ${formatPanLabel(curSend.pan)} → ${formatPanLabel(baseSend.pan)}`,
          });
        }
      }

      if (curSend.mode !== baseSend.mode) {
        const path = buildMusicianSendPath(baseSend.kind, baseSend.index, busIndex, 'mode');
        const check = validateMusicianWrite(path, baseSend.mode, busIndex, {
          allowRestoreCeiling: true,
          consoleRole: handle.role,
          consoleNodeId: handle.consoleNodeId,
        });
        if (check.ok) {
          writes.push({ path: check.parsed.normalizedPath, value: baseSend.mode });
          mixChanges.push({
            sourceId,
            kind: baseSend.kind,
            index: baseSend.index,
            sourceName,
            col: src?.col ?? 1,
            path: check.parsed.normalizedPath,
            param: 'mode',
            before: curSend.mode,
            after: baseSend.mode,
          });
          auditChanges.push({
            consoleNodeId: handle.consoleNodeId,
            path: check.parsed.normalizedPath,
            before: curSend.mode,
            after: baseSend.mode,
            summary: `Reset ${sourceName} → Bus ${busIndex} Mode ${curSend.mode} → ${baseSend.mode}`,
          });
        }
      }
    }

    let historyEntry: MixHistoryEntry | undefined;
    if (writes.length > 0) {
      const writeRes = await handle.writeParametersAndConfirm(writes);
      if (!writeRes.ok) {
        return {
          ok: false,
          status: 502,
          busIndex,
          code: 'WRITE_FAILED',
          error: `Reset write failed: ${writeRes.error}`,
        };
      }

      const auditEntry = this.adapter.auditLog.append({
        actor: 'musician',
        tier: 1,
        mode: this.adapter.getControlMode(),
        action: 'musician.reset',
        reason: `Reset Bus ${busIndex} to start of session (${writes.length} send param${writes.length === 1 ? '' : 's'})`,
        consoleNodeId: handle.consoleNodeId,
        changes: auditChanges,
        busIndex,
        musicianMeta: {
          origin: 'reset',
          requestText: 'Reset to Start of Session',
          changes: mixChanges,
        },
      });
      this.adapter.onAuditEntryAppended?.(auditEntry);
      historyEntry = this.toMixHistoryEntry(auditEntry, sourcesById);
    }

    const snapshot = this.readBusSnapshot(handle, busIndex);
    const history = this.adapter.auditLog
      .getRecentForBus(busIndex, 80)
      .map((e) => this.toMixHistoryEntry(e, sourcesById));
    if (writes.length > 0) {
      this.adapter.onBusUpdated?.(busIndex, snapshot, historyEntry);
    }

    return {
      ok: true,
      status: 200,
      busIndex,
      historyEntry,
      snapshot,
      history,
    };
  }
}
