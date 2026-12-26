import {
  createDemoBusSnapshot,
  createDemoCatalog,
  inferMeSourceIds,
} from './demoData';
import {
  CompositeMixIntentResolver,
  LocalRuleResolver,
  SimulatedWebhookResolver,
} from './resolver';
import {
  MIX_EAR_SAFETY_MAX_DB,
  MIX_INFINITY_DB,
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
} from './sandbox';
import { formatPanLabel } from './customGroups';
import { formatMixDb } from './wingColors';
import type {
  MixActionResponse,
  MixBusSnapshot,
  MixCatalog,
  MixChangeSummary,
  MixHistoryEntry,
  MixOrigin,
  MixSendMode,
  MixSourceKind,
} from './types';

export interface DemoEnginePersistedState {
  snapshotsByBus: Record<number, MixBusSnapshot>;
  sessionStartByBus: Record<number, MixBusSnapshot>;
  historyByBus: Record<number, MixHistoryEntry[]>;
}

function hydrateSnapshotSends(snap: MixBusSnapshot): MixBusSnapshot {
  const cloned = structuredClone(snap);
  for (const send of Object.values(cloned.sends ?? {})) {
    if (typeof send.pan !== 'number' || !Number.isFinite(send.pan)) {
      send.pan = 0;
    } else {
      send.pan = clampMusicianPan(send.pan);
    }
    if (!isValidMixSendMode(send.mode)) {
      send.mode = 'PRE';
    }
  }
  return cloned;
}

/**
 * Fully offline, zero-network Demo Mode engine for /mix.
 * Uses the exact same LocalRuleResolver, SimulatedWebhookResolver fallback,
 * Hard Per-Bus Sandbox Validator, and unified per-bus History/Undo/Reset
 * semantics as the live bridge.
 */
export class DemoMixEngine {
  readonly catalog: MixCatalog;
  private readonly resolver: CompositeMixIntentResolver;
  private readonly snapshotsByBus = new Map<number, MixBusSnapshot>();
  private readonly sessionStartByBus = new Map<number, MixBusSnapshot>();
  private readonly historyByBus = new Map<number, MixHistoryEntry[]>();
  private seq = 1;

  constructor(persisted?: DemoEnginePersistedState) {
    this.catalog = createDemoCatalog();
    this.resolver = new CompositeMixIntentResolver([
      new LocalRuleResolver(),
      new SimulatedWebhookResolver(),
    ]);

    if (persisted) {
      for (const [k, snap] of Object.entries(persisted.snapshotsByBus ?? {})) {
        const busIdx = Number.parseInt(k, 10);
        if (isValidBusIndex(busIdx) && snap && typeof snap === 'object') {
          this.snapshotsByBus.set(busIdx, hydrateSnapshotSends(snap));
        }
      }
      for (const [k, snap] of Object.entries(persisted.sessionStartByBus ?? {})) {
        const busIdx = Number.parseInt(k, 10);
        if (isValidBusIndex(busIdx) && snap && typeof snap === 'object') {
          this.sessionStartByBus.set(busIdx, hydrateSnapshotSends(snap));
        }
      }
      for (const [k, list] of Object.entries(persisted.historyByBus ?? {})) {
        const busIdx = Number.parseInt(k, 10);
        if (isValidBusIndex(busIdx) && Array.isArray(list)) {
          this.historyByBus.set(busIdx, structuredClone(list));
        }
      }
    }
  }

  exportState(): DemoEnginePersistedState {
    const snapshotsByBus: Record<number, MixBusSnapshot> = {};
    const sessionStartByBus: Record<number, MixBusSnapshot> = {};
    const historyByBus: Record<number, MixHistoryEntry[]> = {};
    for (const [bus, snap] of this.snapshotsByBus.entries()) {
      snapshotsByBus[bus] = structuredClone(snap);
    }
    for (const [bus, snap] of this.sessionStartByBus.entries()) {
      sessionStartByBus[bus] = structuredClone(snap);
    }
    for (const [bus, entries] of this.historyByBus.entries()) {
      historyByBus[bus] = structuredClone(entries);
    }
    return { snapshotsByBus, sessionStartByBus, historyByBus };
  }

