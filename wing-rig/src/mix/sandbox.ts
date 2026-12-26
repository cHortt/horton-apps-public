/**
 * Hard Per-Bus Sandbox Validator for Phase 3 Musician /mix endpoints.
 *
 * Enforced on the bridge (and mirrored in the client/demo engine):
 * Musicians may ONLY write:
 *   - Send paths (chat, Quick Actions, and manual send faders / pan / tap mode):
 *       - ch.<1..40>.send.<selectedBus>.(lvl|on|pan|mode)
 *       - aux.<1..8>.send.<selectedBus>.(lvl|on|pan|mode)
 *   - Manual bus master fader (Live Fader Mixer manual control ONLY — never chat/Quick Actions):
 *       - bus.<selectedBus>.fdr  (enforcing -90..+3 dB ear-safety ceiling, plus -∞)
 *
 * Everything else (FOH console, other buses' sends or masters, bus mute, main/mtx/dca,
 * routing, preamps, phantom power, EQ/dynamics, channel faders, mutes, system config)
 * is strictly rejected.
 */

import type { MixSendMode, MixSourceKind } from './types';

export const MIX_MAX_BUS_INDEX = 16;
export const MIX_MAX_CH_INDEX = 40;
export const MIX_MAX_AUX_INDEX = 8;

/** Hard cap on any single chat/resolver request delta */
export const MIX_MAX_REQUEST_DELTA_DB = 6;
/** Ear-safety ceiling on resulting send and bus master levels for musician controls */
export const MIX_EAR_SAFETY_MAX_DB = 3;
/** Minimum active fader dB before -∞ */
export const MIX_MIN_LEVEL_DB = -90;
/** WING -∞ sentinel value */
export const MIX_INFINITY_DB = -144;
/** Absolute hardware ceiling allowed ONLY when restoring pre-existing console values via undo/reset */
export const MIX_RESTORE_MAX_DB = 10;
/** Stereo send pan bounds (-100 = L100, 0 = C, +100 = R100) */
export const MIX_PAN_MIN = -100;
export const MIX_PAN_MAX = 100;
/** Valid Behringer WING native send mode enum values */
export const MIX_SEND_MODES: readonly MixSendMode[] = ['PRE', 'POST'] as const;

export type MusicianSendParam = 'lvl' | 'on' | 'pan' | 'mode';

export interface ParsedMusicianSendPath {
  /** Normalized Behringer WING dot path, e.g. "ch.11.send.3.lvl" */
  normalizedPath: string;
  kind: MixSourceKind;
  index: number;
  busIndex: number;
  param: MusicianSendParam;
  sourceId: string;
}

export interface ParsedMusicianMasterPath {
  /** Normalized Behringer WING dot path, e.g. "bus.3.fdr" */
  normalizedPath: string;
  kind: 'bus';
  busIndex: number;
  param: 'fdr';
}

export type SandboxValidationErrorCode =
  | 'INVALID_BUS'
  | 'PATH_FORBIDDEN'
  | 'CROSS_BUS_FORBIDDEN'
  | 'OUT_OF_RANGE'
  | 'INVALID_VALUE'
  | 'CONSOLE_FORBIDDEN';

export type SandboxValidationResult =
  | {
      ok: true;
      parsed: ParsedMusicianSendPath;
    }
  | {
      ok: false;
      code: SandboxValidationErrorCode;
      error: string;
    };

export type SandboxMasterValidationResult =
  | {
      ok: true;
      parsed: ParsedMusicianMasterPath;
    }
  | {
      ok: false;
      code: SandboxValidationErrorCode;
      error: string;
    };

const STRICT_SEND_PATH_RE = /^(ch|aux)[./]([1-9]\d*)[./]send[./]([1-9]\d*)[./](lvl|on|pan|mode)$/;
const STRICT_MASTER_PATH_RE = /^bus[./]([1-9]\d*)[./]fdr$/;

/**
 * Validates that a busIndex is an integer between 1 and 16.
 */
export function isValidBusIndex(busIndex: unknown): busIndex is number {
  return (
    typeof busIndex === 'number' &&
    Number.isInteger(busIndex) &&
    busIndex >= 1 &&
    busIndex <= MIX_MAX_BUS_INDEX
  );
}

/**
 * Validates that a value is a Behringer WING native send mode ('PRE' | 'POST').
 */
export function isValidMixSendMode(value: unknown): value is MixSendMode {
  return value === 'PRE' || value === 'POST';
}

/**
 * Clamps a stereo send pan value to the valid integer range [-100, 100].
 * Non-finite inputs fall back safely to center (0).
 */
