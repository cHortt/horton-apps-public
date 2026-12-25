import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoMixEngine } from './demoEngine';
import {
  DEFAULT_MIX_PREFERENCES,
  STORAGE_KEY_MIX_PREFS,
  parseMixUrlParams,
  readMixPreferences,
  writeMixPreferences,
} from './preferences';
import { MixApp } from './MixApp';
import { BusDrawer } from './components/BusDrawer';
import { HistoryDrawer } from './components/HistoryDrawer';
import { OptionsModal } from './components/OptionsModal';
import { QuickActionsPopup } from './components/QuickActionsPopup';
import {
  LiveFaderMixer,
  faderPositionToSendDb,
  sendDbToFaderPosition,
} from './components/LiveFaderMixer';

describe('Offline / Demo Mode UI & Interactions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads MixApp in Demo Mode with no bridge, shows Demo Mode banner, and excludes forbidden menu items', () => {
    const html = renderToStaticMarkup(<MixApp />);
    expect(html).toContain('Demo Mode');
    expect(html).toContain('Ask for a mix change...');
    expect(html).toContain('Worship Leader');
    expect(html).toContain('Bus 1');
    // Explicitly excluded items must not appear
    expect(html).not.toContain('Save as My Baseline');
    expect(html).not.toContain('Mute Click');
  });

  it('renders 16-bus drawer, Quick Actions 2x2 pop-up, History drawer, Options modal, and 48-channel Live Fader Mixer', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[2]; // Bus 3 Keys
    const snap = engine.getBusSnapshot(3);

    // 1. BusDrawer lists all 16 buses and excludes forbidden menu items
    const drawerHtml = renderToStaticMarkup(
      <BusDrawer
        open
        buses={engine.catalog.buses}
        activeBusIndex={3}
        connectionStatus="demo"
        onSelectBus={() => {}}
        onOpenOptions={() => {}}
        onClose={() => {}}
      />,
    );
    expect(drawerHtml).toContain('Select Your Mix');
    expect(drawerHtml).toContain('Bus 1');
    expect(drawerHtml).toContain('Bus 16');
    expect(drawerHtml).toContain('Demo Mode');
    expect(drawerHtml).not.toContain('View Current Mix');
    expect(drawerHtml).not.toContain('Save as My Baseline');

    // 2. QuickActionsPopup renders exact 2x2 grid with configured step size
    const qaHtml = renderToStaticMarkup(
      <QuickActionsPopup
        open
        bus={bus}
        stepDb={3}
        busy={false}
        onTrigger={async () => {}}
        onClose={() => {}}
      />,
    );
    expect(qaHtml).toContain('Quick Actions · Bus 3');
    expect(qaHtml).toContain('More Me');
    expect(qaHtml).toContain('+3 dB');
    expect(qaHtml).toContain('More Click');
    expect(qaHtml).toContain('Less Me');
    expect(qaHtml).toContain('-3 dB');
    expect(qaHtml).toContain('Less Click');
    expect(qaHtml).not.toContain('Mute Click');
    expect(qaHtml).not.toContain('Undo');

    // 3. LiveFaderMixer renders all 48 strips when hideUnusedChannels=false, and filters when true
    const fullMixerHtml = renderToStaticMarkup(
      <LiveFaderMixer
        bus={bus}
        sources={engine.catalog.sources}
        snapshot={snap}
        metersBySourceId={{ 'ch:15': -14 }}
        connectionStatus="demo"
        effectiveMeSourceIds={['ch:15']}
        hideUnusedChannels={false}
        onReturnToChat={() => {}}
        onOpenHistory={() => {}}
        onDragFader={() => {}}
        onCommitFader={async () => {}}
        onToggleSendOn={async () => {}}
      />,
    );
    expect(fullMixerHtml).toContain('CH 40');
    expect(fullMixerHtml).toContain('AUX 8');
    expect(fullMixerHtml).toContain('Keys L/R');

    const filteredMixerHtml = renderToStaticMarkup(
      <LiveFaderMixer
        bus={bus}
        sources={engine.catalog.sources}
        snapshot={snap}
        metersBySourceId={{ 'ch:15': -14 }}
        connectionStatus="demo"
        effectiveMeSourceIds={['ch:15']}
        hideUnusedChannels
        onReturnToChat={() => {}}
        onOpenHistory={() => {}}
        onDragFader={() => {}}
        onCommitFader={async () => {}}
        onToggleSendOn={async () => {}}
      />,
    );
    expect(filteredMixerHtml).not.toContain('CH 40');
    expect(filteredMixerHtml).not.toContain('AUX 8');
    expect(filteredMixerHtml).toContain('Keys L/R');

    // 4. OptionsModal renders all 6 required option sections
    const optsHtml = renderToStaticMarkup(
      <OptionsModal
        open
        bus={bus}
        sources={engine.catalog.sources}
        prefs={DEFAULT_MIX_PREFERENCES}
        inferredMeSourceIds={['ch:15']}
        effectiveMeSourceIds={['ch:15']}
        isDemoMode
        connectionStatus="demo"
        latencyMs={null}
        onSetMeMappingOverride={() => {}}
        onSetQuickStepDb={() => {}}
        onSetAutoSendDictation={() => {}}
        onSetHideUnusedChannels={() => {}}
        onSetDemoMode={() => {}}
        onClearChatScreen={() => {}}
        onRefreshLabels={() => {}}
        onReconnect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(optsHtml).toContain('Channel Mapping');
    expect(optsHtml).toContain('Quick-Action Step Size');
    expect(optsHtml).toContain('Auto-send after dictation');
    expect(optsHtml).toContain('Connection &amp; Sync');
    expect(optsHtml).toContain('Demo Mode');
    expect(optsHtml).toContain('Clear Chat Screen');
    expect(optsHtml).toContain('Hide unused/unlabeled channels');
  });

  it('executes Quick Actions, fader drag logging (single start->end entry), History Undo, and Reset to Start of Session in DemoMixEngine', async () => {
    const engine = new DemoMixEngine();
    const startSnap = engine.getBusSnapshot(3);
    const startKeys = startSnap.sends['ch:15'].levelDb;
    const startBass = startSnap.sends['ch:9'].levelDb;

    // 1. Quick Action: More Me (+2 dB)
    const qaRes = await engine.handleChat(3, {
      text: 'More Me (+2 dB)',
      meSourceIds: ['ch:15'],
      stepSizeDb: 2,
      origin: 'quick-action',
    });
    expect(qaRes.ok).toBe(true);
    expect(qaRes.snapshot!.sends['ch:15'].levelDb).toBe(startKeys + 2);
    expect(qaRes.history).toHaveLength(1);
    expect(qaRes.history![0].origin).toBe('quick-action');

    // 2. Manual fader drag: intermediate moves with commit=false do NOT create history entries; release logs ONE start->end entry
    engine.setSend(3, { kind: 'ch', index: 9, levelDb: -5, commit: false });
    engine.setSend(3, { kind: 'ch', index: 9, levelDb: -3.5, commit: false });
    expect(engine.getBusHistory(3)).toHaveLength(1);

    const commitRes = engine.setSend(3, {
      kind: 'ch',
      index: 9,
      levelDb: -2.0,
      dragStartLevelDb: startBass,
      commit: true,
      origin: 'fader',
      requestText: 'Manual fader',
    });
    expect(commitRes.ok).toBe(true);
    expect(commitRes.history).toHaveLength(2);
    expect(commitRes.historyEntry?.changes[0]).toMatchObject({
      before: startBass,
      after: -2.0,
    });

    // Render HistoryDrawer with both entries and verify Undo + Reset controls
    const histHtml = renderToStaticMarkup(
      <HistoryDrawer
        open
        bus={engine.catalog.buses[2]}
        history={engine.getBusHistory(3)}
        busy={false}
        onUndo={async () => {}}
        onResetToSessionStart={async () => {}}
        onClose={() => {}}
      />,
    );
    expect(histHtml).toContain('Manual fader');
    expect(histHtml).toContain('More Me (+2 dB)');
    expect(histHtml).toContain('Reset to Start of Session');

    // 3. Per-entry Undo reverts manual fader move
    const undoRes = engine.undo(3, commitRes.historyEntry!.rollbackId);
    expect(undoRes.ok).toBe(true);
    expect(undoRes.snapshot!.sends['ch:9'].levelDb).toBe(startBass);
    expect(
      undoRes.history!.find((e) => e.rollbackId === commitRes.historyEntry!.rollbackId)?.undoneBy,
    ).toBeDefined();

    // 4. Reset to Start of Session reverts Quick Action too
    const resetRes = engine.resetToSessionStart(3);
    expect(resetRes.ok).toBe(true);
    expect(resetRes.snapshot!.sends['ch:15'].levelDb).toBe(startKeys);
    expect(resetRes.snapshot!.sends['ch:9'].levelDb).toBe(startBass);
  });

  it('parses ?bus=N and ?demo=1 deep links, persists preferences under wing-rig:, and maps fader taper round-trip', () => {
    expect(parseMixUrlParams('?bus=5&demo=1')).toEqual({ busIndex: 5, demoParam: 'on' });
    expect(parseMixUrlParams('?bus=99&demo=0')).toEqual({ demoParam: 'off' });

    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    });

    const updated = {
      ...DEFAULT_MIX_PREFERENCES,
      selectedBusIndex: 4,
      quickStepDb: 3 as const,
      autoSendDictation: true,
      hideUnusedChannels: true,
      meMappingByBus: { 4: ['ch:11', 'ch:19'] },
    };
    writeMixPreferences(updated);
    expect(store.has(STORAGE_KEY_MIX_PREFS)).toBe(true);
    expect(STORAGE_KEY_MIX_PREFS.startsWith('wing-rig:')).toBe(true);
    expect(readMixPreferences()).toEqual(updated);

    // Fader audio-taper round-trip
    for (const db of [-30, -10, 0, 3]) {
      const pos = sendDbToFaderPosition(db);
      expect(Math.abs(faderPositionToSendDb(pos) - db)).toBeLessThanOrEqual(0.2);
    }
  });
});
