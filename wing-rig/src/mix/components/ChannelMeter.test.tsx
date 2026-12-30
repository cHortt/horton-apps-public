import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DemoMixEngine } from '../demoEngine';
import { MIX_INFINITY_DB } from '../sandbox';
import type { MixSendState } from '../types';
import {
  ChannelMeter,
  METER_CLIP_THRESHOLD_DB,
  computeChannelMeterState,
  computePostSendDb,
  meterDbToHeightPct,
} from './ChannelMeter';
import { LiveFaderMixer } from './LiveFaderMixer';

function makeSend(overrides?: Partial<MixSendState>): MixSendState {
  return {
    sourceId: 'ch:1',
    kind: 'ch',
    index: 1,
    levelDb: -6,
    on: true,
    pan: 0,
    mode: 'PRE',
    ...overrides,
  };
}

describe('meterDbToHeightPct', () => {
  it('maps <= -60 dBFS, non-finite, and undefined to 0', () => {
    expect(meterDbToHeightPct(undefined)).toBe(0);
    expect(meterDbToHeightPct(Number.NaN)).toBe(0);
    expect(meterDbToHeightPct(-Infinity)).toBe(0);
    expect(meterDbToHeightPct(-90)).toBe(0);
    expect(meterDbToHeightPct(-60)).toBe(0);
  });

  it('maps >= 0 dBFS to 100', () => {
    expect(meterDbToHeightPct(0)).toBe(100);
    expect(meterDbToHeightPct(0.5)).toBe(100);
    expect(meterDbToHeightPct(6)).toBe(100);
  });

  it('uses ((db + 60) / 60) ^ 1.25 * 100 between -60 and 0 dBFS', () => {
    expect(meterDbToHeightPct(-10)).toBeCloseTo(Math.pow(50 / 60, 1.25) * 100, 10);
    expect(meterDbToHeightPct(-20)).toBeCloseTo(Math.pow(40 / 60, 1.25) * 100, 10);
    expect(meterDbToHeightPct(-30)).toBeCloseTo(Math.pow(30 / 60, 1.25) * 100, 10);
    expect(meterDbToHeightPct(-1.5)).toBeCloseTo(Math.pow(58.5 / 60, 1.25) * 100, 10);
  });
});

