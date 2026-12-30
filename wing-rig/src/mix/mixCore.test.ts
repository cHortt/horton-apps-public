import { describe, expect, it } from 'vitest';
import {
  DEMO_BUSES,
  createDemoBusSnapshot,
  createDemoCatalog,
  createDemoSources,
  inferMeSourceIds,
  sampleDemoMeters,
} from './demoData';
import {
  CompositeMixIntentResolver,
  LocalLlmResolver,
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
  validateMusicianMasterPath,
  validateMusicianMasterWrite,
  validateMusicianPath,
  validateMusicianWrite,
} from './sandbox';
import {
  GROUP_COLOR_SWATCH_INDICES,
  STORAGE_KEY_MIX_GROUPS,
  applyMagneticPanDetent,
  computeGroupDeltaTargets,
  computeGroupMetrics,
  deleteCustomGroupForBus,
  formatPanLabel,
  readCustomGroupsByBus,
  upsertCustomGroupForBus,
  writeCustomGroupsByBus,
} from './customGroups';
import {
  WING_STAGE_COLORS,
  formatMixDb,
  getConnectionDotColor,
  getWingStageColor,
  resolveWingIconKind,
} from './wingColors';
import {
  buildMixBridgeWsUrl,
  extractMixMeterStagesFromMessage,
  extractMixMetersFromMessage,
} from './useMixSession';
import type { BridgeServerMessage } from '../schema/live';
import type { MixIntentContext, MixSendState, MixSourceInfo } from './types';

function makeContext(overrides?: Partial<MixIntentContext>): MixIntentContext {
  const sources = overrides?.sources ?? createDemoSources();
  const snap = createDemoBusSnapshot(3, sources, DEMO_BUSES);
  return {
    busIndex: 3,
    busName: 'Keys',
    sources,
    sends: snap.sends,
    meSourceIds: ['ch:15'],
    stepSizeDb: 2,
    ...overrides,
  };
}

