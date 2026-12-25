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
import { MixApp, MixAppShell } from './MixApp';
import {
  applyConsoleReplyToMessages,
  applyUndoResultToMessages,
  type MixSessionController,
} from './useMixSession';
import { MIX_EAR_SAFETY_MAX_DB, MIX_INFINITY_DB } from './sandbox';
import { getWingStageColor } from './wingColors';
import { BusDrawer } from './components/BusDrawer';
import { OptionsModal } from './components/OptionsModal';
import { QuickActionsPopup } from './components/QuickActionsPopup';
import {
  LiveFaderMixer,
  faderPositionToSendDb,
  sendDbToFaderPosition,
} from './components/LiveFaderMixer';
import type { MixChatMessage, MixHistoryEntry } from './types';

function makeMockSession(
  engine: DemoMixEngine,
  overrides?: Partial<MixSessionController>,
): MixSessionController {
  const busIndex = overrides?.activeBusIndex ?? 3;
  const activeBus =
    engine.catalog.buses.find((b) => b.busIndex === busIndex) ?? engine.catalog.buses[0];
  return {
    isDemoMode: true,
    demoReason: 'Demo Mode — not connected to a console',
    connectionStatus: 'demo',
    latencyMs: null,
    catalog: engine.catalog,
    activeBus,
    activeBusIndex: busIndex,
    snapshot: engine.getBusSnapshot(busIndex),
    history: engine.getBusHistory(busIndex),
    messages: [],
    metersBySourceId: {},
    prefs: { ...DEFAULT_MIX_PREFERENCES, selectedBusIndex: busIndex },
    inferredMeSourceIds: ['ch:15'],
    effectiveMeSourceIds: ['ch:15'],
    busy: false,
    selectBus: () => {},
    submitChat: async () => {},
    selectClarificationOption: async () => {},
    triggerQuickAction: async () => {},
    dragFader: () => {},
    commitFader: async () => {},
    toggleSendOn: async () => {},
    dragMaster: () => {},
    commitMaster: async () => {},
    undoEntry: async () => {},
    resetToSessionStart: async () => {},
    setMeMappingOverride: () => {},
    setQuickStepDb: () => {},
    setAutoSendDictation: () => {},
    setHideUnusedChannels: () => {},
    setDemoMode: () => {},
    clearChatScreen: () => {},
    refreshLabels: () => {},
    reconnect: () => {},
    setMetersActive: () => {},
    ...overrides,
  };
}