  getBusSnapshot(busIndex: number): MixBusSnapshot {
    const safeBus = isValidBusIndex(busIndex) ? busIndex : 1;
    let snap = this.snapshotsByBus.get(safeBus);
    if (!snap) {
      snap = createDemoBusSnapshot(safeBus, this.catalog.sources, this.catalog.buses);
      this.snapshotsByBus.set(safeBus, snap);
      this.sessionStartByBus.set(safeBus, structuredClone(snap));
    }
    return structuredClone(snap);
  }

  getBusHistory(busIndex: number): MixHistoryEntry[] {
    const safeBus = isValidBusIndex(busIndex) ? busIndex : 1;
    return structuredClone(this.historyByBus.get(safeBus) ?? []);
  }

  private ensureBus(busIndex: number): MixBusSnapshot {
    let snap = this.snapshotsByBus.get(busIndex);
    if (!snap) {
      snap = createDemoBusSnapshot(busIndex, this.catalog.sources, this.catalog.buses);
      this.snapshotsByBus.set(busIndex, snap);
      this.sessionStartByBus.set(busIndex, structuredClone(snap));
    }
    return snap;
  }

  private getSource(sourceId: string) {
    return this.catalog.sources.find((s) => s.id === sourceId);
  }

  private nextId(prefix: string): string {
    return `${prefix}-${Date.now().toString(36)}-${this.seq++}`;
  }

  private pushHistory(busIndex: number, entry: MixHistoryEntry): void {
    const list = this.historyByBus.get(busIndex) ?? [];
    if (entry.revertsRollbackId) {
      const target = list.find((e) => e.rollbackId === entry.revertsRollbackId);
      if (target && !target.undoneBy) {
        target.undoneBy = entry.rollbackId;
      }
    }
    list.unshift(entry);
    this.historyByBus.set(busIndex, list.slice(0, 120));
  }