describe('WING Stage Color & Icon Mapping', () => {
  it('maps all 18 Behringer WING col indices to distinct OLED dark-mode stage colors', () => {
    for (let col = 1; col <= 18; col += 1) {
      const c = getWingStageColor(col);
      expect(c.col).toBe(col);
      expect(c.hex).toMatch(/^#[0-9a-f]{6}$/i);
      expect(c.rim).toContain('rgba(');
      expect(c.bgTint).toContain('rgba(');
    }
    expect(Object.keys(WING_STAGE_COLORS)).toHaveLength(18);
    expect(getWingStageColor(undefined).col).toBe(1);
    expect(getWingStageColor(0).col).toBe(18);
    expect(getWingStageColor(20).col).toBe(2);
  });

  it('keeps connection status dot strictly green/amber/red (never a bus color)', () => {
    expect(getConnectionDotColor('connected')).toBe('#22c55e');
    expect(getConnectionDotColor('reconnecting')).toBe('#f59e0b');
    expect(getConnectionDotColor('demo')).toBe('#f59e0b');
    expect(getConnectionDotColor('offline')).toBe('#ef4444');
  });

  it('resolves WING icon numbers and label fallbacks cleanly', () => {
    expect(resolveWingIconKind(401, 'Keys')).toBe('keys');
    expect(resolveWingIconKind(210, 'Drums')).toBe('drums');
    expect(resolveWingIconKind(300, 'Bass')).toBe('bass');
    expect(resolveWingIconKind(114, 'Lead Vocal')).toBe('mic');
    expect(resolveWingIconKind(0, 'Click')).toBe('click');
    expect(resolveWingIconKind(0, 'Spare IEM 1')).toBe('headphones');
    expect(formatMixDb(-144)).toBe('-∞');
    expect(formatMixDb(0)).toBe('0.0 dB');
    expect(formatMixDb(2.5)).toBe('+2.5 dB');
  });
});

describe('Hard Per-Bus Sandbox Validator', () => {
  it('allows valid ch/aux send lvl, on, pan, and mode paths for the selected bus (dot and slash notation)', () => {
    expect(validateMusicianPath('ch.1.send.3.lvl', 3).ok).toBe(true);
    expect(validateMusicianPath('ch.40.send.3.on', 3).ok).toBe(true);
    expect(validateMusicianPath('ch.11.send.3.pan', 3).ok).toBe(true);
    expect(validateMusicianPath('ch.11.send.3.mode', 3).ok).toBe(true);
    expect(validateMusicianPath('aux.1.send.3.lvl', 3).ok).toBe(true);
    expect(validateMusicianPath('aux.8.send.3.on', 3).ok).toBe(true);
    expect(validateMusicianPath('aux.4.send.3.pan', 3).ok).toBe(true);
    expect(validateMusicianPath('aux.4.send.3.mode', 3).ok).toBe(true);

    expect(buildMusicianSendPath('ch', 11, 3, 'pan')).toBe('ch.11.send.3.pan');
    expect(buildMusicianSendPath('aux', 4, 3, 'mode')).toBe('aux.4.send.3.mode');

    const slash = validateMusicianPath('ch/11/send/3/lvl', 3);
    expect(slash.ok).toBe(true);
    if (slash.ok) {
      expect(slash.parsed.normalizedPath).toBe('ch.11.send.3.lvl');
    }
    const slashPan = validateMusicianPath('/ch/11/send/3/pan', 3);
    expect(slashPan.ok).toBe(true);
    if (slashPan.ok) {
      expect(slashPan.parsed.normalizedPath).toBe('ch.11.send.3.pan');
    }

    expect(validateMusicianWrite('ch.15.send.3.lvl', 3, 3).ok).toBe(true);
    expect(validateMusicianWrite('aux.2.send.3.on', true, 3).ok).toBe(true);
    expect(validateMusicianWrite('ch.11.send.3.pan', -100, 3).ok).toBe(true);
    expect(validateMusicianWrite('ch.11.send.3.pan', 0, 3).ok).toBe(true);
    expect(validateMusicianWrite('aux.2.send.3.pan', 100, 3).ok).toBe(true);
    expect(validateMusicianWrite('ch.11.send.3.mode', 'PRE', 3).ok).toBe(true);
    expect(validateMusicianWrite('aux.2.send.3.mode', 'POST', 3).ok).toBe(true);
  });

  it('rejects out-of-range pan, invalid mode, cross-bus pan/mode, and FOH pan/mode writes', () => {
    // Pan bounds: -100..100 finite numbers only
    for (const badPan of [-101, 101, -150, 250, Number.NaN, Number.POSITIVE_INFINITY, '0', true, null]) {
      const res = validateMusicianWrite('ch.11.send.3.pan', badPan, 3);
      expect(res.ok, `Expected pan=${String(badPan)} to be rejected`).toBe(false);
      if (!res.ok) expect(res.code).toBe('INVALID_VALUE');
    }

    // Mode enum: strictly 'PRE' | 'POST'
    for (const badMode of ['TAP', 'pre', 'post', 'GRP', '', 0, true, null]) {
      const res = validateMusicianWrite('ch.11.send.3.mode', badMode, 3);
      expect(res.ok, `Expected mode=${String(badMode)} to be rejected`).toBe(false);
      if (!res.ok) expect(res.code).toBe('INVALID_VALUE');
    }

    // Cross-bus pan & mode rejected
    const crossPan = validateMusicianWrite('ch.11.send.4.pan', -35, 3);
    expect(crossPan.ok).toBe(false);
    if (!crossPan.ok) expect(crossPan.code).toBe('CROSS_BUS_FORBIDDEN');

    const crossMode = validateMusicianWrite('aux.1.send.2.mode', 'POST', 3);
    expect(crossMode.ok).toBe(false);
    if (!crossMode.ok) expect(crossMode.code).toBe('CROSS_BUS_FORBIDDEN');

    // FOH console rejected for pan & mode even on valid bus path
    const fohPan = validateMusicianWrite('ch.11.send.3.pan', 25, 3, {
      consoleRole: 'foh',
      consoleNodeId: 'foh-wing',
    });
    expect(fohPan.ok).toBe(false);
    if (!fohPan.ok) expect(fohPan.code).toBe('CONSOLE_FORBIDDEN');

    const fohMode = validateMusicianWrite('ch.11.send.3.mode', 'PRE', 3, {
      consoleRole: 'foh',
      consoleNodeId: 'foh-wing',
    });
    expect(fohMode.ok).toBe(false);
    if (!fohMode.ok) expect(fohMode.code).toBe('CONSOLE_FORBIDDEN');

    // Other send properties (pon, plink) remain strictly forbidden
    expect(validateMusicianPath('ch.11.send.3.pon', 3).ok).toBe(false);
    expect(validateMusicianPath('ch.11.send.3.plink', 3).ok).toBe(false);
    expect(clampMusicianPan(-140)).toBe(-100);
    expect(clampMusicianPan(140)).toBe(100);
    expect(clampMusicianPan(Number.NaN)).toBe(0);
  });

  it('rejects other buses, FOH console, routing, preamps, EQ, channel faders, and out-of-range paths', () => {
    const forbidden = [
      'ch.1.send.4.lvl', // cross-bus
      'aux.1.send.1.on', // cross-bus
      'ch.1.fdr', // channel fader
      'ch.1.mute', // channel mute
      'ch.1.eq.on', // EQ
      'ch.1.dyn.on', // dynamics
      'ch.1.gate.on', // gate
      'io.in.A.1.g', // preamp gain
      'io.in.A.1.vph', // +48V phantom
      'io.out.LCL.1.grp', // output routing
      'main.1.fdr', // FOH main
      'main.1.mute',
      'mtx.1.fdr', // matrix
      'dca.1.fdr', // DCA
      'mgrp.1.mute', // mute group
      'bus.3.fdr', // bus master fader
      '$syscfg.tcplock', // system config
      'ch.41.send.3.lvl', // out-of-range ch
      'aux.9.send.3.lvl', // out-of-range aux
      'ch.1.send.17.lvl', // out-of-range bus
      'ch.1/send.3.lvl', // mixed separators
    ];

    for (const p of forbidden) {
      expect(validateMusicianPath(p, 3).ok, `Expected ${p} to be rejected`).toBe(false);
    }

    // FOH console rejected even with valid send path
    const fohRes = validateMusicianWrite('ch.1.send.3.lvl', -4, 3, {
      consoleRole: 'foh',
      consoleNodeId: 'foh-wing',
    });
    expect(fohRes.ok).toBe(false);
    if (!fohRes.ok) expect(fohRes.code).toBe('CONSOLE_FORBIDDEN');

    // Ear-safety +3 dB ceiling enforced for regular musician writes, bypassed only for restore
    expect(validateMusicianWrite('ch.1.send.3.lvl', 3.5, 3).ok).toBe(false);
    expect(
      validateMusicianWrite('ch.1.send.3.lvl', 6, 3, { allowRestoreCeiling: true }).ok,
    ).toBe(true);

    // Value type checks
    expect(validateMusicianWrite('ch.1.send.3.lvl', true, 3).ok).toBe(false);
    expect(validateMusicianWrite('ch.1.send.3.on', -4, 3).ok).toBe(false);
  });

  it('allows only bus.<selectedBus>.fdr for manual master control with ear-safety ceiling and rejects all other paths', () => {
    expect(buildMusicianMasterPath(3)).toBe('bus.3.fdr');
    expect(validateMusicianMasterPath('bus.3.fdr', 3).ok).toBe(true);
    const slash = validateMusicianMasterPath('/bus/3/fdr', 3);
    expect(slash.ok).toBe(true);
    if (slash.ok) {
      expect(slash.parsed.normalizedPath).toBe('bus.3.fdr');
    }

    // Valid values: -90..+3 dB and -∞ (-144)
    expect(validateMusicianMasterWrite('bus.3.fdr', 0, 3).ok).toBe(true);
    expect(validateMusicianMasterWrite('bus.3.fdr', MIX_EAR_SAFETY_MAX_DB, 3).ok).toBe(true);
    expect(validateMusicianMasterWrite('bus.3.fdr', MIX_MIN_LEVEL_DB, 3).ok).toBe(true);
    expect(validateMusicianMasterWrite('bus.3.fdr', MIX_INFINITY_DB, 3).ok).toBe(true);

    // Clamping helper matches +3 dB ceiling and -90 dB / -∞ floor
    expect(clampMusicianFaderLevelDb(8)).toBe(MIX_EAR_SAFETY_MAX_DB);
    expect(clampMusicianFaderLevelDb(-90)).toBe(MIX_INFINITY_DB);
    expect(clampMusicianFaderLevelDb(-120)).toBe(MIX_INFINITY_DB);
    expect(clampMusicianFaderLevelDb(-4.26)).toBe(-4.3);

    // Reject values above +3 dB ceiling or invalid range/types
    expect(validateMusicianMasterWrite('bus.3.fdr', 3.5, 3).ok).toBe(false);
    expect(validateMusicianMasterWrite('bus.3.fdr', 10, 3).ok).toBe(false);
    expect(validateMusicianMasterWrite('bus.3.fdr', -100, 3).ok).toBe(false);
    expect(validateMusicianMasterWrite('bus.3.fdr', true, 3).ok).toBe(false);

    // Reject cross-bus master, bus mute, mains, matrices, DCAs, channel faders, and sends
    const crossBus = validateMusicianMasterPath('bus.4.fdr', 3);
    expect(crossBus.ok).toBe(false);
    if (!crossBus.ok) expect(crossBus.code).toBe('CROSS_BUS_FORBIDDEN');

    const forbidden = [
      'bus.1.fdr',
      'bus.17.fdr',
      'bus.3.mute',
      'main.1.fdr',
      'mtx.1.fdr',
      'dca.1.fdr',
      'ch.1.fdr',
      'ch.1.send.3.lvl',
      'bus.3/fdr',
      '$syscfg.tcplock',
    ];
    for (const p of forbidden) {
      expect(validateMusicianMasterPath(p, 3).ok, `Expected ${p} to be rejected`).toBe(false);
    }

    // FOH console rejected even on bus.3.fdr
    const fohMaster = validateMusicianMasterWrite('bus.3.fdr', -2, 3, {
      consoleRole: 'foh',
      consoleNodeId: 'foh-wing',
    });
    expect(fohMaster.ok).toBe(false);
    if (!fohMaster.ok) expect(fohMaster.code).toBe('CONSOLE_FORBIDDEN');

    // Sends sandbox continues to reject bus master so chat/Quick Actions cannot touch master
    expect(validateMusicianPath('bus.3.fdr', 3).ok).toBe(false);
  });
});

describe('Pan Magnetic Center Detent & Custom Groups (WING-Q MCA) Math', () => {
  it('snaps stereo pan magnetically to 0 (C) within ±5 and formats L/C/R labels cleanly', () => {
    for (const v of [-5, -3, -1, 0, 1, 3, 5]) {
      expect(applyMagneticPanDetent(v)).toBe(0);
    }
    expect(applyMagneticPanDetent(-6)).toBe(-6);
    expect(applyMagneticPanDetent(6)).toBe(6);
    expect(applyMagneticPanDetent(-35)).toBe(-35);
    expect(applyMagneticPanDetent(42)).toBe(42);
    expect(applyMagneticPanDetent(-150)).toBe(-100);
    expect(applyMagneticPanDetent(150)).toBe(100);

    expect(formatPanLabel(0)).toBe('C');
    expect(formatPanLabel(-35)).toBe('L35');
    expect(formatPanLabel(35)).toBe('R35');
    expect(formatPanLabel(-100)).toBe('L100');
    expect(formatPanLabel(100)).toBe('R100');
    expect(GROUP_COLOR_SWATCH_INDICES).toHaveLength(12);
  });

  it('computes custom group average cap, min–max range, and delta drag respecting +3 dB ear-safety ceiling', () => {
    const sends: Record<string, MixSendState> = {
      'ch:1': { sourceId: 'ch:1', kind: 'ch', index: 1, levelDb: -11.0, on: true, pan: 0, mode: 'PRE' },
      'ch:2': { sourceId: 'ch:2', kind: 'ch', index: 2, levelDb: -7.0, on: true, pan: 0, mode: 'PRE' },
      'ch:3': { sourceId: 'ch:3', kind: 'ch', index: 3, levelDb: -4.0, on: false, pan: -30, mode: 'PRE' },
      'ch:4': { sourceId: 'ch:4', kind: 'ch', index: 4, levelDb: 0.0, on: true, pan: 20, mode: 'POST' },
    };

    const metrics = computeGroupMetrics(['ch:1', 'ch:2', 'ch:3', 'ch:4'], sends);
    expect(metrics.memberCount).toBe(4);
    expect(metrics.minDb).toBe(-11.0);
    expect(metrics.maxDb).toBe(0.0);
    expect(metrics.avgDb).toBe(-5.5);
    expect(metrics.anyOn).toBe(true);
    expect(metrics.allOn).toBe(false);

    // Shifting all members by +5 dB shifts lower channels by +5 dB and clamps the 0 dB channel at +3 dB
    const startLevels = { 'ch:1': -11.0, 'ch:2': -7.0, 'ch:3': -4.0, 'ch:4': 0.0 };
    const upTargets = computeGroupDeltaTargets(['ch:1', 'ch:2', 'ch:3', 'ch:4'], startLevels, 5);
    expect(upTargets.map((t) => [t.sourceId, t.levelDb])).toEqual([
      ['ch:1', -6.0],
      ['ch:2', -2.0],
      ['ch:3', 1.0],
      ['ch:4', MIX_EAR_SAFETY_MAX_DB],
    ]);

    // Shifting down below -90 dB clamps to -∞ (-144)
    const downTargets = computeGroupDeltaTargets(['ch:1', 'ch:4'], { 'ch:1': -85, 'ch:4': -10 }, -10);
    expect(downTargets.map((t) => [t.sourceId, t.levelDb])).toEqual([
      ['ch:1', MIX_INFINITY_DB],
      ['ch:4', -20],
    ]);
  });

  it('persists custom groups per bus in localStorage under wing-rig: prefix and supports create/edit/delete', () => {
    expect(STORAGE_KEY_MIX_GROUPS.startsWith('wing-rig:')).toBe(true);
    const store = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    });

    try {
      // Defaults to 0 groups
      expect(readCustomGroupsByBus()).toEqual({});

      // Create on Bus 3 and Bus 5 independently
      let map = upsertCustomGroupForBus({}, 3, {
        id: 'grp-drums',
        name: 'Drums',
        col: 9,
        sourceIds: ['ch:1', 'ch:2', 'ch:3', 'ch:6'],
      });
      map = upsertCustomGroupForBus(map, 5, {
        id: 'grp-vox',
        name: 'Vocals',
        col: 11,
        sourceIds: ['ch:19', 'ch:20'],
      });
      writeCustomGroupsByBus(map);

      const loaded = readCustomGroupsByBus();
      expect(loaded[3]).toHaveLength(1);
      expect(loaded[3][0].name).toBe('Drums');
      expect(loaded[5]).toHaveLength(1);
      expect(loaded[5][0].name).toBe('Vocals');
      expect(loaded[1]).toBeUndefined();

      // Edit existing group on Bus 3
      map = upsertCustomGroupForBus(loaded, 3, {
        id: 'grp-drums',
        name: 'Full Kit',
        col: 8,
        sourceIds: ['ch:1', 'ch:2'],
      });
      writeCustomGroupsByBus(map);
      expect(readCustomGroupsByBus()[3][0]).toMatchObject({
        id: 'grp-drums',
        name: 'Full Kit',
        col: 8,
        sourceIds: ['ch:1', 'ch:2'],
      });

      // Delete group on Bus 3 leaves Bus 5 intact
      map = deleteCustomGroupForBus(readCustomGroupsByBus(), 3, 'grp-drums');
      writeCustomGroupsByBus(map);
      const afterDelete = readCustomGroupsByBus();
      expect(afterDelete[3]).toBeUndefined();
      expect(afterDelete[5]).toHaveLength(1);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: prevStorage,
      });
    }
  });
});