describe('computePostSendDb & computeChannelMeterState', () => {
  it('computes TAP (PRE) post-send as preFaderDb + send.levelDb', () => {
    expect(
      computePostSendDb({
        preFaderDb: -10,
        postFaderDb: -25, // ignored for TAP
        send: makeSend({ mode: 'PRE', levelDb: -12, on: true }),
      }),
    ).toBe(-22);

    expect(
      computePostSendDb({
        preFaderDb: -20,
        postFaderDb: undefined, // TAP works with older bridges lacking postFaderDb
        send: makeSend({ mode: 'PRE', levelDb: 2, on: true }),
      }),
    ).toBe(-18);
  });

  it('computes POST post-send as postFaderDb + send.levelDb', () => {
    expect(
      computePostSendDb({
        preFaderDb: -10,
        postFaderDb: -16,
        send: makeSend({ mode: 'POST', levelDb: -6, on: true }),
      }),
    ).toBe(-22);

    expect(
      computePostSendDb({
        preFaderDb: -20,
        postFaderDb: -14,
        send: makeSend({ mode: 'POST', levelDb: 2, on: true }),
      }),
    ).toBe(-12);
  });

  it('falls back to pre-fader only (silent post) for POST sends when postFaderDb is absent', () => {
    const state = computeChannelMeterState({
      preFaderDb: -10,
      postFaderDb: undefined,
      send: makeSend({ mode: 'POST', levelDb: 0, on: true }),
    });
    expect(state.preDb).toBe(-10);
    expect(state.prePct).toBeGreaterThan(70);
    expect(state.postSendDb).toBe(-Infinity);
    expect(state.postPct).toBe(0);
    expect(state.showBoostNotch).toBe(false);
    expect(state.clip).toBe(false);
  });

  it('returns silent post when channel is muted post-fader (-90 dB) on a POST send', () => {
    const state = computeChannelMeterState({
      preFaderDb: -8,
      postFaderDb: -90,
      send: makeSend({ mode: 'POST', levelDb: 2, on: true }),
    });
    expect(state.prePct).toBeGreaterThan(80);
    expect(state.postSendDb).toBe(-Infinity);
    expect(state.postPct).toBe(0);
    expect(state.showBoostNotch).toBe(false);
  });

  it('returns silent post when send is OFF, <= -90 dB, or input has no signal', () => {
    expect(
      computePostSendDb({
        preFaderDb: -12,
        postFaderDb: -12,
        send: makeSend({ on: false, levelDb: -6 }),
      }),
    ).toBe(-Infinity);

    expect(
      computePostSendDb({
        preFaderDb: -12,
        postFaderDb: -12,
        send: makeSend({ on: true, levelDb: -90 }),
      }),
    ).toBe(-Infinity);

    expect(
      computePostSendDb({
        preFaderDb: -12,
        postFaderDb: -12,
        send: makeSend({ on: true, levelDb: MIX_INFINITY_DB }),
      }),
    ).toBe(-Infinity);

    expect(
      computePostSendDb({
        preFaderDb: -90,
        postFaderDb: -90,
        send: makeSend({ on: true, levelDb: 3 }),
      }),
    ).toBe(-Infinity);
  });

  it('triggers clip light at >= -0.5 dBFS on either pre-fader or post-send', () => {
    // Just below threshold on both
    const safe = computeChannelMeterState({
      preFaderDb: METER_CLIP_THRESHOLD_DB - 0.1,
      send: makeSend({ mode: 'PRE', levelDb: 0, on: true }),
    });
    expect(safe.clip).toBe(false);

    // Exact threshold on pre-fader
    const preEdge = computeChannelMeterState({
      preFaderDb: METER_CLIP_THRESHOLD_DB,
      send: makeSend({ mode: 'PRE', levelDb: -18, on: true }),
    });
    expect(preEdge.preClip).toBe(true);
    expect(preEdge.postClip).toBe(false);
    expect(preEdge.clip).toBe(true);

    // Exact threshold on post-send (boosted into clip)
    const postEdge = computeChannelMeterState({
      preFaderDb: -2.5,
      send: makeSend({ mode: 'PRE', levelDb: 2.0, on: true }),
    });
    expect(postEdge.preClip).toBe(false);
    expect(postEdge.postClip).toBe(true);
    expect(postEdge.clip).toBe(true);

    // Input clips even when send is OFF
    const preClipOff = computeChannelMeterState({
      preFaderDb: 0,
      send: makeSend({ mode: 'PRE', levelDb: -6, on: false }),
    });
    expect(preClipOff.preClip).toBe(true);
    expect(preClipOff.postClip).toBe(false);
    expect(preClipOff.clip).toBe(true);
  });

  it('shows boost notch strictly when postPct > prePct', () => {
    // Cut: no boost notch
    const cut = computeChannelMeterState({
      preFaderDb: -10,
      send: makeSend({ mode: 'PRE', levelDb: -12, on: true }),
    });
    expect(cut.showBoostNotch).toBe(false);

    // Unity (equal): no boost notch
    const unity = computeChannelMeterState({
      preFaderDb: -10,
      send: makeSend({ mode: 'PRE', levelDb: 0, on: true }),
    });
    expect(unity.showBoostNotch).toBe(false);

    // Boost: boost notch shown
    const boost = computeChannelMeterState({
      preFaderDb: -20,
      send: makeSend({ mode: 'PRE', levelDb: 2, on: true }),
    });
    expect(boost.showBoostNotch).toBe(true);
    expect(boost.postPct).toBeGreaterThan(boost.prePct);

    // Both already clamped at 100% (>= 0 dBFS): postPct === prePct === 100 -> no boost notch
    const bothClamped = computeChannelMeterState({
      preFaderDb: 0,
      send: makeSend({ mode: 'PRE', levelDb: 2, on: true }),
    });
    expect(bothClamped.prePct).toBe(100);
    expect(bothClamped.postPct).toBe(100);
    expect(bothClamped.showBoostNotch).toBe(false);
  });

  it('matches all five approved mock cases from issue #37', () => {
    // Lead Vocal: pre -10, send -12 -> post -22 (cut)
    const leadHtml = renderToStaticMarkup(
      <ChannelMeter
        sourceId="ch:19"
        preFaderDb={-10}
        send={makeSend({ sourceId: 'ch:19', index: 19, levelDb: -12, on: true, mode: 'PRE' })}
      />,
    );
    expect(leadHtml).toContain('data-pre="-10"');
    expect(leadHtml).toContain('data-post="-22"');
    expect(leadHtml).not.toContain('mix-channel-meter-clip-on');
    expect(leadHtml).not.toContain('mix-channel-meter-boost-mark');

    // Keys L/R: pre -20, send +2 -> post -18 (boost + dark notch at pre level)
    const keysHtml = renderToStaticMarkup(
      <ChannelMeter
        sourceId="ch:15"
        preFaderDb={-20}
        send={makeSend({ sourceId: 'ch:15', index: 15, levelDb: 2, on: true, mode: 'PRE' })}
      />,
    );
    expect(keysHtml).toContain('data-pre="-20"');
    expect(keysHtml).toContain('data-post="-18"');
    expect(keysHtml).not.toContain('mix-channel-meter-clip-on');
    expect(keysHtml).toContain('mix-channel-meter-boost-mark');
    expect(keysHtml).toContain(`--mix-meter-pre:${meterDbToHeightPct(-20)}%`);

    // Bass: pre -12, send -6 OFF -> pre layer only, no post
    const bassHtml = renderToStaticMarkup(
      <ChannelMeter
        sourceId="ch:9"
        preFaderDb={-12}
        send={makeSend({ sourceId: 'ch:9', index: 9, levelDb: -6, on: false, mode: 'PRE' })}
      />,
    );
    expect(bassHtml).toContain('data-pre="-12"');
    expect(bassHtml).toContain('data-post="off"');
    expect(bassHtml).toContain('data-testid="channel-meter-post-ch:9" class="mix-channel-meter-fill mix-channel-meter-post" style="height:0%"');
    expect(bassHtml).not.toContain('mix-channel-meter-clip-on');
    expect(bassHtml).not.toContain('mix-channel-meter-boost-mark');

    // Acoustic Gtr: pre -1.5, send +2 -> post +0.5 (boost + clip light + notch)
    const acousticHtml = renderToStaticMarkup(
      <ChannelMeter
        sourceId="ch:10"
        preFaderDb={-1.5}
        send={makeSend({ sourceId: 'ch:10', index: 10, levelDb: 2, on: true, mode: 'PRE' })}
      />,
    );
    expect(acousticHtml).toContain('data-pre="-1.5"');
    expect(acousticHtml).toContain('data-post="0.5"');
    expect(acousticHtml).toContain('mix-channel-meter-clip-on');
    expect(acousticHtml).toContain('mix-channel-meter-boost-mark');

    // Kick: pre 0, send -18 -> post -18 (input clips: clip light, no boost notch)
    const kickHtml = renderToStaticMarkup(
      <ChannelMeter
        sourceId="ch:1"
        preFaderDb={0}
        send={makeSend({ sourceId: 'ch:1', index: 1, levelDb: -18, on: true, mode: 'PRE' })}
      />,
    );
    expect(kickHtml).toContain('data-pre="0"');
    expect(kickHtml).toContain('data-post="-18"');
    expect(kickHtml).toContain('mix-channel-meter-clip-on');
    expect(kickHtml).not.toContain('mix-channel-meter-boost-mark');
  });
});

