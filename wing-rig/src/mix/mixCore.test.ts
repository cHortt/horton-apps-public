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
  clampMusicianFaderLevelDb,
  validateMusicianMasterPath,
  validateMusicianMasterWrite,
  validateMusicianPath,
  validateMusicianWrite,
} from './sandbox';
import {
  WING_STAGE_COLORS,
  formatMixDb,
  getConnectionDotColor,
  getWingStageColor,
  resolveWingIconKind,
} from './wingColors';
import type { MixIntentContext, MixSourceInfo } from './types';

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
  it('allows valid ch/aux send lvl and on paths for the selected bus (dot and slash notation)', () => {
    expect(validateMusicianPath('ch.1.send.3.lvl', 3).ok).toBe(true);
    expect(validateMusicianPath('ch.40.send.3.on', 3).ok).toBe(true);
    expect(validateMusicianPath('aux.1.send.3.lvl', 3).ok).toBe(true);
    expect(validateMusicianPath('aux.8.send.3.on', 3).ok).toBe(true);

    const slash = validateMusicianPath('ch/11/send/3/lvl', 3);
    expect(slash.ok).toBe(true);
    if (slash.ok) {
      expect(slash.parsed.normalizedPath).toBe('ch.11.send.3.lvl');
    }

    expect(validateMusicianWrite('ch.15.send.3.lvl', 3, 3).ok).toBe(true);
    expect(validateMusicianWrite('aux.2.send.3.on', true, 3).ok).toBe(true);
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
        'ch:15': { sourceId: 'ch:15', kind: 'ch', index: 15, levelDb: -4, on: true },
        'ch:16': { sourceId: 'ch:16', kind: 'ch', index: 16, levelDb: -4, on: true },
        'ch:9': { sourceId: 'ch:9', kind: 'ch', index: 9, levelDb: -6, on: true },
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
