import type { RigDocument } from '../schema/rig';
import type { SnapPatchOp, StagedPatchEntry } from '../schema/patch';
import type { WingParameterWrite, WingPrimitiveValue } from '../schema/live';
import { getStereoPartnerSlot } from './snapPatcher';

export interface CompiledConsolePatchBatch {
  consoleNodeId: string;
  writes: WingParameterWrite[];
  touchesPhantom48v: boolean;
  touchesOutputRouting: boolean;
  touchesHeadampParams: boolean;
}

function compileSingleInputSlotWrites(
  group: string,
  slot: number,
  op: Extract<SnapPatchOp, { type: 'set-input' }>,
  summary: string,
): WingParameterWrite[] {
  const base = `io.in.${group}.${slot}`;
  const out: WingParameterWrite[] = [];

  if (op.name !== undefined) {
    out.push({ path: `${base}.name`, value: op.name, summary, risk: 'standard' });
  }
  if (op.mode !== undefined) {
    out.push({ path: `${base}.mode`, value: op.mode, summary, risk: 'standard' });
  }
  if (op.gainDb !== undefined) {
    out.push({ path: `${base}.g`, value: op.gainDb, summary, risk: 'headamp-gain' });
  }
  if (op.phantom48v !== undefined) {
    out.push({ path: `${base}.vph`, value: op.phantom48v, summary, risk: 'phantom48v' });
  }
  if (op.polarityInverted !== undefined) {
    out.push({ path: `${base}.pol`, value: op.polarityInverted, summary, risk: 'standard' });
  }
  if (op.muted !== undefined) {
    out.push({ path: `${base}.mute`, value: op.muted, summary, risk: 'standard' });
  }
  if (op.colorIndex !== undefined) {
    out.push({ path: `${base}.col`, value: op.colorIndex, summary, risk: 'standard' });
  }
  if (op.tags !== undefined) {
    out.push({ path: `${base}.tags`, value: op.tags, summary, risk: 'standard' });
  }
  return out;
}

/**
 * Compiles a single canonical SnapPatchOp into exact verified Behringer WING
 * Native TCP 2222 parameter writes (mirroring ae_data.* paths in snapPatcher.ts).
 */
