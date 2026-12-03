import { describe, expect, it } from 'vitest';
import {
  buildDefaultBridgeWsUrl,
  isLocalLanHostname,
  normalizeBridgeWsUrl,
} from './useLiveBridge';

describe('useLiveBridge LAN safety & URL helpers', () => {
  it('identifies loopback and private RFC1918 LAN hosts only', () => {
    expect(isLocalLanHostname('localhost')).toBe(true);
    expect(isLocalLanHostname('127.0.0.1')).toBe(true);
    expect(isLocalLanHostname('wing-bridge.local')).toBe(true);
    expect(isLocalLanHostname('192.168.1.40')).toBe(true);
    expect(isLocalLanHostname('10.10.20.5')).toBe(true);
    expect(isLocalLanHostname('172.16.0.10')).toBe(true);
    expect(isLocalLanHostname('172.31.255.254')).toBe(true);

    // Public hosts like GitHub Pages must never auto-probe LAN
    expect(isLocalLanHostname('chortt.github.io')).toBe(false);
    expect(isLocalLanHostname('example.com')).toBe(false);
    expect(isLocalLanHostname('172.32.0.1')).toBe(false);
  });

  it('builds same-origin WebSocket URLs on LAN and defaults to localhost:8765 on public hosts', () => {
    expect(
      buildDefaultBridgeWsUrl({
        protocol: 'http:',
        host: 'wing-bridge.local:8765',
        hostname: 'wing-bridge.local',
      }),
    ).toBe('ws://wing-bridge.local:8765/ws');

    expect(
      buildDefaultBridgeWsUrl({
        protocol: 'https:',
        host: 'chortt.github.io',
        hostname: 'chortt.github.io',
      }),
    ).toBe('ws://localhost:8765/ws');
  });

  it('normalizes user-entered bridge URLs cleanly', () => {
    expect(normalizeBridgeWsUrl('localhost:8765')).toBe('ws://localhost:8765/ws');
    expect(normalizeBridgeWsUrl('http://192.168.1.40:8765')).toBe('ws://192.168.1.40:8765/ws');
    expect(normalizeBridgeWsUrl('ws://localhost:8765/ws')).toBe('ws://localhost:8765/ws');
    expect(normalizeBridgeWsUrl('wss://booth.local:8443')).toBe('wss://booth.local:8443/ws');
  });
});