describe('LocalRuleResolver & CompositeMixIntentResolver', () => {
  const resolver = new LocalRuleResolver();

  it('resolves aliases and step sizes (±1 dB a touch/a little, ±2 dB more/less, ±4 dB a lot)', async () => {
    const ctx = makeContext();
    ctx.sends['ch:15'].levelDb = -4;
    ctx.sends['ch:9'].levelDb = -6;
    ctx.sends['ch:27'].levelDb = -6;

    // ±1 dB ("a little" / "a touch")
    const r1 = await resolver.resolve('a little more piano', ctx);
    expect(r1.status).toBe('resolved');
    if (r1.status === 'resolved') {
      expect(r1.actions[0]).toMatchObject({ type: 'set_send', sourceId: 'ch:15', levelDb: -3 });
    }

    // ±2 dB ("less")
    const r2 = await resolver.resolve('less bass', ctx);
    expect(r2.status).toBe('resolved');
    if (r2.status === 'resolved') {
      expect(r2.actions[0]).toMatchObject({ type: 'set_send', sourceId: 'ch:9', levelDb: -8 });
    }

    // ±4 dB ("a lot")
    const r3 = await resolver.resolve('a lot more click', ctx);
    expect(r3.status).toBe('resolved');
    if (r3.status === 'resolved') {
      expect(r3.actions[0]).toMatchObject({ type: 'set_send', sourceId: 'ch:27', levelDb: -2 });
    }
  });

  it('adjusts stereo pairs together without triggering ambiguity', async () => {
    const stereoSources: MixSourceInfo[] = [
      { id: 'ch:15', kind: 'ch', index: 15, name: 'Piano L', col: 12, icon: 401, stereoPairId: 'ch:16', isUnused: false },
      { id: 'ch:16', kind: 'ch', index: 16, name: 'Piano R', col: 12, icon: 401, stereoPairId: 'ch:15', isUnused: false },
      { id: 'ch:9', kind: 'ch', index: 9, name: 'Bass', col: 14, icon: 300, isUnused: false },
    ];
    const ctx = makeContext({
      sources: stereoSources,
      sends: {
        'ch:15': { sourceId: 'ch:15', kind: 'ch', index: 15, levelDb: -4, on: true, pan: -100, mode: 'PRE' },
        'ch:16': { sourceId: 'ch:16', kind: 'ch', index: 16, levelDb: -4, on: true, pan: 100, mode: 'PRE' },
        'ch:9': { sourceId: 'ch:9', kind: 'ch', index: 9, levelDb: -6, on: true, pan: 0, mode: 'PRE' },
      },
    });

    const res = await resolver.resolve('more piano', ctx);
    expect(res.status).toBe('resolved');
    if (res.status === 'resolved') {
      expect(res.actions).toHaveLength(2);
      expect(res.actions).toEqual([
        expect.objectContaining({ sourceId: 'ch:15', levelDb: -2 }),
        expect.objectContaining({ sourceId: 'ch:16', levelDb: -2 }),
      ]);
    }
  });

  it('enforces hard ±6 dB per-request cap and +3 dB ear-safety ceiling', async () => {
    const ctx = makeContext();
    ctx.sends['ch:9'].levelDb = -10;
    ctx.sends['ch:15'].levelDb = 1;

    const bigBoost = await resolver.resolve('boost bass by +12 dB', ctx);
    expect(bigBoost.status).toBe('resolved');
    if (bigBoost.status === 'resolved') {
      expect(bigBoost.actions[0]).toMatchObject({ sourceId: 'ch:9', levelDb: -4 }); // -10 + 6
      expect(bigBoost.notes?.some((n) => n.includes('±6 dB'))).toBe(true);
    }

    const ceilingHit = await resolver.resolve('a lot more piano', ctx);
    expect(ceilingHit.status).toBe('resolved');
    if (ceilingHit.status === 'resolved') {
      expect(ceilingHit.actions[0]).toMatchObject({
        sourceId: 'ch:15',
        levelDb: MIX_EAR_SAFETY_MAX_DB,
      });
      expect(ceilingHit.notes?.some((n) => n.includes('+3 dB'))).toBe(true);
    }
  });

  it('handles mute/unmute, ambiguity prompts, undo, and reset', async () => {
    const ctx = makeContext();

    const mute = await resolver.resolve('mute click', ctx);
    expect(mute.status).toBe('resolved');
    if (mute.status === 'resolved') {
      expect(mute.actions[0]).toMatchObject({ sourceId: 'ch:27', on: false });
    }

    const unmute = await resolver.resolve('unmute click', ctx);
    expect(unmute.status).toBe('resolved');
    if (unmute.status === 'resolved') {
      expect(unmute.actions[0]).toMatchObject({ sourceId: 'ch:27', on: true });
    }

    const ambig = await resolver.resolve('more guitar', ctx);
    expect(ambig.status).toBe('ambiguous');
    if (ambig.status === 'ambiguous') {
      expect(ambig.prompt.toLowerCase()).toContain('guitar');
      expect(ambig.options.some((o) => o.label.includes('Acoustic'))).toBe(true);
      expect(ambig.options.some((o) => o.label.includes('Electric'))).toBe(true);
      expect(ambig.options.some((o) => o.label === 'All' || o.label === 'Both')).toBe(true);
    }

    const undo = await resolver.resolve('undo that', ctx);
    expect(undo.status).toBe('resolved');
    if (undo.status === 'resolved') {
      expect(undo.actions).toEqual([{ type: 'undo' }]);
    }

    const reset = await resolver.resolve('reset my mix', ctx);
    expect(reset.status).toBe('resolved');
    if (reset.status === 'resolved') {
      expect(reset.actions).toEqual([{ type: 'reset_session' }]);
    }
  });

  it('falls back through LocalLlmResolver slot to SimulatedWebhookResolver for unstructured requests', async () => {
    const composite = new CompositeMixIntentResolver([
      new LocalRuleResolver(),
      new LocalLlmResolver(),
      new SimulatedWebhookResolver(),
    ]);
    const ctx = makeContext();
    const res = await composite.resolve('it sounds muddy in my ears', ctx);
    expect(res.status).toBe('resolved');
    if (res.status === 'resolved') {
      expect(res.resolver).toBe('simulated-webhook');
      expect(res.simulated).toBe(true);
      expect(res.actions.length).toBeGreaterThan(0);
    }
  });
});