  /**
   * Direct send adjustment (used by manual fader drags, ON toggles, pan/mode config, and direct calls).
   * Manual fader changes (`origin === 'fader'` or `commit === false`) apply to live state and
   * update the snapshot normally without creating rollback/history entries.
   */
  setSend(
    busIndex: number,
    input: {
      kind: MixSourceKind;
      index: number;
      levelDb?: number;
      on?: boolean;
      pan?: number;
      mode?: MixSendMode;
      path?: string;
      origin?: MixOrigin;
      requestText?: string;
      commit?: boolean;
      dragStartLevelDb?: number;
    },
  ): MixActionResponse {
    if (!isValidBusIndex(busIndex)) {
      return { ok: false, busIndex, code: 'INVALID_BUS', error: `Invalid bus ${busIndex}.` };
    }

    if (typeof input.path === 'string') {
      const rawCheck = validateMusicianPath(input.path, busIndex);
      if (!rawCheck.ok) {
        return { ok: false, busIndex, code: rawCheck.code, error: rawCheck.error };
      }
    }

    const snap = this.ensureBus(busIndex);
    const sourceId = `${input.kind}:${input.index}`;
    const src = this.getSource(sourceId);
    const current = snap.sends[sourceId];
    if (!src || !current) {
      return {
        ok: false,
        busIndex,
        code: 'SOURCE_NOT_FOUND',
        error: `Source ${sourceId} does not exist.`,
      };
    }

    const origin = input.origin ?? 'fader';
    const shouldLogHistory = input.commit !== false && origin !== 'fader';
    const changes: MixChangeSummary[] = [];

    if (typeof input.levelDb === 'number') {
      const clamped =
        input.levelDb <= MIX_MIN_LEVEL_DB
          ? MIX_INFINITY_DB
          : Math.round(Math.min(MIX_EAR_SAFETY_MAX_DB, input.levelDb) * 10) / 10;
      const path = buildMusicianSendPath(input.kind, input.index, busIndex, 'lvl');
      const check = validateMusicianWrite(path, clamped, busIndex);
      if (!check.ok) {
        return { ok: false, busIndex, code: check.code, error: check.error };
      }

      const beforeLvl =
        typeof input.dragStartLevelDb === 'number' ? input.dragStartLevelDb : current.levelDb;
      current.levelDb = clamped;

      if (shouldLogHistory && Math.abs(beforeLvl - clamped) >= 0.05) {
        changes.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'lvl',
          before: beforeLvl,
          after: clamped,
        });
      }
    }

    if (typeof input.on === 'boolean') {
      const path = buildMusicianSendPath(input.kind, input.index, busIndex, 'on');
      const check = validateMusicianWrite(path, input.on, busIndex);
      if (!check.ok) {
        return { ok: false, busIndex, code: check.code, error: check.error };
      }

      const beforeOn = current.on;
      current.on = input.on;

      if (shouldLogHistory && beforeOn !== input.on) {
        changes.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'on',
          before: beforeOn,
          after: input.on,
        });
      }
    }

    if (input.pan !== undefined) {
      const path = buildMusicianSendPath(input.kind, input.index, busIndex, 'pan');
      const check = validateMusicianWrite(path, input.pan, busIndex);
      if (!check.ok) {
        return { ok: false, busIndex, code: check.code, error: check.error };
      }

      const normalizedPan = clampMusicianPan(input.pan);
      const beforePan = current.pan;
      current.pan = normalizedPan;

      if (shouldLogHistory && beforePan !== normalizedPan) {
        changes.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'pan',
          before: beforePan,
          after: normalizedPan,
        });
      }
    }

    if (input.mode !== undefined) {
      const path = buildMusicianSendPath(input.kind, input.index, busIndex, 'mode');
      const check = validateMusicianWrite(path, input.mode, busIndex);
      if (!check.ok) {
        return { ok: false, busIndex, code: check.code, error: check.error };
      }

      const beforeMode = current.mode;
      current.mode = input.mode;

      if (shouldLogHistory && beforeMode !== input.mode) {
        changes.push({
          sourceId,
          kind: input.kind,
          index: input.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'mode',
          before: beforeMode,
          after: input.mode,
        });
      }
    }

    snap.updatedAt = new Date().toISOString();

    let historyEntry: MixHistoryEntry | undefined;
    if (shouldLogHistory && changes.length > 0) {
      const summary = changes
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
      historyEntry = {
        id: this.nextId('demo-hist'),
        rollbackId: this.nextId('demo-rb'),
        busIndex,
        timestamp: snap.updatedAt,
        origin,
        requestText: input.requestText?.trim() || summary,
        summary,
        changes,
      };
      this.pushHistory(busIndex, historyEntry);
    }

    return {
      ok: true,
      busIndex,
      historyEntry,
      snapshot: structuredClone(snap),
      history: this.getBusHistory(busIndex),
    };
  }

  /**
   * Direct manual bus master fader adjustment (`bus.<busIndex>.fdr`).
   * Strictly scoped to the selected bus, clamped to the ear-safety ceiling (+3 dB)
   * and minimum (-90 dB / -∞), and never recorded in undo/history.
   */
  setMaster(
    busIndex: number,
    input: {
      levelDb: number;
      path?: string;
    },
  ): MixActionResponse {
    if (!isValidBusIndex(busIndex)) {
      return { ok: false, busIndex, code: 'INVALID_BUS', error: `Invalid bus ${busIndex}.` };
    }

    if (typeof input.path === 'string') {
      const rawCheck = validateMusicianMasterPath(input.path, busIndex);
      if (!rawCheck.ok) {
        return { ok: false, busIndex, code: rawCheck.code, error: rawCheck.error };
      }
    }

    if (typeof input.levelDb !== 'number' || !Number.isFinite(input.levelDb)) {
      return {
        ok: false,
        busIndex,
        code: 'INVALID_VALUE',
        error: 'Bus master level requires a finite numeric dB value.',
      };
    }

    const clamped = clampMusicianFaderLevelDb(input.levelDb);
    const path = buildMusicianMasterPath(busIndex);
    const check = validateMusicianMasterWrite(path, clamped, busIndex);
    if (!check.ok) {
      return { ok: false, busIndex, code: check.code, error: check.error };
    }

    const snap = this.ensureBus(busIndex);
    snap.masterDb = clamped;
    snap.updatedAt = new Date().toISOString();

    const busInfo = this.catalog.buses.find((b) => b.busIndex === busIndex);
    if (busInfo) {
      busInfo.faderDb = clamped;
    }

    return {
      ok: true,
      busIndex,
      snapshot: structuredClone(snap),
      history: this.getBusHistory(busIndex),
    };
  }

  /**
   * Resolves a natural-language chat or Quick Action request and applies it to the bus.
   */
  async handleChat(
    busIndex: number,
    input: {
      text: string;
      meSourceIds?: string[];
      stepSizeDb?: number;
      origin?: MixOrigin;
    },
  ): Promise<MixActionResponse> {
    if (!isValidBusIndex(busIndex)) {
      return { ok: false, busIndex, code: 'INVALID_BUS', error: `Invalid bus ${busIndex}.` };
    }

    const snap = this.ensureBus(busIndex);
    const bus = this.catalog.buses.find((b) => b.busIndex === busIndex);
    const meSourceIds =
      input.meSourceIds && input.meSourceIds.length > 0
        ? input.meSourceIds
        : inferMeSourceIds(bus?.name ?? '', this.catalog.sources);

    const resolveResult = await this.resolver.resolve(input.text, {
      busIndex,
      busName: bus?.name ?? `Bus ${busIndex}`,
      sources: this.catalog.sources,
      sends: snap.sends,
      meSourceIds,
      stepSizeDb: input.stepSizeDb ?? 2,
    });

    if (resolveResult.status !== 'resolved') {
      return {
        ok: true,
        busIndex,
        resolveResult,
        snapshot: structuredClone(snap),
        history: this.getBusHistory(busIndex),
      };
    }

    // Handle undo / reset intents directly
    if (resolveResult.actions.some((a) => a.type === 'undo')) {
      const latest = (this.historyByBus.get(busIndex) ?? []).find(
        (e) =>
          !e.undoneBy &&
          e.origin !== 'undo' &&
          e.origin !== 'fader' &&
          e.changes.length > 0,
      );
      if (!latest) {
        return {
          ok: false,
          busIndex,
          code: 'NOTHING_TO_UNDO',
          error: 'Nothing left to undo in this session.',
          resolveResult,
          snapshot: structuredClone(snap),
          history: this.getBusHistory(busIndex),
        };
      }
      const undoRes = this.undo(busIndex, latest.rollbackId);
      return { ...undoRes, resolveResult };
    }

    if (resolveResult.actions.some((a) => a.type === 'reset_session')) {
      const resetRes = this.resetToSessionStart(busIndex);
      return { ...resetRes, resolveResult };
    }

    const changes: MixChangeSummary[] = [];
    for (const action of resolveResult.actions) {
      if (action.type !== 'set_send') continue;
      const src = this.getSource(action.sourceId);
      const current = snap.sends[action.sourceId];
      if (!src || !current) continue;

      if (typeof action.levelDb === 'number') {
        const path = buildMusicianSendPath(action.kind, action.index, busIndex, 'lvl');
        const check = validateMusicianWrite(path, action.levelDb, busIndex);
        if (!check.ok) {
          return { ok: false, busIndex, code: check.code, error: check.error };
        }
        const before = current.levelDb;
        if (Math.abs(before - action.levelDb) >= 0.05) {
          current.levelDb = action.levelDb;
          changes.push({
            sourceId: action.sourceId,
            kind: action.kind,
            index: action.index,
            sourceName: src.name,
            col: src.col,
            path,
            param: 'lvl',
            before,
            after: action.levelDb,
          });
        }
      }

      if (typeof action.on === 'boolean') {
        const path = buildMusicianSendPath(action.kind, action.index, busIndex, 'on');
        const check = validateMusicianWrite(path, action.on, busIndex);
        if (!check.ok) {
          return { ok: false, busIndex, code: check.code, error: check.error };
        }
        const before = current.on;
        if (before !== action.on) {
          current.on = action.on;
          changes.push({
            sourceId: action.sourceId,
            kind: action.kind,
            index: action.index,
            sourceName: src.name,
            col: src.col,
            path,
            param: 'on',
            before,
            after: action.on,
          });
        }
      }
    }

    snap.updatedAt = new Date().toISOString();

    let historyEntry: MixHistoryEntry | undefined;
    if (changes.length > 0) {
      const origin = input.origin ?? 'chat';
      const summary = changes
        .map((c) =>
          c.param === 'lvl'
            ? `${c.sourceName} ${formatMixDb(c.before as number)} → ${formatMixDb(c.after as number)}`
            : `${c.sourceName} ${c.after ? 'ON' : 'OFF'}`,
        )
        .join(', ');
      historyEntry = {
        id: this.nextId('demo-hist'),
        rollbackId: this.nextId('demo-rb'),
        busIndex,
        timestamp: snap.updatedAt,
        origin,
        requestText: input.text.trim(),
        summary,
        changes,
        resolverSource: resolveResult.resolver,
        simulated: resolveResult.simulated,
      };
      this.pushHistory(busIndex, historyEntry);
    }

    return {
      ok: true,
      busIndex,
      resolveResult,
      historyEntry,
      snapshot: structuredClone(snap),
      history: this.getBusHistory(busIndex),
    };
  }

  undo(busIndex: number, rollbackId: string): MixActionResponse {
    if (!isValidBusIndex(busIndex)) {
      return { ok: false, busIndex, code: 'INVALID_BUS', error: `Invalid bus ${busIndex}.` };
    }
    const snap = this.ensureBus(busIndex);
    const list = this.historyByBus.get(busIndex) ?? [];
    const target = list.find((e) => e.rollbackId === rollbackId);
    if (!target || target.origin === 'fader') {
      return { ok: false, busIndex, code: 'NOT_FOUND', error: 'History entry not found for this bus.' };
    }
    if (target.undoneBy) {
      return { ok: false, busIndex, code: 'ALREADY_UNDONE', error: 'That change has already been undone.' };
    }

    const undoChanges: MixChangeSummary[] = [];
    for (const ch of target.changes) {
      const check = validateMusicianWrite(ch.path, ch.before, busIndex, {
        allowRestoreCeiling: true,
      });
      if (!check.ok) {
        return { ok: false, busIndex, code: check.code, error: check.error };
      }
      const send = snap.sends[ch.sourceId];
      if (!send) continue;

      if (ch.param === 'lvl' && typeof ch.before === 'number') {
        const cur = send.levelDb;
        send.levelDb = ch.before;
        undoChanges.push({
          ...ch,
          before: cur,
          after: ch.before,
        });
      } else if (ch.param === 'on' && typeof ch.before === 'boolean') {
        const cur = send.on;
        send.on = ch.before;
        undoChanges.push({
          ...ch,
          before: cur,
          after: ch.before,
        });
      } else if (ch.param === 'pan' && typeof ch.before === 'number') {
        const cur = send.pan;
        send.pan = clampMusicianPan(ch.before);
        undoChanges.push({
          ...ch,
          before: cur,
          after: send.pan,
        });
      } else if (ch.param === 'mode' && isValidMixSendMode(ch.before)) {
        const cur = send.mode;
        send.mode = ch.before;
        undoChanges.push({
          ...ch,
          before: cur,
          after: ch.before,
        });
      }
    }

    snap.updatedAt = new Date().toISOString();
    const historyEntry: MixHistoryEntry = {
      id: this.nextId('demo-hist'),
      rollbackId: this.nextId('demo-rb'),
      busIndex,
      timestamp: snap.updatedAt,
      origin: 'undo',
      requestText: `Undo "${target.requestText}"`,
      summary: `Reverted ${target.summary}`,
      changes: undoChanges,
      revertsRollbackId: target.rollbackId,
    };
    this.pushHistory(busIndex, historyEntry);

    return {
      ok: true,
      busIndex,
      historyEntry,
      snapshot: structuredClone(snap),
      history: this.getBusHistory(busIndex),
    };
  }

  resetToSessionStart(busIndex: number): MixActionResponse {
    if (!isValidBusIndex(busIndex)) {
      return { ok: false, busIndex, code: 'INVALID_BUS', error: `Invalid bus ${busIndex}.` };
    }
    const snap = this.ensureBus(busIndex);
    const start = this.sessionStartByBus.get(busIndex);
    if (!start) {
      return { ok: false, busIndex, code: 'NO_BASELINE', error: 'No session start snapshot available.' };
    }

    const changes: MixChangeSummary[] = [];
    for (const [sourceId, baselineSend] of Object.entries(start.sends)) {
      const current = snap.sends[sourceId];
      const src = this.getSource(sourceId);
      if (!current || !src) continue;

      if (Math.abs(current.levelDb - baselineSend.levelDb) >= 0.05) {
        const path = buildMusicianSendPath(baselineSend.kind, baselineSend.index, busIndex, 'lvl');
        const check = validateMusicianWrite(path, baselineSend.levelDb, busIndex, {
          allowRestoreCeiling: true,
        });
        if (!check.ok) continue;
        const before = current.levelDb;
        current.levelDb = baselineSend.levelDb;
        changes.push({
          sourceId,
          kind: baselineSend.kind,
          index: baselineSend.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'lvl',
          before,
          after: baselineSend.levelDb,
        });
      }

      if (current.on !== baselineSend.on) {
        const path = buildMusicianSendPath(baselineSend.kind, baselineSend.index, busIndex, 'on');
        const check = validateMusicianWrite(path, baselineSend.on, busIndex, {
          allowRestoreCeiling: true,
        });
        if (!check.ok) continue;
        const before = current.on;
        current.on = baselineSend.on;
        changes.push({
          sourceId,
          kind: baselineSend.kind,
          index: baselineSend.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'on',
          before,
          after: baselineSend.on,
        });
      }

      if (current.pan !== baselineSend.pan) {
        const path = buildMusicianSendPath(baselineSend.kind, baselineSend.index, busIndex, 'pan');
        const check = validateMusicianWrite(path, baselineSend.pan, busIndex, {
          allowRestoreCeiling: true,
        });
        if (!check.ok) continue;
        const before = current.pan;
        current.pan = baselineSend.pan;
        changes.push({
          sourceId,
          kind: baselineSend.kind,
          index: baselineSend.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'pan',
          before,
          after: baselineSend.pan,
        });
      }

      if (current.mode !== baselineSend.mode) {
        const path = buildMusicianSendPath(baselineSend.kind, baselineSend.index, busIndex, 'mode');
        const check = validateMusicianWrite(path, baselineSend.mode, busIndex, {
          allowRestoreCeiling: true,
        });
        if (!check.ok) continue;
        const before = current.mode;
        current.mode = baselineSend.mode;
        changes.push({
          sourceId,
          kind: baselineSend.kind,
          index: baselineSend.index,
          sourceName: src.name,
          col: src.col,
          path,
          param: 'mode',
          before,
          after: baselineSend.mode,
        });
      }
    }

    snap.updatedAt = new Date().toISOString();
    let historyEntry: MixHistoryEntry | undefined;
    if (changes.length > 0) {
      historyEntry = {
        id: this.nextId('demo-hist'),
        rollbackId: this.nextId('demo-rb'),
        busIndex,
        timestamp: snap.updatedAt,
        origin: 'reset',
        requestText: 'Reset to Start of Session',
        summary: `Restored ${changes.length} send parameter${changes.length === 1 ? '' : 's'} to session start`,
        changes,
      };
      this.pushHistory(busIndex, historyEntry);
    }

    return {
      ok: true,
      busIndex,
      historyEntry,
      snapshot: structuredClone(snap),
      history: this.getBusHistory(busIndex),
    };
  }
}