describe('Offline / Demo Mode UI & Interactions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders top-left gear Options trigger, top-center Bus picker pill, and zero History triggers in MixApp', () => {
    const html = renderToStaticMarkup(<MixApp />);
    expect(html).toContain('Demo Mode');
    expect(html).toContain('Ask for a mix change...');
    expect(html).toContain('Worship Leader');
    expect(html).toContain('Bus 1');

    // Top-left is a plain Options gear (44px touch target), NOT a hamburger bus-drawer trigger
    expect(html).toContain('aria-label="Open Options"');
    expect(html).toContain('lucide-settings');
    expect(html).not.toContain('lucide-menu');
    expect(html).not.toContain('Open Select Your Mix drawer');

    // Top-center bus pill opens Bus 1-16 picker ("Select Your Mix"), NOT Session History
    expect(html).toContain('aria-label="Select Your Mix"');
    expect(html).not.toContain('Open Session History');
    expect(html).not.toContain('Session History');

    // Explicitly excluded items must not appear
    expect(html).not.toContain('Save as My Baseline');
    expect(html).not.toContain('Mute Click');
  });

  it('renders BusDrawer (16 buses, col colors, active highlight, no footer Options), QuickActions, OptionsModal, and LiveFaderMixer with Master control and no History button', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[2]; // Bus 3 Keys
    const snap = engine.getBusSnapshot(3);
    const bus3Color = getWingStageColor(bus.col);

    // 1. BusDrawer lists all 16 buses with WING col colors & active highlight, and NO footer Options button
    const drawerHtml = renderToStaticMarkup(
      <BusDrawer
        open
        buses={engine.catalog.buses}
        activeBusIndex={3}
        connectionStatus="demo"
        onSelectBus={() => {}}
        onClose={() => {}}
      />,
    );
    expect(drawerHtml).toContain('Select Your Mix');
    expect(drawerHtml).toContain('Bus 1');
    expect(drawerHtml).toContain('Bus 16');
    expect(drawerHtml).toContain(bus3Color.hex);
    expect(drawerHtml).toContain('aria-current="true"');
    expect(drawerHtml).toContain('Demo Mode');
    expect(drawerHtml).not.toContain('Open Options');
    expect(drawerHtml).not.toContain('lucide-settings');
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

    // 3. LiveFaderMixer renders 48 strips + pinned Master fader control, and NO History button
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
        onDragFader={() => {}}
        onCommitFader={async () => {}}
        onToggleSendOn={async () => {}}
        onDragMaster={() => {}}
        onCommitMaster={async () => {}}
      />,
    );
    expect(fullMixerHtml).toContain('CH 40');
    expect(fullMixerHtml).toContain('AUX 8');
    expect(fullMixerHtml).toContain('Keys L/R');
    expect(fullMixerHtml).toContain('MASTER');
    expect(fullMixerHtml).toContain('aria-label="Bus 3 Master level"');
    expect(fullMixerHtml).toContain('aria-label="Decrease master level"');
    expect(fullMixerHtml).toContain('aria-label="Increase master level"');
    expect(fullMixerHtml).toContain('0.0 dB');
    expect(fullMixerHtml).not.toContain('Open Session History');
    expect(fullMixerHtml).not.toContain('lucide-history');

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
        onDragFader={() => {}}
        onCommitFader={async () => {}}
        onToggleSendOn={async () => {}}
        onDragMaster={() => {}}
        onCommitMaster={async () => {}}
      />,
    );
    expect(filteredMixerHtml).not.toContain('CH 40');
    expect(filteredMixerHtml).not.toContain('AUX 8');
    expect(filteredMixerHtml).toContain('Keys L/R');
    expect(filteredMixerHtml).toContain('aria-label="Bus 3 Master level"');

    // 4. OptionsModal renders all existing Option items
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
    expect(optsHtml).toContain('Refresh Console Labels');
    expect(optsHtml).toContain('Reconnect');
    expect(optsHtml).toContain('Clear Chat Screen');
    expect(optsHtml).toContain('Hide unused/unlabeled channels');
  });

  it('attaches inline per-bubble Undo to mix-changing chat & Quick Action replies, omits it on non-changing bubbles, and handles per-entry rollback + Undone state', async () => {
    const engine = new DemoMixEngine();
    const startSnap = engine.getBusSnapshot(3);
    const startKeys = startSnap.sends['ch:15'].levelDb;
    const startBass = startSnap.sends['ch:9'].levelDb;

    let messages: MixChatMessage[] = [];

    // 1. Quick Action reply -> carries rollbackId and gets inline Undo
    const qaRes = await engine.handleChat(3, {
      text: 'More Me (+2 dB)',
      meSourceIds: ['ch:15'],
      stepSizeDb: 2,
      origin: 'quick-action',
    });
    expect(qaRes.ok).toBe(true);
    expect(qaRes.historyEntry?.rollbackId).toBeDefined();
    messages = applyConsoleReplyToMessages(messages, 3, qaRes);
    const qaBubble = messages[messages.length - 1];
    expect(qaBubble.rollbackId).toBe(qaRes.historyEntry!.rollbackId);
    expect(qaBubble.undone).toBe(false);

    // 2. Second chat mix change (supersedes chronologically) -> carries its own rollbackId
    const bassRes = await engine.handleChat(3, {
      text: 'less bass',
      meSourceIds: ['ch:15'],
      stepSizeDb: 2,
      origin: 'chat',
    });
    expect(bassRes.ok).toBe(true);
    expect(bassRes.historyEntry?.rollbackId).toBeDefined();
    messages = applyConsoleReplyToMessages(messages, 3, bassRes);
    const bassBubble = messages[messages.length - 1];
    expect(bassBubble.rollbackId).toBe(bassRes.historyEntry!.rollbackId);

    // 3. Ambiguous clarification, error, and no-change replies get NO rollbackId
    const ambigRes = await engine.handleChat(3, { text: 'more guitar', meSourceIds: ['ch:15'] });
    messages = applyConsoleReplyToMessages(messages, 3, ambigRes);
    expect(messages[messages.length - 1].rollbackId).toBeUndefined();

    messages = applyConsoleReplyToMessages(messages, 3, {
      ok: false,
      busIndex: 3,
      code: 'OFFLINE',
      error: 'Not connected to the Bridge Host.',
    });
    expect(messages[messages.length - 1].rollbackId).toBeUndefined();

    messages = applyConsoleReplyToMessages(messages, 3, {
      ok: true,
      busIndex: 3,
    });
    expect(messages[messages.length - 1].text).toContain('No change needed');
    expect(messages[messages.length - 1].rollbackId).toBeUndefined();

    // Verify rendered HTML has exactly 2 inline Undo buttons (for qaBubble and bassBubble only)
    const beforeUndoHtml = renderToStaticMarkup(
      <MixAppShell
        session={makeMockSession(engine, {
          activeBusIndex: 3,
          messages,
          history: engine.getBusHistory(3),
        })}
      />,
    );
    const undoMatches = beforeUndoHtml.match(/data-rollback-id="/g) ?? [];
    expect(undoMatches).toHaveLength(2);
    expect(beforeUndoHtml).toContain(`data-rollback-id="${qaBubble.rollbackId}"`);
    expect(beforeUndoHtml).toContain(`data-rollback-id="${bassBubble.rollbackId}"`);

    // 4. Tap Undo on the EARLIER Quick Action bubble (per-entry rollback, not blindly latest!)
    const undoQaRes = engine.undo(3, qaBubble.rollbackId!);
    expect(undoQaRes.ok).toBe(true);
    expect(engine.getBusSnapshot(3).sends['ch:15'].levelDb).toBe(startKeys);
    // Later bass change must remain untouched!
    expect(engine.getBusSnapshot(3).sends['ch:9'].levelDb).toBe(startBass - 2);

    messages = applyUndoResultToMessages(messages, 3, qaBubble.rollbackId!, undoQaRes);
    expect(messages.find((m) => m.id === qaBubble.id)?.undone).toBe(true);
    expect(messages.find((m) => m.id === bassBubble.id)?.undone).toBe(false);
    // Confirmation bubble appears and must NOT carry its own Undo button
    const confirmBubble = messages[messages.length - 1];
    expect(confirmBubble.text).toBe('Undone on Bus 3:');
    expect(confirmBubble.rollbackId).toBeUndefined();

    // Rendered HTML shows disabled "Undone" button on qaBubble and active "Undo" on bassBubble
    const afterUndoHtml = renderToStaticMarkup(
      <MixAppShell
        session={makeMockSession(engine, {
          activeBusIndex: 3,
          messages,
          history: engine.getBusHistory(3),
        })}
      />,
    );
    expect(afterUndoHtml).toContain('Undone on Bus 3:');
    expect(afterUndoHtml).toContain(`disabled="" data-rollback-id="${qaBubble.rollbackId}"`);
    expect(afterUndoHtml).toContain('>Undone</span>');
    expect(afterUndoHtml).toContain('>Undo</span>');
    // Still only 2 buttons total (confirmation bubble has no Undo button)
    expect((afterUndoHtml.match(/data-rollback-id="/g) ?? []).length).toBe(2);

    // 5. Re-attempting undo on an already-undone entry reflects Undone gracefully (no error bubble)
    const countBeforeRepeat = messages.length;
    const alreadyRes = engine.undo(3, qaBubble.rollbackId!);
    expect(alreadyRes.ok).toBe(false);
    expect(alreadyRes.code).toBe('ALREADY_UNDONE');
    messages = applyUndoResultToMessages(messages, 3, qaBubble.rollbackId!, alreadyRes);
    expect(messages).toHaveLength(countBeforeRepeat);
    expect(messages.find((m) => m.id === qaBubble.id)?.undone).toBe(true);
  });

  it('does not log manual fader drags, send ON/OFF toggles, or manual master gain changes, and chat undo skips them', async () => {
    const engine = new DemoMixEngine();
    const startSnap = engine.getBusSnapshot(3);
    const startKeys = startSnap.sends['ch:15'].levelDb;
    const startBass = startSnap.sends['ch:9'].levelDb;
    const startBassOn = startSnap.sends['ch:9'].on;
    const startMaster = startSnap.masterDb;

    // 1. Chat / Quick Action change creates 1 undoable entry
    const qaRes = await engine.handleChat(3, {
      text: 'More Me (+2 dB)',
      meSourceIds: ['ch:15'],
      stepSizeDb: 2,
      origin: 'quick-action',
    });
    expect(qaRes.ok).toBe(true);
    expect(qaRes.history).toHaveLength(1);
    expect(qaRes.snapshot!.sends['ch:15'].levelDb).toBe(startKeys + 2);

    // 2. Manual fader drag (intermediate + release) applies to snapshot with NO history entry
    engine.setSend(3, { kind: 'ch', index: 9, levelDb: -5, commit: false, origin: 'fader' });
    const faderCommit = engine.setSend(3, {
      kind: 'ch',
      index: 9,
      levelDb: -2.0,
      dragStartLevelDb: startBass,
      commit: true,
      origin: 'fader',
      requestText: 'Manual fader',
    });
    expect(faderCommit.ok).toBe(true);
    expect(faderCommit.historyEntry).toBeUndefined();
    expect(faderCommit.snapshot!.sends['ch:9'].levelDb).toBe(-2.0);
    expect(engine.getBusHistory(3)).toHaveLength(1);

    // 3. Manual send ON/OFF toggle applies to snapshot with NO history entry
    const toggleRes = engine.setSend(3, {
      kind: 'ch',
      index: 9,
      on: !startBassOn,
      commit: true,
      origin: 'fader',
    });
    expect(toggleRes.ok).toBe(true);
    expect(toggleRes.historyEntry).toBeUndefined();
    expect(toggleRes.snapshot!.sends['ch:9'].on).toBe(!startBassOn);
    expect(engine.getBusHistory(3)).toHaveLength(1);

    // 4. Manual master gain control updates snapshot.masterDb, clamps at +3 dB and -90 dB/-∞, rejects other buses, and logs NO history
    const masterUp = engine.setMaster(3, { levelDb: 2.5 });
    expect(masterUp.ok).toBe(true);
    expect(masterUp.historyEntry).toBeUndefined();
    expect(masterUp.snapshot!.masterDb).toBe(2.5);
    expect(engine.getBusSnapshot(1).masterDb).toBe(startMaster); // Other bus untouched

    const masterClampedHigh = engine.setMaster(3, { levelDb: 9 });
    expect(masterClampedHigh.ok).toBe(true);
    expect(masterClampedHigh.snapshot!.masterDb).toBe(MIX_EAR_SAFETY_MAX_DB);

    const masterClampedLow = engine.setMaster(3, { levelDb: -95 });
    expect(masterClampedLow.ok).toBe(true);
    expect(masterClampedLow.snapshot!.masterDb).toBe(MIX_INFINITY_DB);

    const masterBack = engine.setMaster(3, { levelDb: -1.5 });
    expect(masterBack.ok).toBe(true);
    expect(masterBack.snapshot!.masterDb).toBe(-1.5);

    const badCrossBusMaster = engine.setMaster(3, { levelDb: -2, path: 'bus.4.fdr' });
    expect(badCrossBusMaster.ok).toBe(false);
    expect(badCrossBusMaster.code).toBe('CROSS_BUS_FORBIDDEN');

    const badMainMaster = engine.setMaster(3, { levelDb: -2, path: 'main.1.fdr' });
    expect(badMainMaster.ok).toBe(false);
    expect(badMainMaster.code).toBe('PATH_FORBIDDEN');

    // History still has ONLY the Quick Action entry
    expect(engine.getBusHistory(3)).toHaveLength(1);

    // 5. Typed chat "undo" skips manual fader/toggle/master moves and reverts the Quick Action!
    const chatUndo = await engine.handleChat(3, {
      text: 'undo',
      meSourceIds: ['ch:15'],
    });
    expect(chatUndo.ok).toBe(true);
    expect(chatUndo.historyEntry?.origin).toBe('undo');
    expect(chatUndo.historyEntry?.revertsRollbackId).toBe(qaRes.historyEntry!.rollbackId);
    expect(chatUndo.snapshot!.sends['ch:15'].levelDb).toBe(startKeys);
    // Manual fader, toggle, and master moves were untouched by chat undo
    expect(chatUndo.snapshot!.sends['ch:9'].levelDb).toBe(-2.0);
    expect(chatUndo.snapshot!.sends['ch:9'].on).toBe(!startBassOn);
    expect(chatUndo.snapshot!.masterDb).toBe(-1.5);

    // 6. Reset to Start of Session via chat remains reachable
    const chatReset = await engine.handleChat(3, {
      text: 'reset my mix',
      meSourceIds: ['ch:15'],
    });
    expect(chatReset.ok).toBe(true);
    expect(chatReset.snapshot!.sends['ch:9'].levelDb).toBe(startBass);
    expect(chatReset.snapshot!.sends['ch:9'].on).toBe(startBassOn);
  });

  it('shows clean empty-state chat for the newly selected bus with zero carried-over bubbles or Switched-to banners', () => {
    const engine = new DemoMixEngine();
    const bus3History: MixHistoryEntry[] = engine.getBusHistory(3);

    // After switching from Bus 1 to Bus 3, messages are cleared to []
    const html = renderToStaticMarkup(
      <MixAppShell
        session={makeMockSession(engine, {
          activeBusIndex: 3,
          messages: [],
          history: bus3History,
        })}
      />,
    );

    expect(html).toContain('Keys');
    expect(html).toContain('Bus 3');
    expect(html).toContain('Ask for a mix change below');
    expect(html).not.toContain('Switched to');
    expect(html).not.toContain('Worship Leader');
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
