/**
 * Hard Per-Bus Sandbox Validator for Phase 3 Musician /mix endpoints.
 *
 * Enforced on the bridge (and mirrored in the client/demo engine):
 * Musicians may ONLY write:
 *   - ch.<1..40>.send.<selectedBus>.lvl
 *   - ch.<1..40>.send.<selectedBus>.on
 *   - aux.<1..8>.send.<selectedBus>.lvl
 *   - aux.<1..8>.send.<selectedBus>.on
 *
 * Everything else (FOH console, other buses, main/mtx/dca, routing, preamps,
 * phantom power, EQ/dynamics, channel faders, mutes, bus masters, system config)
 * is strictly rejected.
 */

import type { MixSourceKind } from './types';

export const MIX_MAX_BUS_INDEX = 16;
export const MIX_MAX_CH_INDEX = 40;
export const MIX_MAX_AUX_INDEX = 8;

/** Hard cap on any single chat/resolver request delta */
export const MIX_MAX_REQUEST_DELTA_DB = 6;
/** Ear-safety ceiling on resulting send level for musician requests */
export const MIX_EAR_SAFETY_MAX_DB = 3;
/** Minimum active fader dB before -∞ */
export const MIX_MIN_LEVEL_DB = -90;
/** WING -∞ sentinel value */
export const MIX_INFINITY_DB = -144;
/** Absolute hardware ceiling allowed ONLY when restoring pre-existing console values via undo/reset */
export const MIX_RESTORE_MAX_DB = 10;

export interface ParsedMusicianSendPath {
  /** Normalized Behringer WING dot path, e.g. "ch.11.send.3.lvl" */
  normalizedPath: string;
  kind: MixSourceKind;
  index: number;
  busIndex: number;
  param: 'lvl' | 'on';
  sourceId: string;
}

export type SandboxValidationResult =
  | {
      ok: true;
      parsed: ParsedMusicianSendPath;
    }
  | {
      ok: false;
      code:
        | 'INVALID_BUS'
        | 'PATH_FORBIDDEN'
        | 'CROSS_BUS_FORBIDDEN'
        | 'OUT_OF_RANGE'
        | 'INVALID_VALUE'
        | 'CONSOLE_FORBIDDEN';
      error: string;
    };

const STRICT_SEND_PATH_RE = /^(ch|aux)[./]([1-9]\d*)[./]send[./]([1-9]\d*)[./](lvl|on)$/;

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
 * Builds a canonical WING dot-notation send path after validating bounds.
 */
export function buildMusicianSendPath(
  kind: MixSourceKind,
  index: number,
  busIndex: number,
  param: 'lvl' | 'on',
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
      error: `Path "${rawPath}" is forbidden: musicians may only adjust ch/aux send lvl or on.`,
    };
  }

  const kind = match[1] as MixSourceKind;
  const index = Number.parseInt(match[2], 10);
  const pathBus = Number.parseInt(match[3], 10);
  const param = match[4] as 'lvl' | 'on';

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