describe('Demo Data Shape (16 buses, 48 sources, generic labels)', () => {
  it('ships 16 buses and 40 channels + 8 auxes including unused/unlabeled strips', () => {
    const catalog = createDemoCatalog();
    expect(catalog.buses).toHaveLength(16);
    expect(catalog.buses.map((b) => b.busIndex)).toEqual(
      Array.from({ length: 16 }, (_, i) => i + 1),
    );
    expect(catalog.sources).toHaveLength(48);
    expect(catalog.sources.filter((s) => s.kind === 'ch')).toHaveLength(40);
    expect(catalog.sources.filter((s) => s.kind === 'aux')).toHaveLength(8);
    expect(catalog.sources.some((s) => s.isUnused)).toBe(true);
    expect(catalog.sources.some((s) => !s.isUnused)).toBe(true);

    // Me channel inference works for core roles
    expect(inferMeSourceIds('Worship Leader', catalog.sources)).toEqual(['ch:19']);
    expect(inferMeSourceIds('Keys', catalog.sources)).toEqual(['ch:15']);
    expect(inferMeSourceIds('Bass', catalog.sources)).toEqual(['ch:9']);

    // Demo meters animate active channels and stay silent on unused channels
    const meters = sampleDemoMeters(catalog.sources, 1000);
    expect(meters['ch:1']).toBeGreaterThan(-60);
    expect(meters['ch:40']).toBe(-90);
    expect(createDemoBusSnapshot(1, catalog.sources).sends['ch:40'].levelDb).toBe(MIX_INFINITY_DB);
  });
});

