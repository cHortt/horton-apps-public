import { isValidBusIndex } from './sandbox';
import type { MixPreferences, MixQuickStepDb } from './types';

export const STORAGE_KEY_MIX_PREFS = 'wing-rig:mix:prefs:v1';
export const STORAGE_KEY_MIX_DEMO_STATE = 'wing-rig:mix:demo-state:v1';

export const DEFAULT_MIX_PREFERENCES: MixPreferences = {
  selectedBusIndex: 1,
  meMappingByBus: {},
  quickStepDb: 2,
  autoSendDictation: false,
  hideUnusedChannels: false,
  demoModeOverride: 'auto',
};

export interface ParsedMixUrlParams {
  busIndex?: number;
  demoParam?: 'on' | 'off';
}

export function parseMixUrlParams(search: string): ParsedMixUrlParams {
  const params = new URLSearchParams(search);
  const out: ParsedMixUrlParams = {};

  const rawBus = params.get('bus');
  if (rawBus) {
    const parsed = Number.parseInt(rawBus, 10);
    if (isValidBusIndex(parsed)) {
      out.busIndex = parsed;
    }
  }

  const rawDemo = params.get('demo');
  if (rawDemo === '1' || rawDemo === 'true') {
    out.demoParam = 'on';
  } else if (rawDemo === '0' || rawDemo === 'false') {
    out.demoParam = 'off';
  }

  return out;
}

export function readMixPreferences(): MixPreferences {
  if (typeof window === 'undefined') return { ...DEFAULT_MIX_PREFERENCES };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_MIX_PREFS);
    if (!raw) return { ...DEFAULT_MIX_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<MixPreferences>;
    const selectedBusIndex = isValidBusIndex(parsed.selectedBusIndex)
      ? parsed.selectedBusIndex
      : DEFAULT_MIX_PREFERENCES.selectedBusIndex;
    const quickStepDb: MixQuickStepDb =
      parsed.quickStepDb === 1 || parsed.quickStepDb === 2 || parsed.quickStepDb === 3
        ? parsed.quickStepDb
        : DEFAULT_MIX_PREFERENCES.quickStepDb;
    const demoModeOverride =
      parsed.demoModeOverride === 'on' ||
      parsed.demoModeOverride === 'off' ||
      parsed.demoModeOverride === 'auto'
        ? parsed.demoModeOverride
        : 'auto';

    const meMappingByBus: Record<number, string[]> = {};
    if (parsed.meMappingByBus && typeof parsed.meMappingByBus === 'object') {
      for (const [k, v] of Object.entries(parsed.meMappingByBus)) {
        const busNum = Number.parseInt(k, 10);
        if (isValidBusIndex(busNum) && Array.isArray(v)) {
          meMappingByBus[busNum] = v.filter((id): id is string => typeof id === 'string');
        }
      }
    }

    return {
      selectedBusIndex,
      meMappingByBus,
      quickStepDb,
      autoSendDictation: Boolean(parsed.autoSendDictation),
      hideUnusedChannels: Boolean(parsed.hideUnusedChannels),
      demoModeOverride,
    };
  } catch {
    return { ...DEFAULT_MIX_PREFERENCES };
  }
}

export function writeMixPreferences(prefs: MixPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY_MIX_PREFS, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private browsing errors
  }
}
