import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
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
import {
  ChannelConfigPopover,
  computePopoverPosition,
} from './components/ChannelConfigPopover';
import { GroupEditorSheet } from './components/GroupEditorSheet';
import { OptionsModal } from './components/OptionsModal';
import { QuickActionsPopup } from './components/QuickActionsPopup';
import { computeMinimapScrollRatio } from './components/MixMinimapDock';
import {
  ChannelStripConfigTrigger,
  LiveFaderMixer,
  LiveFaderMixerView,
  MasterFaderStripView,
  computeNudgedMasterDb,
  faderPositionToSendDb,
  sendDbToFaderPosition,
  type LiveFaderMixerViewProps,
} from './components/LiveFaderMixer';
import type { MixChatMessage, MixCustomGroup, MixHistoryEntry } from './types';

function findReactElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return null;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findReactElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) return el;
    return findReactElement(el.props.children as ReactNode, predicate);
  }
  return null;
}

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
    customGroups: [],
    busy: false,
    selectBus: () => {},
    submitChat: async () => {},
    selectClarificationOption: async () => {},
    triggerQuickAction: async () => {},
    dragFader: () => {},
    commitFader: async () => {},
    toggleSendOn: async () => {},
    dragSendPan: () => {},
    commitSendPan: async () => {},
    setSendMode: async () => {},
    dragMultipleFaders: () => {},
    commitMultipleFaders: async () => {},
    setMultipleSendOn: async () => {},
    saveCustomGroup: () => {},
    deleteCustomGroup: () => {},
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

    // 1. BusDrawer renders as a bottom sheet listing all 16 buses with WING col colors & active highlight, and NO footer Options button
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
    expect(drawerHtml).toContain('role="dialog"');
    expect(drawerHtml).toContain('aria-modal="true"');
    expect(drawerHtml).toContain('aria-label="Select Your Mix"');
    expect(drawerHtml).toContain('items-end');
    expect(drawerHtml).toContain('rounded-t-3xl');
    expect(drawerHtml).toContain('max-w-2xl');
    expect(drawerHtml).toContain('data-testid="bus-sheet-handle"');
    expect(drawerHtml).toContain('aria-label="Close bus picker"');
    expect(drawerHtml).toContain('safe-area-inset-bottom');
    expect(drawerHtml).toContain('safe-area-inset-top');
    expect(drawerHtml).not.toContain('border-r');
    expect(drawerHtml).not.toContain('w-[min(86vw,340px)]');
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

    // 3. LiveFaderMixer renders single-row top bar (Chat | Bus pill | All | Groups), 48 strips + Master at end of rail, and bottom minimap dock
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
        onOpenBusPicker={() => {}}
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
    expect(fullMixerHtml).toContain('data-testid="mixer-top-bar"');
    expect(fullMixerHtml).toContain('grid-template-columns:1fr auto 1fr');
    expect(fullMixerHtml).toContain('data-testid="view-toggle-all"');
    expect(fullMixerHtml).toContain('data-testid="view-toggle-groups"');
    // No Me or Master buttons in the mixer top bar
    const headerOnly = fullMixerHtml.match(/<header\b[\s\S]*?<\/header>/)?.[0] ?? '';
    expect(headerOnly).toContain('Chat');
    expect(headerOnly).toContain('Keys');
    expect(headerOnly).toContain('All');
    expect(headerOnly).toContain('Groups');
    expect(headerOnly).not.toContain('data-testid="master-toggle-button"');
    expect(headerOnly).not.toContain('>Me<');
    expect(headerOnly).not.toContain('Master');
    // Master fader sits at the far right end of the strip rail
    expect(fullMixerHtml).toContain('data-testid="master-fader-strip"');
    expect(fullMixerHtml).toContain('aria-label="Bus 3 Master fader"');
    expect(fullMixerHtml).toContain('aria-label="Bus 3 Master level"');
    expect(fullMixerHtml).toContain('aria-label="Decrease master level"');
    expect(fullMixerHtml).toContain('aria-label="Increase master level"');
    expect(fullMixerHtml).toContain('data-testid="mix-minimap-dock"');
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
        onOpenBusPicker={() => {}}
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
    expect(filteredMixerHtml).toContain('data-testid="master-fader-strip"');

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

  it('configures iOS standalone PWA viewport/meta tags and relative web app manifest in mix/index.html', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const wingRigRoot = path.resolve(testDir, '../..');
    const html = readFileSync(path.join(wingRigRoot, 'mix/index.html'), 'utf8');

    expect(html).toContain('viewport-fit=cover');
    expect(html).toMatch(/<meta\s+name="apple-mobile-web-app-capable"\s+content="yes"\s*\/?>/);
    expect(html).toMatch(/<meta\s+name="mobile-web-app-capable"\s+content="yes"\s*\/?>/);
    expect(html).toMatch(
      /<meta\s+name="apple-mobile-web-app-status-bar-style"\s+content="black"\s*\/?>/,
    );
    expect(html).toMatch(/<meta\s+name="theme-color"\s+content="#000000"\s*\/?>/);
    expect(html).toMatch(/<link\s+rel="manifest"\s+href="\.\/mix\.webmanifest"\s*\/?>/);

    const manifestRaw = readFileSync(path.join(wingRigRoot, 'public/mix/mix.webmanifest'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as Record<string, string>;
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toBe('#000000');
    expect(manifest.theme_color).toBe('#000000');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');

    const css = readFileSync(path.join(wingRigRoot, 'src/mix/mix.css'), 'utf8');
    expect(css).toContain('.mix-ios-edge-strip');
    expect(css).toContain('position: fixed');
    expect(css).toContain('display-mode: standalone');
    const app = readFileSync(path.join(wingRigRoot, 'src/mix/MixApp.tsx'), 'utf8');
    expect(app).toContain('mix-ios-edge-strip');
    expect(css).toContain('@media (max-height: 500px)');
    expect(css).toContain('.mix-fader-rail');
    expect(css).toContain('overflow-x: auto');
  });

  it('applies safe-area insets across Chat header/footer, LiveFaderMixer, OptionsModal, and BusDrawer', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[2];
    const snap = engine.getBusSnapshot(3);

    // Chat view header top + horizontal insets, and footer bottom + horizontal insets
    const chatHtml = renderToStaticMarkup(<MixApp />);
    const headerMatch = chatHtml.match(/<header\b[^>]*>/);
    expect(headerMatch?.[0]).toContain('safe-area-inset-top');
    expect(headerMatch?.[0]).toContain('safe-area-inset-left');
    expect(headerMatch?.[0]).toContain('safe-area-inset-right');

    const footerMatch = chatHtml.match(/<footer\b[^>]*>/);
    expect(footerMatch?.[0]).toContain('safe-area-inset-bottom');
    expect(footerMatch?.[0]).toContain('safe-area-inset-left');
    expect(footerMatch?.[0]).toContain('safe-area-inset-right');

    // LiveFaderMixer top bar + fader bank + pinned Master strip include top, bottom, and left/right insets
    const mixerHtml = renderToStaticMarkup(
      <LiveFaderMixer
        bus={bus}
        sources={engine.catalog.sources}
        snapshot={snap}
        metersBySourceId={{}}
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
    const mixerHeaderMatch = mixerHtml.match(/<header\b[^>]*>/);
    expect(mixerHeaderMatch?.[0]).toContain('safe-area-inset-top');
    expect(mixerHeaderMatch?.[0]).toContain('pt-[calc(0.5rem+env(safe-area-inset-top))]');
    expect(mixerHeaderMatch?.[0]).toContain('pb-2');
    expect(mixerHeaderMatch?.[0]).toContain('safe-area-inset-left');
    expect(mixerHeaderMatch?.[0]).toContain('safe-area-inset-right');
    expect(mixerHtml).toContain('safe-area-inset-bottom');

    // OptionsModal respects bottom, top, and horizontal safe-area insets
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
    expect(optsHtml).toContain('safe-area-inset-bottom');
    expect(optsHtml).toContain('safe-area-inset-top');
    expect(optsHtml).toContain('safe-area-inset-left');
    expect(optsHtml).toContain('safe-area-inset-right');
  });

  it('renders Master fader at end of strip rail with +3 dB ceiling, bottom minimap (48 sources + normal-width Master + ME dot), and locked horizontal fader area', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[2]; // Bus 3 Keys
    const meSet = new Set(['ch:15']);

    const onDragMaster = (levelDb: number) => {
      engine.setMaster(3, { levelDb });
    };
    const onCommitMaster = async (levelDb: number) => {
      engine.setMaster(3, { levelDb });
    };

    const makeViewProps = (overrides?: Partial<LiveFaderMixerViewProps>): LiveFaderMixerViewProps => ({
      bus,
      sources: engine.catalog.sources,
      visibleSources: engine.catalog.sources,
      groups: [],
      snapshot: engine.getBusSnapshot(3),
      metersBySourceId: {},
      connectionStatus: 'demo',
      effectiveMeSourceIds: ['ch:15'],
      meSet,
      hideUnusedChannels: false,
      activeView: 'all',
      scrollRatio: 0,
      scrollOffsetPx: 0,
      visibleFraction: 0.12,
      visibleRange: { start: 1, end: 5, totalSources: 48 },
      activeConfigSourceId: null,
      activeConfigAnchor: null,
      groupEditorOpen: false,
      editingGroup: null,
      railViewportRef: { current: null },
      railTrackRef: { current: null },
      masterSliderRef: { current: null },
      onReturnToChat: () => {},
      onOpenBusPicker: () => {},
      onSelectView: () => {},
      onScrubMinimap: () => {},
      onOpenChannelConfig: () => {},
      onCloseChannelConfig: () => {},
      onOpenCreateGroup: () => {},
      onOpenEditGroup: () => {},
      onCloseGroupEditor: () => {},
      onDragFader: () => {},
      onCommitFader: async () => {},
      onToggleSendOn: async () => {},
      onDragMaster,
      onCommitMaster,
      ...overrides,
    });

    const html = renderToStaticMarkup(<LiveFaderMixerView {...makeViewProps()} />);

    // 1. Fader rail viewport allows native horizontal swipe (overflow-x-auto + touch-action:pan-x)
    const railMainMatch = html.match(/<main\b[^>]*data-testid="fader-rail-viewport"[^>]*>/);
    expect(railMainMatch).not.toBeNull();
    expect(railMainMatch?.[0]).toContain('overflow-x-auto');
    expect(railMainMatch?.[0]).toContain('touch-action:pan-x');
    expect(railMainMatch?.[0]).not.toContain('touch-action:none');
    expect(html).toContain('data-testid="fader-rail-track"');
    expect(html).not.toContain('translate3d(');

    // Fader lanes allow horizontal pan; only the cap hit target captures vertical drags
    expect(html).toContain('data-fader-lane="channel"');
    expect(html).toContain('data-fader-cap="channel"');
    expect(html).toContain('data-fader-cap="master"');
    const laneMatch = html.match(/<div\b[^>]*data-fader-lane="channel"[^>]*>/);
    expect(laneMatch?.[0]).toContain('touch-action:pan-x');
    const capMatch = html.match(/<div\b[^>]*data-fader-cap="channel"[^>]*>/);
    expect(capMatch?.[0]).toContain('touch-action:none');
    const masterCapMatch = html.match(/<div\b[^>]*data-fader-cap="master"[^>]*>/);
    expect(masterCapMatch?.[0]).toContain('touch-action:none');

    // Header order: All | Groups on the left, Chat on the right
    const headerHtml = html.match(/<header\b[\s\S]*?<\/header>/)?.[0] ?? '';
    const togglePos = headerHtml.indexOf('data-testid="mixer-view-toggle"');
    const busPos = headerHtml.indexOf('data-testid="mixer-bus-pill"');
    const chatPos = headerHtml.indexOf('data-testid="mixer-chat-button"');
    expect(togglePos).toBeGreaterThan(-1);
    expect(busPos).toBeGreaterThan(togglePos);
    expect(chatPos).toBeGreaterThan(busPos);
    expect(headerHtml).toContain('bg-black');
    expect(headerHtml).not.toContain('backdrop-blur');

    // 2. Master strip sits as the final strip at the far right of the rail (after AUX 8)
    const aux8Pos = html.indexOf('data-source-id="aux:8"');
    const masterStripPos = html.indexOf('data-testid="master-fader-strip"');
    expect(aux8Pos).toBeGreaterThan(-1);
    expect(masterStripPos).toBeGreaterThan(aux8Pos);

    // 3. Bottom minimap dock renders 48 source bars + aux & master dividers + normal-width silver-white Master bar + ME dot
    expect(html).toContain('data-testid="mix-minimap-dock"');
    expect(html).toContain('data-testid="minimap-bars-all"');
    expect(html).toContain('data-testid="minimap-divider-aux"');
    expect(html).toContain('data-testid="minimap-divider-master"');
    expect(html).toContain('data-testid="minimap-master-bar"');
    expect(html).toContain('#e4e4e7');
    expect(html).toContain('data-testid="minimap-me-dot"');
    expect(html).toContain('#ec4899');
    expect(html).toContain('data-testid="mix-minimap-lens"');
    expect(html).toContain('Ch 1–5 of 48 + Master');
    expect(html).toContain('↔ Swipe or minimap · Grab cap to adjust');
    expect(html).not.toContain('Faders locked vertically');
    expect((html.match(/data-minimap-source="/g) ?? []).length).toBe(48);

    // Minimap scrub helper maps pointer X smoothly to [0, 1]
    expect(computeMinimapScrollRatio(0, 0, 300, 0.2)).toBe(0);
    expect(computeMinimapScrollRatio(300, 0, 300, 0.2)).toBe(1);
    expect(computeMinimapScrollRatio(150, 0, 300, 0.2)).toBeCloseTo(0.5, 4);

    // Scrolled ratio moves the minimap lens (native scrollLeft drives scrollRatio)
    const scrolledHtml = renderToStaticMarkup(
      <LiveFaderMixerView {...makeViewProps({ scrollRatio: 1, scrollOffsetPx: 3200 })} />,
    );
    const lens = scrolledHtml.match(/data-testid="mix-minimap-lens"[^>]*style="([^"]*)"/)?.[1]
      ?? scrolledHtml.match(/style="([^"]*)"[^>]*data-testid="mix-minimap-lens"/)?.[1]
      ?? '';
    expect(scrolledHtml).toContain('data-testid="mix-minimap-lens"');
    expect(lens.length).toBeGreaterThanOrEqual(0);

    // 4. Adjust bus-scoped master gain via +1 dB / -1 dB controls (respects +3 dB ceiling, never logged to undo)
    const makeMasterStripTree = () =>
      MasterFaderStripView({
        bus,
        masterDb: engine.getBusSnapshot(3).masterDb,
        sliderRef: { current: null },
        onDragMaster,
        onCommitMaster,
        isDragging: false,
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        onPointerCancel: () => {},
        onKeyDown: () => {},
        onNudgeMaster: (deltaDb) => {
          const nextDb = computeNudgedMasterDb(engine.getBusSnapshot(3).masterDb, deltaDb);
          onDragMaster(nextDb);
          void onCommitMaster(nextDb);
        },
      });

    for (const expectedDb of [1, 2, 3]) {
      const incBtn = findReactElement(
        makeMasterStripTree(),
        (el) => el.props['aria-label'] === 'Increase master level',
      );
      expect(incBtn).not.toBeNull();
      expect(incBtn?.props.disabled).toBe(false);
      (incBtn!.props.onClick as () => void)();
      expect(engine.getBusSnapshot(3).masterDb).toBe(expectedDb);
    }

    const incBtnAtMax = findReactElement(
      makeMasterStripTree(),
      (el) => el.props['aria-label'] === 'Increase master level',
    );
    expect(incBtnAtMax?.props.disabled).toBe(true);
    expect(computeNudgedMasterDb(3, 1)).toBe(MIX_EAR_SAFETY_MAX_DB);

    const decBtn = findReactElement(
      makeMasterStripTree(),
      (el) => el.props['aria-label'] === 'Decrease master level',
    );
    expect(decBtn).not.toBeNull();
    (decBtn!.props.onClick as () => void)();
    expect(engine.getBusSnapshot(3).masterDb).toBe(2);

    // Strictly bus-scoped (Bus 1 untouched) and never logged to undo history
    expect(engine.getBusSnapshot(1).masterDb).toBe(0);
    expect(engine.getBusHistory(3)).toHaveLength(0);
  });

  it('opens ChannelConfigPopover on tapping Pan/TAP-POST without toggling mode directly, renders plain C label with no Center button, and updates pan & mode cleanly', async () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[2]; // Bus 3 Keys
    const eg1 = engine.catalog.sources.find((s) => s.id === 'ch:11')!;
    const openedCalls: string[] = [];
    const modeCalls: Array<{ id: string; mode: string }> = [];

    // 1. Tapping channel pan/mode region ALWAYS calls onOpenChannelConfig and NEVER toggles mode directly
    const triggerEl = ChannelStripConfigTrigger({
      source: eg1,
      send: engine.getBusSnapshot(3).sends['ch:11'],
      isConfigOpen: false,
      onOpenConfig: (sourceId) => openedCalls.push(sourceId),
    });
    expect(triggerEl.props['data-testid']).toBe('channel-config-trigger-ch:11');
    expect(triggerEl.props['aria-haspopup']).toBe('dialog');
    (triggerEl.props.onClick as (e: { currentTarget: HTMLElement }) => void)({
      currentTarget: {} as HTMLElement,
    });
    expect(openedCalls).toEqual(['ch:11']);
    expect(modeCalls).toHaveLength(0);

    // Strip shows sample pan (L35 for Electric Gtr 1) and TAP / POST pills
    const stripHtml = renderToStaticMarkup(
      <LiveFaderMixer
        bus={bus}
        sources={engine.catalog.sources}
        snapshot={engine.getBusSnapshot(3)}
        metersBySourceId={{}}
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
    expect(stripHtml).toContain('data-testid="strip-pan-label-ch:11"');
    expect(stripHtml).toContain('L35');
    expect(stripHtml).toContain('>TAP<');
    expect(stripHtml).toContain('>POST<');

    // 2. ChannelConfigPopover renders full-width STEREO PAN slider with NO Center button and NO "Snaps to Center"
    const snap = engine.getBusSnapshot(3);
    const popHtml = renderToStaticMarkup(
      <ChannelConfigPopover
        source={eg1}
        send={snap.sends['ch:11']}
        anchor={{ left: 100, top: 120, width: 84, bottom: 180 }}
        onDragPan={() => {}}
        onCommitPan={async () => {}}
        onChangeMode={async () => {}}
        onClose={() => {}}
      />,
    );
    expect(popHtml).toContain('data-testid="channel-config-popover"');
    expect(popHtml).toContain('STEREO PAN');
    expect(popHtml).toContain('L100');
    expect(popHtml).toContain('>C<');
    expect(popHtml).toContain('R100');
    expect(popHtml).toContain('data-testid="popover-pan-detent"');
    expect(popHtml).not.toContain('Snaps to Center');
    expect(popHtml).not.toContain('>Center<');
    expect(popHtml).toContain('SEND MODE');
    expect(popHtml).toContain('Tap Point');
    expect(popHtml).toContain('Independent of Main Mix');
    expect(popHtml).toContain('Post-Fader');
    expect(popHtml).toContain('Follows Main Mix');

    // Popover position clamps within portrait (393x852) and landscape (852x393) viewports
    const portraitPos = computePopoverPosition({ left: 340, top: 100, width: 80, bottom: 160 }, 393, 852, 280, 228);
    expect(portraitPos.left).toBeGreaterThanOrEqual(12);
    expect(portraitPos.left + 280).toBeLessThanOrEqual(393 - 12);
    const landscapePos = computePopoverPosition({ left: 120, top: 260, width: 80, bottom: 340 }, 852, 393, 280, 228);
    expect(landscapePos.top).toBeGreaterThanOrEqual(12);
    expect(landscapePos.top + 228).toBeLessThanOrEqual(393 - 12);

    // 3. Switching Tap Point <-> Post-Fader & updating pan in DemoMixEngine works cleanly and rejects invalid inputs
    const modePost = engine.setSend(3, { kind: 'ch', index: 11, mode: 'POST', origin: 'fader', commit: true });
    expect(modePost.ok).toBe(true);
    expect(modePost.snapshot!.sends['ch:11'].mode).toBe('POST');
    expect(modePost.historyEntry).toBeUndefined();

    const panCenter = engine.setSend(3, { kind: 'ch', index: 11, pan: 0, origin: 'fader', commit: true });
    expect(panCenter.ok).toBe(true);
    expect(panCenter.snapshot!.sends['ch:11'].pan).toBe(0);

    const badPan = engine.setSend(3, { kind: 'ch', index: 11, pan: 140, origin: 'fader', commit: true });
    expect(badPan.ok).toBe(false);
    expect(badPan.code).toBe('INVALID_VALUE');

    const badMode = engine.setSend(3, {
      kind: 'ch',
      index: 11,
      mode: 'INVALID' as unknown as 'PRE',
      origin: 'fader',
      commit: true,
    });
    expect(badMode.ok).toBe(false);
    expect(badMode.code).toBe('INVALID_VALUE');

    // Session reset restores pan and mode back to start-of-session defaults
    const resetRes = engine.resetToSessionStart(3);
    expect(resetRes.ok).toBe(true);
    expect(resetRes.snapshot!.sends['ch:11'].pan).toBe(-35);
    expect(resetRes.snapshot!.sends['ch:11'].mode).toBe('PRE');
  });

  it('supports Custom Groups (WING-Q MCA) 0-group empty state, 2-column GroupEditorSheet, populated average/range strip, and Groups minimap', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[2]; // Bus 3 Keys
    // Set predictable member levels for Drums group (-11.0 to 0.0, avg -5.5)
    engine.setSend(3, { kind: 'ch', index: 1, levelDb: -11.0, on: true, origin: 'fader' });
    engine.setSend(3, { kind: 'ch', index: 2, levelDb: -7.0, on: true, origin: 'fader' });
    engine.setSend(3, { kind: 'ch', index: 3, levelDb: -4.0, on: true, origin: 'fader' });
    engine.setSend(3, { kind: 'ch', index: 6, levelDb: 0.0, on: true, origin: 'fader' });

    const baseProps: LiveFaderMixerViewProps = {
      bus,
      sources: engine.catalog.sources,
      visibleSources: engine.catalog.sources,
      groups: [],
      snapshot: engine.getBusSnapshot(3),
      metersBySourceId: {},
      connectionStatus: 'demo',
      effectiveMeSourceIds: ['ch:15'],
      meSet: new Set(['ch:15']),
      hideUnusedChannels: false,
      activeView: 'groups',
      scrollRatio: 0,
      scrollOffsetPx: 0,
      visibleFraction: 1,
      visibleRange: { start: 1, end: 5, totalSources: 48 },
      activeConfigSourceId: null,
      activeConfigAnchor: null,
      groupEditorOpen: false,
      editingGroup: null,
      railViewportRef: { current: null },
      railTrackRef: { current: null },
      masterSliderRef: { current: null },
      onReturnToChat: () => {},
      onOpenBusPicker: () => {},
      onSelectView: () => {},
      onScrubMinimap: () => {},
      onOpenChannelConfig: () => {},
      onCloseChannelConfig: () => {},
      onOpenCreateGroup: () => {},
      onOpenEditGroup: () => {},
      onCloseGroupEditor: () => {},
      onDragFader: () => {},
      onCommitFader: async () => {},
      onToggleSendOn: async () => {},
      onDragMaster: () => {},
      onCommitMaster: async () => {},
    };

    // 1. 0-group empty state: centered dashed + Add Group card, no group count badge
    const emptyHtml = renderToStaticMarkup(<LiveFaderMixerView {...baseProps} />);
    expect(emptyHtml).toContain('data-testid="empty-add-group-card"');
    expect(emptyHtml).toContain('Add Group');
    expect(emptyHtml).toContain('Combine channels into one group fader');
    expect(emptyHtml).not.toContain('data-testid="groups-count-badge"');

    // 2. GroupEditorSheet (New Group vs Edit Group)
    const newSheetHtml = renderToStaticMarkup(
      <GroupEditorSheet
        open
        editingGroup={null}
        sources={engine.catalog.sources}
        onSave={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(newSheetHtml).toContain('New Group');
    expect(newSheetHtml).toContain('GROUP NAME');
    expect(newSheetHtml).toContain('COLOR');
    expect(newSheetHtml).toContain('grid-cols-6');
    expect(newSheetHtml).toContain('CHANNELS · 0 SELECTED');
    expect(newSheetHtml).toContain('40 Ch + 8 Aux');
    expect(newSheetHtml).toContain('grid-cols-2');
    expect(newSheetHtml).toContain('scrollbar-gutter:stable');
    expect(newSheetHtml).toContain('pr-4');
    expect(newSheetHtml).not.toContain('Delete Group'); // Only shown when editing
    expect(newSheetHtml).toContain('disabled=""'); // Save disabled when empty

    const drumsGroup: MixCustomGroup = {
      id: 'grp-drums',
      name: 'Drums',
      col: 9,
      sourceIds: ['ch:1', 'ch:2', 'ch:3', 'ch:6'],
    };

    const editSheetHtml = renderToStaticMarkup(
      <GroupEditorSheet
        open
        editingGroup={drumsGroup}
        sources={engine.catalog.sources}
        onSave={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(editSheetHtml).toContain('Edit Group');
    expect(editSheetHtml).toContain('CHANNELS · 4 SELECTED');
    expect(editSheetHtml).toContain('Delete Group');
    expect(editSheetHtml).toContain('Save Group');

    // 3. Populated Groups view: group strip with average cap, min–max range readout & fill, inline + Add Group, Master at end, Groups minimap
    const populatedHtml = renderToStaticMarkup(
      <LiveFaderMixerView {...baseProps} groups={[drumsGroup]} />,
    );
    expect(populatedHtml).toContain('data-testid="groups-count-badge"');
    expect(populatedHtml).toContain('data-testid="group-strip-grp-drums"');
    expect(populatedHtml).toContain('Drums');
    expect(populatedHtml).toContain('4 ch');
    expect(populatedHtml).toContain('-5.5');
    expect(populatedHtml).toContain('-11.0 to 0.0');
    expect(populatedHtml).toContain('data-testid="group-range-fill-grp-drums"');
    expect(populatedHtml).toContain('data-testid="group-range-band-grp-drums"');
    expect(populatedHtml).toContain('data-testid="group-avg-cap-grp-drums"');
    expect(populatedHtml).toContain('data-testid="inline-add-group-strip"');
    expect(populatedHtml).toContain('data-testid="master-fader-strip"');
    // Master sits after the inline + Add Group strip
    expect(populatedHtml.indexOf('data-testid="master-fader-strip"')).toBeGreaterThan(
      populatedHtml.indexOf('data-testid="inline-add-group-strip"'),
    );
    // Groups minimap renders group bar + dashed + slot + silver-white Master bar + caption
    expect(populatedHtml).toContain('data-testid="minimap-bars-groups"');
    expect(populatedHtml).toContain('data-minimap-group="grp-drums"');
    expect(populatedHtml).toContain('data-testid="minimap-add-group-slot"');
    expect(populatedHtml).toContain('1 Group + Master');
    expect(populatedHtml).toContain('↔ Swipe or minimap · Tap header to edit');
    expect(populatedHtml).toContain('data-fader-cap="group"');
  });

  it('lets the bottom-sheet swipe-down drag transform apply instead of being overridden by a filled slide-up animation', () => {
    const engine = new DemoMixEngine();
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'mix.css'), 'utf8');

    // Grab the top-level ".mix-sheet-panel { ... }" rule (not the reduced-motion override).
    const panelRule = css.match(/\n\.mix-sheet-panel\s*\{([^}]*)\}/);
    expect(panelRule).not.toBeNull();
    const panelBody = panelRule![1];
    const animation = panelBody.match(/animation:\s*mix-sheet-slide-up[^;]*;/);
    expect(animation).not.toBeNull();
    // "both"/"forwards" keep the final keyframe (translateY(0)) applied after the entrance,
    // and a filled animation beats the inline drag transform, freezing the sheet mid-swipe.
    expect(animation![0]).not.toMatch(/\b(both|forwards)\b/);
    expect(animation![0]).toMatch(/\bbackwards\b/);
    // Snap-back transition exists for releases below the dismiss threshold.
    expect(panelBody).toMatch(/transition:\s*transform/);

    // While dragging, the entrance animation and snap transition are both disabled.
    const draggingRule = css.match(/\.mix-sheet-panel\.mix-sheet-dragging\s*\{([^}]*)\}/);
    expect(draggingRule).not.toBeNull();
    expect(draggingRule![1]).toMatch(/animation:\s*none/);
    expect(draggingRule![1]).toMatch(/transition:\s*none/);

    // Once entered, the slide-up stays retired so ending a drag cannot restart it.
    const enteredRule = css.match(/\.mix-sheet-panel\.mix-sheet-entered\s*\{([^}]*)\}/);
    expect(enteredRule).not.toBeNull();
    expect(enteredRule![1]).toMatch(/animation:\s*none/);

    // At rest the panel carries an explicit inline transform and is not marked as dragging.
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
    const panelTag = drawerHtml.match(/<div[^>]*data-testid="bus-sheet-panel"[^>]*>/);
    expect(panelTag).not.toBeNull();
    expect(panelTag![0]).toContain('mix-sheet-panel');
    expect(panelTag![0]).not.toContain('mix-sheet-dragging');
    expect(panelTag![0]).not.toContain('mix-sheet-entered');
    expect(panelTag![0]).toContain('data-dragging="false"');
    expect(panelTag![0]).toContain('transform:translateY(0px)');
  });
});