describe('Musician WebSocket Handshake & Legacy Meter Compatibility', () => {
  it('appends client=mix and valid selected bus query params while preserving /ws path', () => {
    expect(buildMixBridgeWsUrl('ws://localhost:8765/ws', 3)).toBe(
      'ws://localhost:8765/ws?client=mix&bus=3',
    );
    expect(buildMixBridgeWsUrl('wss://localhost:8443/ws', 16)).toBe(
      'wss://localhost:8443/ws?client=mix&bus=16',
    );
    // Out-of-range bus omits bus param while preserving client=mix marker
    expect(buildMixBridgeWsUrl('ws://localhost:8765/ws', 0)).toBe(
      'ws://localhost:8765/ws?client=mix',
    );
    expect(buildMixBridgeWsUrl('ws://localhost:8765/ws', 17)).toBe(
      'ws://localhost:8765/ws?client=mix',
    );
  });

  it('extracts ch/aux preFaderDb from trimmed mix_meters and legacy full meters while rejecting FOH', () => {
    const trimmedMsg: BridgeServerMessage = {
      type: 'mix_meters',
      consoleNodeId: 'stage-wing',
      timestamp: '2026-01-01T00:00:00.000Z',
      readings: [
        { kind: 'ch', index: 1, preFaderDb: -18.5 },
        { kind: 'aux', index: 2, preFaderDb: -24.0 },
      ],
    };
    expect(extractMixMetersFromMessage(trimmedMsg)).toEqual({
      'ch:1': -18.5,
      'aux:2': -24.0,
    });

    // Reject FOH even on trimmed mix_meters
    const fohTrimmed: BridgeServerMessage = {
      type: 'mix_meters',
      consoleNodeId: 'foh-wing',
      timestamp: '2026-01-01T00:00:00.000Z',
      readings: [{ kind: 'ch', index: 1, preFaderDb: -6 }],
    };
    expect(extractMixMetersFromMessage(fohTrimmed)).toBeNull();

    // Legacy full meters frame from older bridge with both FOH and monitor consoles
    const legacyFullMsg: BridgeServerMessage = {
      type: 'meters',
      consoles: [
        {
          consoleNodeId: 'foh-wing',
          timestamp: '2026-01-01T00:00:00.000Z',
          windowMs: 250,
          sampleCount: 3,
          readings: [
            {
              kind: 'ch',
              index: 1,
              inputDb: -5,
              preFaderDb: -5,
              postFaderDb: -5,
              peakDb: -5,
              rmsDb: -9,
              signalPresent: true,
              clip: false,
            },
          ],
        },
        {
          consoleNodeId: 'stage-wing',
          timestamp: '2026-01-01T00:00:00.000Z',
          windowMs: 250,
          sampleCount: 3,
          readings: [
            {
              kind: 'ch',
              index: 5,
              inputDb: -12,
              preFaderDb: -14.2,
              postFaderDb: -16,
              peakDb: -16,
              rmsDb: -20,
              signalPresent: true,
              clip: false,
            },
            {
              kind: 'aux',
              index: 1,
              inputDb: -22,
              preFaderDb: -23.5,
              postFaderDb: -25,
              peakDb: -25,
              rmsDb: -30,
              signalPresent: true,
              clip: false,
            },
            {
              kind: 'bus',
              index: 3,
              inputDb: -10,
              preFaderDb: -10,
              postFaderDb: -10,
              peakDb: -10,
              rmsDb: -14,
              signalPresent: true,
              clip: false,
            },
          ],
        },
      ],
    };
    expect(extractMixMetersFromMessage(legacyFullMsg)).toEqual({
      'ch:5': -14.2,
      'aux:1': -23.5,
    });

    // Legacy full meters frame with ONLY FOH must never fall back to FOH
    const legacyFohOnly: BridgeServerMessage = {
      type: 'meters',
      consoles: [legacyFullMsg.consoles[0]],
    };
    expect(extractMixMetersFromMessage(legacyFohOnly)).toBeNull();
    expect(extractMixMeterStagesFromMessage(legacyFohOnly)).toBeNull();

    // New bridge mix_meters carries optional postFaderDb alongside preFaderDb
    const trimmedWithPost: BridgeServerMessage = {
      type: 'mix_meters',
      consoleNodeId: 'stage-wing',
      timestamp: '2026-01-01T00:00:00.000Z',
      readings: [
        { kind: 'ch', index: 1, preFaderDb: -18.5, postFaderDb: -21.2 },
        { kind: 'aux', index: 2, preFaderDb: -24.0, postFaderDb: -90 },
      ],
    };
    expect(extractMixMeterStagesFromMessage(trimmedWithPost)).toEqual({
      preFaderBySourceId: { 'ch:1': -18.5, 'aux:2': -24.0 },
      postFaderBySourceId: { 'ch:1': -21.2, 'aux:2': -90 },
    });
    // Older phone clients calling extractMixMetersFromMessage still work cleanly
    expect(extractMixMetersFromMessage(trimmedWithPost)).toEqual({
      'ch:1': -18.5,
      'aux:2': -24.0,
    });

    // Older bridge mix_meters without postFaderDb leaves postFaderBySourceId empty
    expect(extractMixMeterStagesFromMessage(trimmedMsg)).toEqual({
      preFaderBySourceId: { 'ch:1': -18.5, 'aux:2': -24.0 },
      postFaderBySourceId: {},
    });

    // Legacy full meters also yields postFaderDb for ch/aux (still ignoring bus/main/mtx and FOH)
    expect(extractMixMeterStagesFromMessage(legacyFullMsg)).toEqual({
      preFaderBySourceId: { 'ch:5': -14.2, 'aux:1': -23.5 },
      postFaderBySourceId: { 'ch:5': -16, 'aux:1': -25 },
    });
  });
});