export function clampMusicianPan(pan: number): number {
  if (!Number.isFinite(pan)) return 0;
  const rounded = Math.round(Math.max(MIX_PAN_MIN, Math.min(MIX_PAN_MAX, pan)));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Clamps a manual fader or bus master dB value to the musician ear-safety range:
 *   <= -90 dB -> -144 (-∞)
 *   -90..+3 dB -> rounded to 0.1 dB
 *   > +3 dB -> +3 dB
 */
export function clampMusicianFaderLevelDb(levelDb: number): number {
  if (!Number.isFinite(levelDb) || levelDb <= MIX_MIN_LEVEL_DB) {
    return MIX_INFINITY_DB;
  }
  return Math.round(Math.min(MIX_EAR_SAFETY_MAX_DB, levelDb) * 10) / 10;
}

/**
 * Builds a canonical WING dot-notation send path after validating bounds.
 */
export function buildMusicianSendPath(
  kind: MixSourceKind,
  index: number,
  busIndex: number,
  param: MusicianSendParam,
): string {
  if (!isValidBusIndex(busIndex)) {
    throw new Error(`Invalid bus index: ${String(busIndex)}`);
  }
  const maxIdx = kind === 'ch' ? MIX_MAX_CH_INDEX : MIX_MAX_AUX_INDEX;
  if (!Number.isInteger(index) || index < 1 || index > maxIdx) {
    throw new Error(`Invalid ${kind} index: ${String(index)}`);
  }
  return `${kind}.${index}.send.${busIndex}.${param}`;
}

/**
 * Builds a canonical WING dot-notation bus master fader path after validating bounds.
 */
export function buildMusicianMasterPath(busIndex: number): string {
  if (!isValidBusIndex(busIndex)) {
    throw new Error(`Invalid bus index: ${String(busIndex)}`);
  }
  return `bus.${busIndex}.fdr`;
}

/**
 * Validates a manual bus master path (accepting dot `bus.B.fdr` or slash `/bus/B/fdr`)
 * strictly scoped to `selectedBusIndex`.
 */
export function validateMusicianMasterPath(
  rawPath: string,
  selectedBusIndex: number,
): SandboxMasterValidationResult {
  if (!isValidBusIndex(selectedBusIndex)) {
    return {
      ok: false,
      code: 'INVALID_BUS',
      error: `Selected monitor bus must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
    };
  }

  if (typeof rawPath !== 'string') {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: 'Parameter path must be a non-empty string.',
    };
  }

  const trimmed = rawPath.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('..') || /\s/.test(trimmed)) {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: `Path "${rawPath}" is outside the musician bus master sandbox.`,
    };
  }

  const usesSlash = trimmed.includes('/');
  const usesDot = trimmed.includes('.');
  if (usesSlash && usesDot) {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: `Path "${rawPath}" mixes path separators and is rejected.`,
    };
  }

  const match = STRICT_MASTER_PATH_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: `Path "${rawPath}" is forbidden: master control may only adjust bus.<selectedBus>.fdr.`,
    };
  }

  const pathBus = Number.parseInt(match[1], 10);
  if (!isValidBusIndex(pathBus)) {
    return {
      ok: false,
      code: 'OUT_OF_RANGE',
      error: `Bus index ${pathBus} is out of range (1..${MIX_MAX_BUS_INDEX}).`,
    };
  }

  if (pathBus !== selectedBusIndex) {
    return {
      ok: false,
      code: 'CROSS_BUS_FORBIDDEN',
      error: `Cross-bus write rejected: path targets Bus ${pathBus} master, but active musician bus is Bus ${selectedBusIndex}.`,
    };
  }

  return {
    ok: true,
    parsed: {
      normalizedPath: `bus.${pathBus}.fdr`,
      kind: 'bus',
      busIndex: pathBus,
      param: 'fdr',
    },
  };
}

/**
 * Validates both path AND value for a manual musician bus master fader write.
 * Enforces bus-scoping (`bus.<selectedBus>.fdr`), Monitor Console only,
 * ear-safety ceiling (+3 dB), and minimum (-90 dB, with -∞ allowed at -144).
 */
export function validateMusicianMasterWrite(
  rawPath: string,
  value: unknown,
  selectedBusIndex: number,
  options?: { consoleRole?: string; consoleNodeId?: string },
): SandboxMasterValidationResult {
  if (
    options?.consoleRole === 'foh' ||
    (options?.consoleNodeId && /(^|[-_])foh($|[-_])/i.test(options.consoleNodeId))
  ) {
    return {
      ok: false,
      code: 'CONSOLE_FORBIDDEN',
      error: 'FOH console writes are strictly forbidden from musician endpoints.',
    };
  }

  const pathCheck = validateMusicianMasterPath(rawPath, selectedBusIndex);
  if (!pathCheck.ok) return pathCheck;

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return {
      ok: false,
      code: 'INVALID_VALUE',
      error: `Bus master level "${pathCheck.parsed.normalizedPath}" requires a finite numeric dB value.`,
    };
  }

  if (
    value !== MIX_INFINITY_DB &&
    (value < MIX_MIN_LEVEL_DB || value > MIX_EAR_SAFETY_MAX_DB)
  ) {
    return {
      ok: false,
      code: 'INVALID_VALUE',
      error: `Bus master level ${value} dB is outside allowed range (-∞ or ${MIX_MIN_LEVEL_DB}..+${MIX_EAR_SAFETY_MAX_DB} dB).`,
    };
  }

  return pathCheck;
}

/**
 * Validates a parameter path (accepting either dot notation `ch.N.send.B.lvl`
 * or slash notation `ch/N/send/B/lvl`) against the musician's selected bus.
 */
export function validateMusicianPath(
  rawPath: string,
  selectedBusIndex: number,
): SandboxValidationResult {
  if (!isValidBusIndex(selectedBusIndex)) {
    return {
      ok: false,
      code: 'INVALID_BUS',
      error: `Selected monitor bus must be an integer between 1 and ${MIX_MAX_BUS_INDEX}.`,
    };
  }

  if (typeof rawPath !== 'string') {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: 'Parameter path must be a non-empty string.',
    };
  }

  const trimmed = rawPath.trim().replace(/^\/+/, '');
  // Reject mixed separators, whitespace, traversal, or unexpected characters immediately
  if (!trimmed || trimmed.includes('..') || /\s/.test(trimmed)) {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: `Path "${rawPath}" is outside the musician per-bus send sandbox.`,
    };
  }

  const usesSlash = trimmed.includes('/');
  const usesDot = trimmed.includes('.');
  if (usesSlash && usesDot) {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: `Path "${rawPath}" mixes path separators and is rejected.`,
    };
  }

  const match = STRICT_SEND_PATH_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      code: 'PATH_FORBIDDEN',
      error: `Path "${rawPath}" is forbidden: musicians may only adjust ch/aux send lvl, on, pan, or mode.`,
    };
  }

  const kind = match[1] as MixSourceKind;
  const index = Number.parseInt(match[2], 10);
  const pathBus = Number.parseInt(match[3], 10);
  const param = match[4] as MusicianSendParam;

  const maxIndex = kind === 'ch' ? MIX_MAX_CH_INDEX : MIX_MAX_AUX_INDEX;
  if (!Number.isInteger(index) || index < 1 || index > maxIndex) {
    return {
      ok: false,
      code: 'OUT_OF_RANGE',
      error: `${kind.toUpperCase()} index ${index} is out of range (1..${maxIndex}).`,
    };
  }

  if (!isValidBusIndex(pathBus)) {
    return {
      ok: false,
      code: 'OUT_OF_RANGE',
      error: `Bus index ${pathBus} is out of range (1..${MIX_MAX_BUS_INDEX}).`,
    };
  }

  if (pathBus !== selectedBusIndex) {
    return {
      ok: false,
      code: 'CROSS_BUS_FORBIDDEN',
      error: `Cross-bus write rejected: path targets Bus ${pathBus}, but active musician bus is Bus ${selectedBusIndex}.`,
    };
  }

  const normalizedPath = `${kind}.${index}.send.${pathBus}.${param}`;
  return {
    ok: true,
    parsed: {
      normalizedPath,
      kind,
      index,
      busIndex: pathBus,
      param,
      sourceId: `${kind}:${index}`,
    },
  };
}

/**
 * Validates both path AND value for a musician write.
 * When `allowRestoreCeiling` is true (used only for undo/reset restoring pre-existing console state),
 * levels up to +10 dB are allowed; otherwise the ear-safety +3 dB ceiling is enforced.
 */
export function validateMusicianWrite(
  rawPath: string,
  value: unknown,
  selectedBusIndex: number,
  options?: { allowRestoreCeiling?: boolean; consoleRole?: string; consoleNodeId?: string },
): SandboxValidationResult {
  if (
    options?.consoleRole === 'foh' ||
    (options?.consoleNodeId && /(^|[-_])foh($|[-_])/i.test(options.consoleNodeId))
  ) {
    return {
      ok: false,
      code: 'CONSOLE_FORBIDDEN',
      error: 'FOH console writes are strictly forbidden from musician endpoints.',
    };
  }

  const pathCheck = validateMusicianPath(rawPath, selectedBusIndex);
  if (!pathCheck.ok) return pathCheck;

  const { param } = pathCheck.parsed;
  if (param === 'on') {
    if (typeof value !== 'boolean') {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        error: `Send ON parameter "${pathCheck.parsed.normalizedPath}" requires a boolean value.`,
      };
    }
    return pathCheck;
  }

  if (param === 'pan') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        error: `Send pan "${pathCheck.parsed.normalizedPath}" requires a finite numeric value (${MIX_PAN_MIN}..${MIX_PAN_MAX}).`,
      };
    }
    if (value < MIX_PAN_MIN || value > MIX_PAN_MAX) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        error: `Send pan ${value} is outside allowed range (${MIX_PAN_MIN}..+${MIX_PAN_MAX}).`,
      };
    }
    return pathCheck;
  }

  if (param === 'mode') {
    if (!isValidMixSendMode(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        error: `Send mode "${pathCheck.parsed.normalizedPath}" must be "PRE" or "POST".`,
      };
    }
    return pathCheck;
  }

  // param === 'lvl'
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return {
      ok: false,
      code: 'INVALID_VALUE',
      error: `Send level "${pathCheck.parsed.normalizedPath}" requires a finite numeric dB value.`,
    };
  }

  const maxAllowed = options?.allowRestoreCeiling ? MIX_RESTORE_MAX_DB : MIX_EAR_SAFETY_MAX_DB;
  if (value < MIX_INFINITY_DB || value > maxAllowed) {
    return {
      ok: false,
      code: 'INVALID_VALUE',
      error: `Send level ${value} dB is outside allowed range (${MIX_INFINITY_DB}..+${maxAllowed} dB).`,
    };
  }

  return pathCheck;
}

/**
 * Clamps a requested relative dB delta to the hard ±6 dB per-request cap and
 * applies the +3 dB ear-safety ceiling to the resulting level.
 */
export function computeSafeTargetSendLevel(
  currentLevelDb: number,
  requestedDeltaDb: number,
): {
  targetLevelDb: number;
  appliedDeltaDb: number;
  wasDeltaCapped: boolean;
  wasCeilingCapped: boolean;
} {
  const safeCurrent =
    Number.isFinite(currentLevelDb) && currentLevelDb > MIX_MIN_LEVEL_DB
      ? currentLevelDb
      : -18; // If currently at -∞ and musician asks for "more", start from an audible floor before applying delta

  let clampedDelta = requestedDeltaDb;
  let wasDeltaCapped = false;
  if (clampedDelta > MIX_MAX_REQUEST_DELTA_DB) {
    clampedDelta = MIX_MAX_REQUEST_DELTA_DB;
    wasDeltaCapped = true;
  } else if (clampedDelta < -MIX_MAX_REQUEST_DELTA_DB) {
    clampedDelta = -MIX_MAX_REQUEST_DELTA_DB;
    wasDeltaCapped = true;
  }

  // If currently at -∞ and musician asked to turn it DOWN further, stay at -∞
  if ((!Number.isFinite(currentLevelDb) || currentLevelDb <= MIX_MIN_LEVEL_DB) && clampedDelta <= 0) {
    return {
      targetLevelDb: MIX_INFINITY_DB,
      appliedDeltaDb: 0,
      wasDeltaCapped,
      wasCeilingCapped: false,
    };
  }

  let rawTarget = safeCurrent + clampedDelta;
  let wasCeilingCapped = false;

  if (rawTarget > MIX_EAR_SAFETY_MAX_DB) {
    rawTarget = MIX_EAR_SAFETY_MAX_DB;
    wasCeilingCapped = true;
  } else if (rawTarget <= MIX_MIN_LEVEL_DB) {
    rawTarget = MIX_INFINITY_DB;
  }

  const targetLevelDb =
    rawTarget === MIX_INFINITY_DB ? MIX_INFINITY_DB : Math.round(rawTarget * 10) / 10;
  const appliedDeltaDb =
    targetLevelDb === MIX_INFINITY_DB
      ? 0
      : Math.round((targetLevelDb - safeCurrent) * 10) / 10;

  return {
    targetLevelDb,
    appliedDeltaDb,
    wasDeltaCapped,
    wasCeilingCapped,
  };
}
