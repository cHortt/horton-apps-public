import type { BridgeServerMessage } from '../schema/live';
import { isValidBusIndex } from './sandbox';

const FOH_CONSOLE_ID_RE = /(^|[-_])foh($|[-_])/i;

export function isFohConsoleNodeId(consoleNodeId: string): boolean {
  return FOH_CONSOLE_ID_RE.test(consoleNodeId);
}

/**
 * Appends the musician profile marker and initially selected bus to the bridge WebSocket URL.
 * Older bridges ignore query parameters on `/ws`, keeping new `/mix` clients backward compatible.
 */
export function buildMixBridgeWsUrl(baseWsUrl: string, busIndex: number): string {
  try {
    const url = new URL(baseWsUrl);
    url.searchParams.set('client', 'mix');
    if (isValidBusIndex(busIndex)) {
      url.searchParams.set('bus', String(busIndex));
    }
    return url.toString();
  } catch {
    const sep = baseWsUrl.includes('?') ? '&' : '?';
    const busPart = isValidBusIndex(busIndex) ? `&bus=${busIndex}` : '';
    return `${baseWsUrl}${sep}client=mix${busPart}`;
  }
}

/**
 * Extracts `ch` and `aux` pre-fader meter readings from either trimmed `mix_meters`
 * (new bridge) or legacy full `meters` (older bridge), strictly ignoring FOH consoles.
 */
export function extractMixMetersFromMessage(
  msg: BridgeServerMessage,
): Record<string, number> | null {
  if (msg.type === 'mix_meters') {
    if (isFohConsoleNodeId(msg.consoleNodeId)) return null;
    const nextMeters: Record<string, number> = {};
    for (const r of msg.readings) {
      if (r.kind === 'ch' || r.kind === 'aux') {
        nextMeters[`${r.kind}:${r.index}`] = r.preFaderDb;
      }
    }
    return nextMeters;
  }

  if (msg.type === 'meters') {
    const mon = msg.consoles.find((c) => !isFohConsoleNodeId(c.consoleNodeId));
    if (!mon) return null;
    const nextMeters: Record<string, number> = {};
    for (const r of mon.readings) {
      if (r.kind === 'ch' || r.kind === 'aux') {
        nextMeters[`${r.kind}:${r.index}`] = r.preFaderDb;
      }
    }
    return nextMeters;
  }

  return null;
}