export function compilePatchOpToWingWrites(
  op: SnapPatchOp,
  summary: string = op.type,
): WingParameterWrite[] {
  switch (op.type) {
    case 'set-input': {
      const writes = compileSingleInputSlotWrites(op.group, op.slot, op, summary);
      if (op.mode === 'ST' && op.pairStereoSlot !== false) {
        const partner = getStereoPartnerSlot(op.slot);
        writes.push(...compileSingleInputSlotWrites(op.group, partner, op, `${summary} (stereo pair)`));
      }
      return writes;
    }

    case 'set-output': {
      const base = `io.out.${op.group}.${op.slot}`;
      const inVal = op.sourceGroup === 'OFF' ? 1 : Math.max(1, Math.floor(op.sourceSlot));
      return [
        { path: `${base}.grp`, value: op.sourceGroup, summary, risk: 'output-routing' },
        { path: `${base}.in`, value: inVal, summary, risk: 'output-routing' },
      ];
    }

    case 'set-channel-strip': {
      const root = `${op.kind}.${op.index}`;
      const writes: WingParameterWrite[] = [];

      if (op.name !== undefined) {
        writes.push({ path: `${root}.name`, value: op.name, summary, risk: 'standard' });
      }
      if (op.clink !== undefined) {
        writes.push({ path: `${root}.clink`, value: op.clink, summary, risk: 'standard' });
      }
      if (op.colorIndex !== undefined) {
        writes.push({ path: `${root}.col`, value: op.colorIndex, summary, risk: 'standard' });
      }
      if (op.tags !== undefined) {
        writes.push({ path: `${root}.tags`, value: op.tags, summary, risk: 'standard' });
      }

      if (op.sourceGroup !== undefined) {
        writes.push({
          path: `${root}.in.conn.grp`,
          value: op.sourceGroup,
          summary,
          risk: 'standard',
        });
        if (op.sourceGroup === 'OFF') {
          writes.push({ path: `${root}.in.conn.in`, value: 1, summary, risk: 'standard' });
        } else if (op.sourceSlot !== undefined) {
          writes.push({
            path: `${root}.in.conn.in`,
            value: Math.max(1, Math.floor(op.sourceSlot)),
            summary,
            risk: 'standard',
          });
        }
      }

      if (op.altSourceGroup !== undefined) {
        writes.push({
          path: `${root}.in.conn.altgrp`,
          value: op.altSourceGroup,
          summary,
          risk: 'standard',
        });
        if (op.altSourceGroup === 'OFF') {
          writes.push({ path: `${root}.in.conn.altin`, value: 1, summary, risk: 'standard' });
        } else if (op.altSourceSlot !== undefined) {
          writes.push({
            path: `${root}.in.conn.altin`,
            value: Math.max(1, Math.floor(op.altSourceSlot)),
            summary,
            risk: 'standard',
          });
        }
      }

      if (op.busSendToggles) {
        for (const [busIdx, enabled] of Object.entries(op.busSendToggles)) {
          writes.push({
            path: `${root}.send.${busIdx}.on`,
            value: Boolean(enabled),
            summary,
            risk: 'standard',
          });
        }
      }

      if (op.mainSendToggles) {
        for (const [mainIdx, enabled] of Object.entries(op.mainSendToggles)) {
          writes.push({
            path: `${root}.main.${mainIdx}.on`,
            value: Boolean(enabled),
            summary,
            risk: 'standard',
          });
        }
      }

      return writes;
    }

    case 'set-bus': {
      const root = `${op.kind}.${op.index}`;
      const writes: WingParameterWrite[] = [];
      if (op.name !== undefined) {
        writes.push({ path: `${root}.name`, value: op.name, summary, risk: 'standard' });
      }
      if (op.mono !== undefined && op.kind === 'bus') {
        writes.push({ path: `${root}.busmono`, value: op.mono, summary, risk: 'standard' });
      }
      if (op.muted !== undefined) {
        writes.push({ path: `${root}.mute`, value: op.muted, summary, risk: 'standard' });
      }
      if (op.colorIndex !== undefined) {
        writes.push({ path: `${root}.col`, value: op.colorIndex, summary, risk: 'standard' });
      }
      if (op.tags !== undefined) {
        writes.push({ path: `${root}.tags`, value: op.tags, summary, risk: 'standard' });
      }
      return writes;
    }

    case 'set-monitor-source': {
      const cleaned = op.sourceRef.trim().toUpperCase() || 'OFF';
      return [
        {
          path: `cfg.mon.${op.monitorIndex}.src`,
          value: cleaned,
          summary,
          risk: 'output-routing',
        },
      ];
    }
  }
}

/**
 * Compiles a list of staged Patch Studio entries grouped by consoleNodeId,
 * coalescing multiple writes to the same parameter path (last staged edit wins).
 */
export function compileStagedEntriesToWingBatches(
  entries: StagedPatchEntry[],
): CompiledConsolePatchBatch[] {
  const byConsole = new Map<string, Map<string, WingParameterWrite>>();

  for (const entry of entries) {
    let writeMap = byConsole.get(entry.consoleNodeId);
    if (!writeMap) {
      writeMap = new Map();
      byConsole.set(entry.consoleNodeId, writeMap);
    }
    const writes = compilePatchOpToWingWrites(entry.op, entry.summary);
    for (const w of writes) {
      writeMap.set(w.path, w);
    }
  }

  const batches: CompiledConsolePatchBatch[] = [];
  for (const [consoleNodeId, writeMap] of byConsole.entries()) {
    const writes = Array.from(writeMap.values());
    if (writes.length === 0) continue;
    batches.push({
      consoleNodeId,
      writes,
      touchesPhantom48v: writes.some((w) => w.risk === 'phantom48v'),
      touchesOutputRouting: writes.some((w) => w.risk === 'output-routing'),
      touchesHeadampParams: writes.some(
        (w) => w.risk === 'headamp-gain' || w.risk === 'phantom48v',
      ),
    });
  }

  return batches;
}

/**
 * Reads the expected pre-edit parameter values from the user's committed RigDocument
 * for every path touched by staged entries, enabling external desk drift detection
 * before pushing live.
 */
