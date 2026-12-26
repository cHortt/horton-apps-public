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
import { OptionsModal } from './components/OptionsModal';
import { QuickActionsPopup } from './components/QuickActionsPopup';
import {
  LiveFaderMixer,
  LiveFaderMixerView,
  MasterFaderStripView,
  computeNudgedMasterDb,
  faderPositionToSendDb,
  sendDbToFaderPosition,
} from './components/LiveFaderMixer';
import type { MixChatMessage, MixHistoryEntry } from './types';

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

    // 3. LiveFaderMixer renders 48 strips with Master fader hidden by default (toggleable via header Master dB button), and NO History button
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
    expect(fullMixerHtml).toContain('data-testid="master-toggle-button"');
    expect(fullMixerHtml).toContain('aria-expanded="false"');
    expect(fullMixerHtml).toContain('aria-pressed="false"');
    expect(fullMixerHtml).toContain('0.0 dB');
    expect(fullMixerHtml).not.toContain('aria-label="Bus 3 Master fader"');
    expect(fullMixerHtml).not.toContain('aria-label="Bus 3 Master level"');
    expect(fullMixerHtml).not.toContain('aria-label="Decrease master level"');
    expect(fullMixerHtml).not.toContain('aria-label="Increase master level"');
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
    expect(filteredMixerHtml).toContain('data-testid="master-toggle-button"');
    expect(filteredMixerHtml).not.toContain('aria-label="Bus 3 Master level"');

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

  it('toggles LiveFaderMixer Master fader open/closed from top-right Master dB button, adjusts bus-scoped gain with +3 dB ceiling and no undo log, and keeps safe-area insets', () => {
    const engine = new DemoMixEngine();
    const bus = engine.catalog.buses[2]; // Bus 3 Keys
    const meSet = new Set(['ch:15']);
    let masterOpen = false;

    const onDragMaster = (levelDb: number) => {
      engine.setMaster(3, { levelDb });
    };
    const onCommitMaster = async (levelDb: number) => {
      engine.setMaster(3, { levelDb });
    };

    const makeViewProps = () => ({
      bus,
      sources: engine.catalog.sources,
      visibleSources: engine.catalog.sources,
      snapshot: engine.getBusSnapshot(3),
      metersBySourceId: {},
      connectionStatus: 'demo' as const,
      effectiveMeSourceIds: ['ch:15'],
      meSet,
      hideUnusedChannels: false,
      masterOpen,
      onReturnToChat: () => {},
      onToggleMaster: () => {
        masterOpen = !masterOpen;
      },
      onScrollToMe: () => {},
      setStripElement: () => {},
      masterSliderRef: { current: null },
      onDragFader: () => {},
      onCommitFader: async () => {},
      onToggleSendOn: async () => {},
      onDragMaster,
      onCommitMaster,
    });

    // 1. Starts hidden by default so channel faders get full width
    const closedTree = LiveFaderMixerView(makeViewProps());
    const closedHtml = renderToStaticMarkup(<LiveFaderMixerView {...makeViewProps()} />);
    const toggleBtnClosed = findReactElement(
      closedTree,
      (el) => el.props['data-testid'] === 'master-toggle-button',
    );
    expect(toggleBtnClosed).not.toBeNull();
    expect(toggleBtnClosed?.props['aria-expanded']).toBe(false);
    expect(toggleBtnClosed?.props['aria-pressed']).toBe(false);
    expect(closedHtml).not.toContain('aria-label="Bus 3 Master fader"');
    expect(closedHtml).not.toContain('aria-label="Bus 3 Master level"');
    // Full-width fader bank respects left, right, and bottom insets while Master is hidden
    const closedMainMatch = closedHtml.match(/<main\b[^>]*>/);
    expect(closedMainMatch?.[0]).toContain('safe-area-inset-left');
    expect(closedMainMatch?.[0]).toContain('safe-area-inset-right');
    expect(closedMainMatch?.[0]).toContain('safe-area-inset-bottom');

    // 2. Tap top-right Master dB button -> Master fader toggles open
    (toggleBtnClosed!.props.onClick as () => void)();
    expect(masterOpen).toBe(true);

    const openTree = LiveFaderMixerView(makeViewProps());
    const openHtml = renderToStaticMarkup(<LiveFaderMixerView {...makeViewProps()} />);
    const toggleBtnOpen = findReactElement(
      openTree,
      (el) => el.props['data-testid'] === 'master-toggle-button',
    );
    expect(toggleBtnOpen?.props['aria-expanded']).toBe(true);
    expect(toggleBtnOpen?.props['aria-pressed']).toBe(true);
    expect(openHtml).toContain('aria-label="Bus 3 Master fader"');
    expect(openHtml).toContain('aria-label="Bus 3 Master level"');
    expect(openHtml).toContain('aria-label="Decrease master level"');
    expect(openHtml).toContain('aria-label="Increase master level"');
    expect(openHtml).toContain('MASTER');
    // When shown, Master fader dock respects bottom and right safe-area insets (while header/main keep top & left)
    const masterAsideMatch = openHtml.match(/<aside\b[^>]*>/);
    expect(masterAsideMatch?.[0]).toContain('safe-area-inset-bottom');
    expect(masterAsideMatch?.[0]).toContain('safe-area-inset-right');

    // 3. Adjust bus-scoped master gain via +1 dB / -1 dB controls (respects +3 dB ceiling, never logged to undo)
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

    // At +3 dB ear-safety ceiling, +1 dB button is disabled and helper clamps at +3 dB
    const incBtnAtMax = findReactElement(
      makeMasterStripTree(),
      (el) => el.props['aria-label'] === 'Increase master level',
    );
    expect(incBtnAtMax?.props.disabled).toBe(true);
    expect(computeNudgedMasterDb(3, 1)).toBe(MIX_EAR_SAFETY_MAX_DB);

    // Decrease master level by -1 dB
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

    // 4. Tap top-right Master dB button again -> Master fader toggles closed and header reflects updated dB
    (toggleBtnOpen!.props.onClick as () => void)();
    expect(masterOpen).toBe(false);

    const closedAgainHtml = renderToStaticMarkup(<LiveFaderMixerView {...makeViewProps()} />);
    expect(closedAgainHtml).toContain('aria-expanded="false"');
    expect(closedAgainHtml).toContain('aria-pressed="false"');
    expect(closedAgainHtml).toContain('+2.0 dB');
    expect(closedAgainHtml).not.toContain('aria-label="Bus 3 Master fader"');
    expect(closedAgainHtml).not.toContain('aria-label="Bus 3 Master level"');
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
