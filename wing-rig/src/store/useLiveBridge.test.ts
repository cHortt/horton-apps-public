import { describe, expect, it } from 'vitest';
import type { LiveConsoleMeters } from '../schema/live';
import {
  applyIncomingMeterFrame,
  buildDefaultBridgeWsUrl,
  formatMeterDb,
  isLocalLanHostname,
  meterDbToPercent,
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

describe('useLiveBridge meter helpers & state updates', () => {
  it('maps dBFS levels smoothly onto 0..100% bar percentages and formats readouts', () => {
    expect(meterDbToPercent(-90)).toBe(0);
    expect(meterDbToPercent(-60)).toBe(0);
    expect(meterDbToPercent(0)).toBe(100);
    expect(meterDbToPercent(3)).toBe(100);
    const mid = meterDbToPercent(-18);
    const hot = meterDbToPercent(-6);
    expect(mid).toBeGreaterThan(45);
    expect(hot).toBeGreaterThan(mid);
    expect(hot).toBeLessThan(100);

    expect(formatMeterDb(-90)).toBe('-∞');
    expect(formatMeterDb(-60)).toBe('-∞');
    expect(formatMeterDb(-18.4)).toBe('-18');
    expect(formatMeterDb(-5.3)).toBe('-5.3');
    expect(formatMeterDb(0)).toBe('0.0');
  });

  it('merges incoming console meter frames by consoleNodeId and strip key without clobbering sibling consoles', () => {
    const stageFrame: LiveConsoleMeters = {
      consoleNodeId: 'stage-wing',
      timestamp: '2026-12-20T00:00:00.000Z',
      windowMs: 250,
      sampleCount: 3,
      readings: [
        {
          kind: 'ch',
          index: 1,
          inputDb: -16,
          preFaderDb: -16,
          postFaderDb: -18,
          peakDb: -18,
          rmsDb: -21,
          signalPresent: true,
          clip: false,
        },
        {
          kind: 'ch',
          index: 11,
          inputDb: -14,
          preFaderDb: -14,
          postFaderDb: -90,
          peakDb: -90,
          rmsDb: -90,
          signalPresent: false,
          clip: false,
        },
      ],
    };

    const fohFrame: LiveConsoleMeters = {
      consoleNodeId: 'foh-wing',
      timestamp: '2026-12-20T00:00:00.100Z',
      windowMs: 250,
      sampleCount: 3,
      readings: [
        {
          kind: 'ch',
          index: 17,
          inputDb: -10,
          preFaderDb: -10,
          postFaderDb: -0.2,
          peakDb: -0.2,
          rmsDb: -4.5,
          signalPresent: true,
          clip: true,
        },
      ],
    };

    const afterStage = applyIncomingMeterFrame({}, [stageFrame]);
    expect(afterStage['stage-wing']?.['ch:1']?.postFaderDb).toBe(-18);
    expect(afterStage['stage-wing']?.['ch:11']?.preFaderDb).toBe(-14);
    expect(afterStage['stage-wing']?.['ch:11']?.signalPresent).toBe(false);

    const afterFoh = applyIncomingMeterFrame(afterStage, [fohFrame]);
    expect(afterFoh['stage-wing']?.['ch:1']?.postFaderDb).toBe(-18);
    expect(afterFoh['foh-wing']?.['ch:17']?.clip).toBe(true);
  });
});