export function extractExpectedValuesFromRig(
  committedRig: RigDocument,
  entries: StagedPatchEntry[],
): Record<string, Record<string, WingPrimitiveValue>> {
  const result: Record<string, Record<string, WingPrimitiveValue>> = {};
  const batches = compileStagedEntriesToWingBatches(entries);

  for (const batch of batches) {
    const node = committedRig.nodes.find((n) => n.id === batch.consoleNodeId);
    if (!node) continue;

    const map: Record<string, WingPrimitiveValue> = {};
    for (const w of batch.writes) {
      const val = readRigValueForWingPath(node, w.path);
      if (val !== undefined) {
        map[w.path] = val;
      }
    }
    if (Object.keys(map).length > 0) {
      result[batch.consoleNodeId] = map;
    }
  }

  return result;
}

function readRigValueForWingPath(
  node: RigDocument['nodes'][number],
  dottedPath: string,
): WingPrimitiveValue | undefined {
  const parts = dottedPath.split('.');

  // io.in.<GRP>.<slot>.<field>
  if (parts[0] === 'io' && parts[1] === 'in' && parts.length === 5) {
    const [, , group, slotStr, field] = parts;
    const slot = Number.parseInt(slotStr, 10);
    const pg = node.portGroups.find((p) => p.code === group && p.direction === 'input');
    const ch = pg?.channels.find((c) => c.slot === slot);
    if (!ch) return undefined;
    switch (field) {
      case 'name':
        return ch.rawName;
      case 'mode':
        return ch.mode;
      case 'g':
        return ch.gainDb ?? 0;
      case 'vph':
        return Boolean(ch.phantom48v);
      case 'pol':
        return Boolean(ch.polarityInverted);
      case 'mute':
        return Boolean(ch.muted);
      case 'col':
        return ch.colorIndex ?? 1;
      case 'tags':
        return ch.tags ?? '';
      default:
        return undefined;
    }
  }

  // ch.<idx>.* or aux.<idx>.*
  if ((parts[0] === 'ch' || parts[0] === 'aux') && parts.length >= 3) {
    const kind = parts[0];
    const index = Number.parseInt(parts[1], 10);
    const strip = node.channelStrips?.find((s) => s.kind === kind && s.index === index);
    if (!strip) return undefined;
    if (parts.length === 3) {
      switch (parts[2]) {
        case 'name':
          return strip.rawName;
        case 'clink':
          return strip.clink;
        case 'col':
          return strip.colorIndex ?? 1;
        case 'tags':
          return strip.tags ?? '';
        default:
          return undefined;
      }
    }
    if (parts[2] === 'in' && parts[3] === 'conn' && parts.length === 5) {
      switch (parts[4]) {
        case 'grp':
          return strip.sourceGroup;
        case 'in':
          return strip.sourceSlot;
        case 'altgrp':
          return strip.altSourceGroup ?? 'OFF';
        case 'altin':
          return strip.altSourceSlot ?? 1;
        default:
          return undefined;
      }
    }
    if (parts[2] === 'send' && parts[4] === 'on' && parts.length === 5) {
      const busIndex = Number.parseInt(parts[3], 10);
      return strip.busSends.some((s) => s.busIndex === busIndex);
    }
    if (parts[2] === 'main' && parts[4] === 'on' && parts.length === 5) {
      const mainIndex = Number.parseInt(parts[3], 10);
      return strip.mainSends.includes(mainIndex);
    }
  }

  // bus.<idx>.* / main.<idx>.* / mtx.<idx>.*
  if ((parts[0] === 'bus' || parts[0] === 'main' || parts[0] === 'mtx') && parts.length === 3) {
    const kind = parts[0];
    const index = Number.parseInt(parts[1], 10);
    const bus = node.mixBuses.find((b) => b.kind === kind && b.index === index);
    if (!bus) return undefined;
    switch (parts[2]) {
      case 'name':
        return bus.rawName;
      case 'busmono':
        return bus.mono;
      case 'mute':
        return bus.muted;
      case 'col':
        return bus.colorIndex ?? 1;
      case 'tags':
        return bus.tags ?? '';
      default:
        return undefined;
    }
  }

  return undefined;
}
