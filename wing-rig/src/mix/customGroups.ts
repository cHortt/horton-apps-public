import {
  MIX_INFINITY_DB,
  MIX_MIN_LEVEL_DB,
  MIX_PAN_MAX,
  MIX_PAN_MIN,
  clampMusicianFaderLevelDb,
  clampMusicianPan,
  isValidBusIndex,
} from './sandbox';
import type { MixCustomGroup, MixSendState } from './types';

export const STORAGE_KEY_MIX_GROUPS = 'wing-rig:mix:groups:v1';

/** Magnetic center detent snap radius for stereo pan slider (±5 snaps to 0 / C) */
export const PAN_CENTER_SNAP_RADIUS = 5;

/** 12 authentic WING console color indices (2 rows of 6 in the Group Editor) */
export const GROUP_COLOR_SWATCH_INDICES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export type CustomGroupsByBus = Record<number, MixCustomGroup[]>;

/**
 * Formats a stereo send pan value (-100..+100) for compact strip readouts and popovers:
 *   0 -> "C"
 *  -35 -> "L35"
 *  +35 -> "R35"
 */
export function formatPanLabel(pan: number | undefined): string {
  const safe = clampMusicianPan(typeof pan === 'number' ? pan : 0);
  if (safe === 0) return 'C';
  return safe < 0 ? `L${Math.abs(safe)}` : `R${safe}`;
}

/**
 * Applies magnetic center detent snapping to a raw pan slider value (-100..+100).
 * Values within ±5 of center snap cleanly to 0 ("C").
 */
export function applyMagneticPanDetent(rawPan: number): number {
  if (!Number.isFinite(rawPan)) return 0;
  const clamped = Math.max(MIX_PAN_MIN, Math.min(MIX_PAN_MAX, Math.round(rawPan)));
  if (Math.abs(clamped) <= PAN_CENTER_SNAP_RADIUS) {
    return 0;
  }
  return clamped;
}

export interface MixGroupMetrics {
  memberCount: number;
  /** Average dB across member channels (rounded to 0.1 dB; -144 when all at -∞) */
  avgDb: number;
  /** Lowest member channel send level in dB */
  minDb: number;
  /** Highest member channel send level in dB */
  maxDb: number;
  /** True if at least one member send is ON */
  anyOn: boolean;
  /** True if every member send is ON */
  allOn: boolean;
}

/**
 * Computes WING-Q MCA group metrics:
 * - minDb / maxDb reflect the exact lowest and highest member send levels
 * - avgDb is the arithmetic mean of member send levels (treating -∞ members as the -90 dB floor
 *   unless every member is at -∞, in which case avgDb is -144 / -∞)
 */
export function computeGroupMetrics(
  sourceIds: readonly string[],
  sends: Record<string, MixSendState>,
): MixGroupMetrics {
  const memberSends = sourceIds
    .map((id) => sends[id])
    .filter((s): s is MixSendState => Boolean(s));

  if (memberSends.length === 0) {
    return {
      memberCount: 0,
      avgDb: MIX_INFINITY_DB,
      minDb: MIX_INFINITY_DB,
      maxDb: MIX_INFINITY_DB,
      anyOn: false,
      allOn: false,
    };
  }

  let minDb = Infinity;
  let maxDb = -Infinity;
  let sumForAvg = 0;
  let anyActive = false;
  let anyOn = false;
  let allOn = true;

  for (const send of memberSends) {
    const raw = Number.isFinite(send.levelDb) ? send.levelDb : MIX_INFINITY_DB;
    const isInf = raw <= MIX_MIN_LEVEL_DB;
    const normDb = isInf ? MIX_INFINITY_DB : Math.round(raw * 10) / 10;

    if (normDb < minDb) minDb = normDb;
    if (normDb > maxDb) maxDb = normDb;

    if (!isInf) anyActive = true;
    sumForAvg += isInf ? MIX_MIN_LEVEL_DB : normDb;

    if (send.on) anyOn = true;
    else allOn = false;
  }

  const avgDb = anyActive
    ? Math.round((sumForAvg / memberSends.length) * 10) / 10
    : MIX_INFINITY_DB;

  return {
    memberCount: memberSends.length,
    avgDb,
    minDb,
    maxDb,
    anyOn,
    allOn,
  };
}