describe('LiveFaderMixer overlay meters integration', () => {
  it('moves the post-send overlay as faders move in demo mode (including POST channels) and leaves Master unchanged', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[0]; // Worship Leader (Bus 1)
    const snap = engine.getBusSnapshot(bus.busIndex);

    // ch:15 is PRE (TAP), ch:8 (Drum Room) is POST in demo data
    expect(snap.sends['ch:15'].mode).toBe('PRE');
    expect(snap.sends['ch:8'].mode).toBe('POST');

    const meters = { 'ch:15': -18, 'ch:8': -16 };
    const snapLow = {
      ...snap,
      sends: {
        ...snap.sends,
        'ch:15': { ...snap.sends['ch:15'], levelDb: -10, on: true },
        'ch:8': { ...snap.sends['ch:8'], levelDb: -12, on: true },
      },
    };
    const snapHigh = {
      ...snap,
      sends: {
        ...snap.sends,
        'ch:15': { ...snap.sends['ch:15'], levelDb: 2, on: true },
        'ch:8': { ...snap.sends['ch:8'], levelDb: 2, on: true },
      },
    };

    const lowHtml = renderToStaticMarkup(
      <LiveFaderMixer
        bus={bus}
        sources={engine.catalog.sources}
        snapshot={snapLow}
        metersBySourceId={meters}
        connectionStatus="demo"
        effectiveMeSourceIds={['ch:19']}
        hideUnusedChannels
        onReturnToChat={() => {}}
        onDragFader={() => {}}
        onCommitFader={async () => {}}
        onToggleSendOn={async () => {}}
        onDragMaster={() => {}}
        onCommitMaster={async () => {}}
      />,
    );

    const highHtml = renderToStaticMarkup(
      <LiveFaderMixer
        bus={bus}
        sources={engine.catalog.sources}
        snapshot={snapHigh}
        metersBySourceId={meters}
        connectionStatus="demo"
        effectiveMeSourceIds={['ch:19']}
        hideUnusedChannels
        onReturnToChat={() => {}}
        onDragFader={() => {}}
        onCommitFader={async () => {}}
        onToggleSendOn={async () => {}}
        onDragMaster={() => {}}
        onCommitMaster={async () => {}}
      />,
    );

    // Demo mode: both TAP (ch:15) and POST (ch:8) show post-send moving with fader
    expect(lowHtml).toContain('data-testid="channel-meter-ch:15" data-pre="-18" data-post="-28"');
    expect(lowHtml).toContain('data-testid="channel-meter-ch:8" data-pre="-16" data-post="-28"');
    expect(lowHtml).not.toContain('data-testid="channel-meter-boost-ch:15"');
    expect(lowHtml).not.toContain('data-testid="channel-meter-boost-ch:8"');

    expect(highHtml).toContain('data-testid="channel-meter-ch:15" data-pre="-18" data-post="-16"');
    expect(highHtml).toContain('data-testid="channel-meter-ch:8" data-pre="-16" data-post="-14"');
    expect(highHtml).toContain('data-testid="channel-meter-boost-ch:15"');
    expect(highHtml).toContain('data-testid="channel-meter-boost-ch:8"');

    // Master strip remains unchanged (no channel overlay meter inside master strip)
    const masterSection = highHtml.slice(highHtml.indexOf('data-testid="master-fader-strip"'));
    expect(masterSection).not.toContain('mix-channel-meter');
  });

  it('falls back to pre-fader only for POST channels in live mode when older bridge omits postFaderDb', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[0];
    const snap = engine.getBusSnapshot(bus.busIndex);

    const liveOlderBridgeHtml = renderToStaticMarkup(
      <LiveFaderMixer
        bus={bus}
        sources={engine.catalog.sources}
        snapshot={{
          ...snap,
          sends: {
            ...snap.sends,
            'ch:15': { ...snap.sends['ch:15'], mode: 'PRE', levelDb: -6, on: true },
            'ch:8': { ...snap.sends['ch:8'], mode: 'POST', levelDb: 0, on: true },
          },
        }}
        metersBySourceId={{ 'ch:15': -18, 'ch:8': -12 }}
        postFaderMetersBySourceId={{}}
        connectionStatus="connected"
        effectiveMeSourceIds={['ch:19']}
        hideUnusedChannels
        onReturnToChat={() => {}}
        onDragFader={() => {}}
        onCommitFader={async () => {}}
        onToggleSendOn={async () => {}}
        onDragMaster={() => {}}
        onCommitMaster={async () => {}}
      />,
    );

    // TAP still computes pre + send
    expect(liveOlderBridgeHtml).toContain(
      'data-testid="channel-meter-ch:15" data-pre="-18" data-post="-24"',
    );
    // POST falls back to pre-fader only (post="off") rather than pretending pre + send
    expect(liveOlderBridgeHtml).toContain(
      'data-testid="channel-meter-ch:8" data-pre="-12" data-post="off"',
    );
  });
});
