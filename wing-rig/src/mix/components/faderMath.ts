import {
  MIX_EAR_SAFETY_MAX_DB,
  MIX_INFINITY_DB,
  MIX_MIN_LEVEL_DB,
  clampMusicianFaderLevelDb,
} from '../sandbox';

/**
 * Audio-taper fader curve mapping send dB (-90..+3 dB) <-> normalized position (0..1)
 * so the useful -20..+3 dB region has comfortable stage resolution.
 */
export function sendDbToFaderPosition(db: number): number {
  if (!Number.isFinite(db) || db <= MIX_MIN_LEVEL_DB) return 0;
  const clamped = Math.max(MIX_MIN_LEVEL_DB, Math.min(MIX_EAR_SAFETY_MAX_DB, db));
  // Piecewise smooth taper:
  // 0.00 -> -90 dB, 0.25 -> -30 dB, 0.78 -> 0 dB, 1.00 -> +3 dB
  if (clamped >= 0) {
    return 0.78 + (clamped / MIX_EAR_SAFETY_MAX_DB) * 0.22;
  }
  if (clamped >= -30) {
    return 0.25 + ((clamped + 30) / 30) * 0.53;
  }
  return ((clamped + 90) / 60) * 0.25;
}

export function faderPositionToSendDb(pos: number): number {
  const clamped = Math.max(0, Math.min(1, pos));
  if (clamped <= 0.01) return MIX_INFINITY_DB;
  let db: number;
  if (clamped >= 0.78) {
    db = ((clamped - 0.78) / 0.22) * MIX_EAR_SAFETY_MAX_DB;
  } else if (clamped >= 0.25) {
    db = -30 + ((clamped - 0.25) / 0.53) * 30;
  } else {
    db = -90 + (clamped / 0.25) * 60;
  }
  return Math.round(db * 10) / 10;
}

export function computeNudgedMasterDb(masterDb: number, deltaDb: number): number {
  const base = masterDb <= MIX_MIN_LEVEL_DB ? (deltaDb > 0 ? -18 : MIX_INFINITY_DB) : masterDb;
  return base === MIX_INFINITY_DB
    ? MIX_INFINITY_DB
    : clampMusicianFaderLevelDb(base + deltaDb);
}