/**
 * Computes per-member target dB levels when shifting a custom group by `deltaDb`.
 * Every member shifts by the same dB delta, strictly clamped to [-90 dB / -∞, +3 dB].
 */
export function computeGroupDeltaTargets(
  sourceIds: readonly string[],
  startLevelsBySourceId: Record<string, number>,
  deltaDb: number,
): Array<{ sourceId: string; levelDb: number; startLevelDb: number }> {
  const safeDelta = Number.isFinite(deltaDb) ? deltaDb : 0;
  return sourceIds.map((sourceId) => {
    const startLevelDb =
      typeof startLevelsBySourceId[sourceId] === 'number' &&
      Number.isFinite(startLevelsBySourceId[sourceId])
        ? startLevelsBySourceId[sourceId]
        : MIX_INFINITY_DB;

    if (startLevelDb <= MIX_MIN_LEVEL_DB) {
      if (safeDelta <= 0) {
        return { sourceId, levelDb: MIX_INFINITY_DB, startLevelDb };
      }
      return {
        sourceId,
        levelDb: clampMusicianFaderLevelDb(MIX_MIN_LEVEL_DB + safeDelta),
        startLevelDb,
      };
    }

    return {
      sourceId,
      levelDb: clampMusicianFaderLevelDb(startLevelDb + safeDelta),
      startLevelDb,
    };
  });
}

function sanitizeGroup(raw: unknown): MixCustomGroup | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<MixCustomGroup>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const col =
    typeof obj.col === 'number' && Number.isInteger(obj.col) && obj.col >= 1 && obj.col <= 18
      ? obj.col
      : 4;
  const sourceIds = Array.isArray(obj.sourceIds)
    ? Array.from(
        new Set(
          obj.sourceIds.filter(
            (s): s is string => typeof s === 'string' && /^(ch|aux):\d+$/.test(s),
          ),
        ),
      )
    : [];
  if (!id || !name || sourceIds.length === 0) return null;
  return { id, name, col, sourceIds };
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getBrowserLocalStorage(): StorageLike | null {
  const g = globalThis as {
    window?: { localStorage?: StorageLike };
    localStorage?: StorageLike;
  };
  return g.window?.localStorage ?? g.localStorage ?? null;
}

export function readCustomGroupsByBus(): CustomGroupsByBus {
  const storage = getBrowserLocalStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY_MIX_GROUPS);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};

    const result: CustomGroupsByBus = {};
    for (const [k, list] of Object.entries(parsed)) {
      const busIdx = Number.parseInt(k, 10);
      if (!isValidBusIndex(busIdx) || !Array.isArray(list)) continue;
      const cleaned = list
        .map((item) => sanitizeGroup(item))
        .filter((g): g is MixCustomGroup => g !== null);
      if (cleaned.length > 0) {
        result[busIdx] = cleaned;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeCustomGroupsByBus(groupsByBus: CustomGroupsByBus): void {
  const storage = getBrowserLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY_MIX_GROUPS, JSON.stringify(groupsByBus));
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

export function upsertCustomGroupForBus(
  groupsByBus: CustomGroupsByBus,
  busIndex: number,
  group: MixCustomGroup,
): CustomGroupsByBus {
  if (!isValidBusIndex(busIndex)) return groupsByBus;
  const cleaned = sanitizeGroup(group);
  if (!cleaned) return groupsByBus;

  const existing = groupsByBus[busIndex] ?? [];
  const idx = existing.findIndex((g) => g.id === cleaned.id);
  const nextList =
    idx >= 0
      ? existing.map((g, i) => (i === idx ? cleaned : g))
      : [...existing, cleaned];

  return {
    ...groupsByBus,
    [busIndex]: nextList,
  };
}

export function deleteCustomGroupForBus(
  groupsByBus: CustomGroupsByBus,
  busIndex: number,
  groupId: string,
): CustomGroupsByBus {
  if (!isValidBusIndex(busIndex)) return groupsByBus;
  const existing = groupsByBus[busIndex] ?? [];
  const nextList = existing.filter((g) => g.id !== groupId);
  const next: CustomGroupsByBus = { ...groupsByBus };
  if (nextList.length === 0) {
    delete next[busIndex];
  } else {
    next[busIndex] = nextList;
  }
  return next;
}
