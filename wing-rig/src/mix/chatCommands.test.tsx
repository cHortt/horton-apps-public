import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CUSTOM_GROUP_COLOR,
  MAX_CUSTOM_GROUP_NAME_LENGTH,
  MixChatOrchestrator,
  pickDefaultGroupColor,
  translateCustomGroupMixCommand,
} from './chatCommands';
import {
  STORAGE_KEY_MIX_GROUPS,
  deleteCustomGroupForBus,
  readCustomGroupsByBus,
  upsertCustomGroupForBus,
  writeCustomGroupsByBus,
  type CustomGroupsByBus,
} from './customGroups';
import { createDemoSources, inferMeSourceIds } from './demoData';
import { DemoMixEngine } from './demoEngine';
import { MixAppShell } from './MixApp';
import {
  DEFAULT_MIX_PREFERENCES,
  STORAGE_KEY_MIX_PREFS,
  readMixPreferences,
  writeMixPreferences,
} from './preferences';
import { LocalRuleResolver } from './resolver';
import { MIX_EAR_SAFETY_MAX_DB, MIX_MAX_REQUEST_DELTA_DB } from './sandbox';
import type {
  MixActionResponse,
  MixChatMessage,
  MixCustomGroup,
  MixOrigin,
  MixPreferences,
  MixSourceInfo,
} from './types';
import type { MixSessionController } from './useMixSession';

function createMemoryLocalStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function createDemoChatHarness(initialBus = 3) {
  const engine = new DemoMixEngine();
  const orchestrator = new MixChatOrchestrator();
  let busIndex = initialBus;
  let prefs: MixPreferences = {
    ...DEFAULT_MIX_PREFERENCES,
    selectedBusIndex: initialBus,
    meMappingByBus: {},
  };
  let groupsByBus: CustomGroupsByBus = {};

  const sendMixChatSpy = vi.fn(
    async (params: {
      busIndex: number;
      text: string;
      meSourceIds: string[];
      stepSizeDb: number;
      origin: MixOrigin;
    }): Promise<MixActionResponse> => {
      return engine.handleChat(params.busIndex, {
        text: params.text,
        meSourceIds: params.meSourceIds,
        stepSizeDb: params.stepSizeDb,
        origin: params.origin,
      });
    },
  );

  const undoConsoleSpy = vi.fn(
    async (b: number, rollbackId: string): Promise<MixActionResponse> => {
      return engine.undo(b, rollbackId);
    },
  );

  const getInferred = (b = busIndex) => {
    const bus = engine.catalog.buses.find((item) => item.busIndex === b);
    return inferMeSourceIds(bus?.name ?? '', engine.catalog.sources);
  };

  const makeCtx = () => ({
    busIndex,
    sources: engine.catalog.sources,
    prefs,
    groupsByBus,
    inferredMeSourceIds: getInferred(busIndex),
    setPrefs: (next: MixPreferences) => {
      prefs = next;
      writeMixPreferences(next);
    },
    setGroupsByBus: (next: CustomGroupsByBus) => {
      groupsByBus = next;
      writeCustomGroupsByBus(next);
    },
    sendMixChat: sendMixChatSpy,
    undoConsole: undoConsoleSpy,
  });

  return {
    engine,
    orchestrator,
    sendMixChatSpy,
    undoConsoleSpy,
    get busIndex() {
      return busIndex;
    },
    setBus(nextBus: number) {
      busIndex = nextBus;
      prefs = { ...prefs, selectedBusIndex: nextBus };
    },
    get prefs() {
      return prefs;
    },
    setPrefsManual(next: MixPreferences) {
      prefs = next;
      writeMixPreferences(next);
    },
    get groupsByBus() {
      return groupsByBus;
    },
    get groups() {
      return groupsByBus[busIndex] ?? [];
    },
    saveGroupManual(group: MixCustomGroup) {
      groupsByBus = upsertCustomGroupForBus(groupsByBus, busIndex, group);
      writeCustomGroupsByBus(groupsByBus);
    },
    deleteGroupManual(groupId: string) {
      groupsByBus = deleteCustomGroupForBus(groupsByBus, busIndex, groupId);
      writeCustomGroupsByBus(groupsByBus);
    },
    get effectiveMeSourceIds() {
      const explicit = prefs.meMappingByBus[busIndex];
      return explicit && explicit.length > 0 ? explicit : getInferred(busIndex);
    },
    get snapshot() {
      return engine.getBusSnapshot(busIndex);
    },
    async chat(text: string, origin: MixOrigin = 'chat') {
      return orchestrator.executePrompt(text, origin, makeCtx());
    },
    async undo(rollbackId: string) {
      return orchestrator.executeUndo(rollbackId, makeCtx());
    },
  };
}

describe('/mix chat commands for Me channel and custom groups (Demo Mode & Core)', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    if (originalLocalStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
    }
  });

  it('sets the Me channel with multiple phrasings, updates "more me" immediately, preserves numeric level commands, and supports Undo', async () => {
    const storage = createMemoryLocalStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    (globalThis as { localStorage?: unknown }).localStorage = storage;

    const h = createDemoChatHarness(3); // Bus 3 = Keys (inferred ch:15)
    expect(h.effectiveMeSourceIds).toEqual(['ch:15']);
    expect(h.prefs.meMappingByBus[3]).toBeUndefined();

    // 1. Set Me to Lead Vocal and Keys
    const setRes = await h.chat('set me to Lead Vocal and Keys');
    expect(setRes.kind).toBe('local_message');
    if (setRes.kind !== 'local_message') throw new Error('expected local_message');
    expect(setRes.message.error).toBeFalsy();
    expect(setRes.message.canUndo).toBe(true);
    expect(setRes.message.rollbackId).toBeTruthy();
    expect(setRes.message.text).toContain('Lead Vocal');
    expect(setRes.message.text).toContain('Keys L/R');
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:19', 'ch:15']);
    expect(h.sendMixChatSpy).toHaveBeenCalledTimes(0);

    // Persisted to wing-rig:mix:prefs:v1
    const persistedPrefs = readMixPreferences();
    expect(persistedPrefs.meMappingByBus[3]).toEqual(['ch:19', 'ch:15']);

    // Subsequent "more me" immediately adjusts Lead Vocal and Keys L/R
    const leadBefore = h.snapshot.sends['ch:19'].levelDb;
    const keysBefore = h.snapshot.sends['ch:15'].levelDb;
    const moreMeRes = await h.chat('more me');
    expect(moreMeRes.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:19'].levelDb).toBeCloseTo(leadBefore + 2, 1);
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keysBefore + 2, 1);

    // Quick Action "Less Me (-2 dB)" also uses the new mapping
    const quickRes = await h.chat('Less Me (-2 dB)', 'quick-action');
    expect(quickRes.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:19'].levelDb).toBeCloseTo(leadBefore, 1);
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keysBefore, 1);

    // Numeric level command "set me to -6 dB" stays a mix change (not a Me-channel setting change)
    const numericRes = await h.chat('set me to -6 dB');
    expect(numericRes.kind).toBe('console_response');
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:19', 'ch:15']);

    // Other natural phrasings: "set the me channel to ...", "set my me channel to ...", "change me to ..."
    const r2 = await h.chat('set the me channel to Acoustic Gtr');
    expect(r2.kind).toBe('local_message');
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:10']);

    const r3 = await h.chat('set my me channel to Bass, Click, and Guide');
    expect(r3.kind).toBe('local_message');
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:9', 'ch:27', 'ch:28']);

    const r4 = await h.chat('change me to BGV 1 & BGV 2');
    expect(r4.kind).toBe('local_message');
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:20', 'ch:21']);

    // No-op setting Me to the exact same channels shows no Undo button
    const noop = await h.chat('set me to BGV 1 and BGV 2');
    expect(noop.kind).toBe('local_message');
    if (noop.kind === 'local_message') {
      expect(noop.message.rollbackId).toBeUndefined();
      expect(noop.message.canUndo).toBeFalsy();
    }

    // Undo chain back to inferred automatic mapping (with zero console calls)
    const callsBeforeUndo = h.sendMixChatSpy.mock.calls.length + h.undoConsoleSpy.mock.calls.length;
    if (r4.kind === 'local_message' && r4.message.rollbackId) {
      const u4 = await h.undo(r4.message.rollbackId);
      expect(u4.kind).toBe('local_undone');
      expect(h.prefs.meMappingByBus[3]).toEqual(['ch:9', 'ch:27', 'ch:28']);
      // Single-use Undo
      const u4Again = await h.undo(r4.message.rollbackId);
      expect(u4Again.kind).toBe('local_undo_error');
      if (u4Again.kind === 'local_undo_error') {
        expect(u4Again.code).toBe('ALREADY_UNDONE');
      }
    }
    if (r3.kind === 'local_message' && r3.message.rollbackId) {
      await h.undo(r3.message.rollbackId);
      expect(h.prefs.meMappingByBus[3]).toEqual(['ch:10']);
    }
    if (r2.kind === 'local_message' && r2.message.rollbackId) {
      await h.undo(r2.message.rollbackId);
      expect(h.prefs.meMappingByBus[3]).toEqual(['ch:19', 'ch:15']);
    }
    // Undoing the very first explicit Me setting restores automatic/inferred mapping
    const u1 = await h.undo(setRes.message.rollbackId!);
    expect(u1.kind).toBe('local_undone');
    expect(h.prefs.meMappingByBus[3]).toBeUndefined();
    expect(h.effectiveMeSourceIds).toEqual(['ch:15']);
    expect(h.sendMixChatSpy.mock.calls.length + h.undoConsoleSpy.mock.calls.length).toBe(
      callsBeforeUndo,
    );
  });

  it('handles Me ambiguity with clarification chips (single and Both) and rejects unknown channels cleanly', async () => {
    const h = createDemoChatHarness(3);

    // Ambiguous singular phrase: "set me to electric guitar"
    const ambig = await h.chat('set me to electric guitar');
    expect(ambig.kind).toBe('local_message');
    if (ambig.kind !== 'local_message') throw new Error('expected local_message');
    expect(ambig.message.rollbackId).toBeUndefined();
    expect(ambig.message.clarification).toBeDefined();
    expect(h.prefs.meMappingByBus[3]).toBeUndefined();

    const labels = ambig.message.clarification!.options.map((o) => o.label);
    expect(labels).toContain('Electric Gtr 1');
    expect(labels).toContain('Electric Gtr 2');
    expect(labels).toContain('Both');

    // Tapping "Both" completes the original command
    const bothOpt = ambig.message.clarification!.options.find((o) => o.label === 'Both')!;
    const resolvedBoth = await h.chat(bothOpt.resolvedPrompt);
    expect(resolvedBoth.kind).toBe('local_message');
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:11', 'ch:12']);

    // Multi-item partial ambiguity: "set me to Lead Vocal and electric guitar"
    const ambig2 = await h.chat('set me to Lead Vocal and electric guitar');
    expect(ambig2.kind).toBe('local_message');
    if (ambig2.kind !== 'local_message' || !ambig2.message.clarification) {
      throw new Error('expected clarification');
    }
    const eg2Opt = ambig2.message.clarification.options.find(
      (o) => o.label === 'Electric Gtr 2',
    )!;
    const resolvedSingle = await h.chat(eg2Opt.resolvedPrompt);
    expect(resolvedSingle.kind).toBe('local_message');
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:19', 'ch:12']);

    // Unknown channel changes nothing and names the missing channel
    const unknown = await h.chat('set me to Lead Vocal and Kazoo');
    expect(unknown.kind).toBe('local_message');
    if (unknown.kind === 'local_message') {
      expect(unknown.message.error).toBe(true);
      expect(unknown.message.text).toContain('Kazoo');
      expect(unknown.message.rollbackId).toBeUndefined();
    }
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:19', 'ch:12']);
    expect(h.sendMixChatSpy).toHaveBeenCalledTimes(0);
  });

  it('creates custom groups from categories and lists with color selection, 32-char limit, duplicate protection, and Undo', async () => {
    const storage = createMemoryLocalStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    (globalThis as { localStorage?: unknown }).localStorage = storage;

    const h = createDemoChatHarness(3);

    // Category-based: "create a group for the drums"
    const drumsRes = await h.chat('create a group for the drums');
    expect(drumsRes.kind).toBe('local_message');
    if (drumsRes.kind !== 'local_message') throw new Error('expected local_message');
    expect(drumsRes.message.canUndo).toBe(true);
    expect(drumsRes.message.rollbackId).toBeTruthy();

    const drums = h.groups.find((g) => g.name === 'Drums');
    expect(drums).toBeDefined();
    // Includes live drums (Kick, Snare, Hi-Hat, Rack Tom, Floor Tom, Overhead L/R, Drum Room), excludes Tracks Drums & unused channels
    expect(drums!.sourceIds).toEqual([
      'ch:1',
      'ch:2',
      'ch:3',
      'ch:4',
      'ch:5',
      'ch:6',
      'ch:8',
    ]);
    expect(drums!.col).toBe(9);
    for (const chName of ['Kick', 'Snare', 'Hi-Hat', 'Rack Tom', 'Floor Tom', 'Overhead L/R', 'Drum Room']) {
      expect(drumsRes.message.text).toContain(chName);
    }

    // Duplicate name (case-insensitive) is rejected without overwriting
    const dupRes = await h.chat('make a drums group');
    expect(dupRes.kind).toBe('local_message');
    if (dupRes.kind === 'local_message') {
      expect(dupRes.message.error).toBe(true);
      expect(dupRes.message.text.toLowerCase()).toContain('already exists');
      expect(dupRes.message.rollbackId).toBeUndefined();
    }
    expect(h.groups).toHaveLength(1);

    // Category-based: "create a group with all the vocals"
    const vocalsRes = await h.chat('create a group with all the vocals');
    expect(vocalsRes.kind).toBe('local_message');
    const vocals = h.groups.find((g) => g.name === 'Vocals');
    expect(vocals).toBeDefined();
    expect(vocals!.sourceIds).toEqual(['ch:19', 'ch:20', 'ch:21', 'ch:22', 'ch:23', 'ch:24']);
    expect(vocals!.col).toBe(11);

    // Named list with commas, "and", "&", "plus"
    const rhythmRes = await h.chat('create a group named Rhythm with Bass, Kick, and Snare');
    expect(rhythmRes.kind).toBe('local_message');
    const rhythm = h.groups.find((g) => g.name === 'Rhythm');
    expect(rhythm).toBeDefined();
    expect(rhythm!.sourceIds).toEqual(['ch:9', 'ch:1', 'ch:2']);
    expect(rhythm!.col).toBe(9);

    const plusRes = await h.chat('make a group called Harmony with BGV 1 & BGV 2 plus BGV 3');
    expect(plusRes.kind).toBe('local_message');
    const harmony = h.groups.find((g) => g.name === 'Harmony');
    expect(harmony).toBeDefined();
    expect(harmony!.sourceIds).toEqual(['ch:20', 'ch:21', 'ch:22']);

    // Unnamed list derives readable name ("Bass & Click") and falls back to valid color 1..12
    const bassClickRes = await h.chat('create a group with Bass and Click');
    expect(bassClickRes.kind).toBe('local_message');
    const bassClick = h.groups.find((g) => g.name === 'Bass & Click');
    expect(bassClick).toBeDefined();
    expect(bassClick!.sourceIds).toEqual(['ch:9', 'ch:27']);
    // Bass is col 14 (>12), Click is col 7 (valid 1..12)
    expect(bassClick!.col).toBe(7);

    // Fallback to default color 4 when no member has a valid color in 1..12 (Bass=14, Guide=16)
    expect(pickDefaultGroupColor(['ch:9', 'ch:28'], createDemoSources())).toBe(
      DEFAULT_CUSTOM_GROUP_COLOR,
    );

    // 32-character name limit enforced
    const longName = 'A Very Long Custom Worship Band Mix Group Name Beyond Limit';
    const longRes = await h.chat(`create a group called "${longName}" with Kick and Snare`);
    expect(longRes.kind).toBe('local_message');
    const longGroup = h.groups.find((g) => g.name.startsWith('A Very Long'));
    expect(longGroup).toBeDefined();
    expect(longGroup!.name.length).toBeLessThanOrEqual(MAX_CUSTOM_GROUP_NAME_LENGTH);

    // Unknown channel rejected with no state mutation
    const countBefore = h.groups.length;
    const unknownRes = await h.chat('create a group called Bad with Bass and Theremin');
    expect(unknownRes.kind).toBe('local_message');
    if (unknownRes.kind === 'local_message') {
      expect(unknownRes.message.error).toBe(true);
      expect(unknownRes.message.text).toContain('Theremin');
      expect(unknownRes.message.rollbackId).toBeUndefined();
    }
    expect(h.groups).toHaveLength(countBefore);

    // Persisted under wing-rig:mix:groups:v1
    expect(readCustomGroupsByBus()[3]?.map((g) => g.name)).toEqual(h.groups.map((g) => g.name));

    // Undo creation removes only that group
    if (rhythmRes.kind === 'local_message' && rhythmRes.message.rollbackId) {
      const undoRhythm = await h.undo(rhythmRes.message.rollbackId);
      expect(undoRhythm.kind).toBe('local_undone');
      expect(h.groups.find((g) => g.name === 'Rhythm')).toBeUndefined();
      expect(h.groups.find((g) => g.name === 'Drums')).toBeDefined();
      expect(h.groups.find((g) => g.name === 'Vocals')).toBeDefined();
    }
    expect(h.sendMixChatSpy).toHaveBeenCalledTimes(0);
  });

  it('edits (add/remove/rename) and deletes custom groups with min-1 protection, exact Undo position restoration, and zero console writes', async () => {
    const h = createDemoChatHarness(3);

    await h.chat('make a drums group');
    await h.chat('make a group called Vocals with BGV 1 and BGV 2');
    await h.chat('make a group called Solo with Lead Vocal');
    expect(h.groups.map((g) => g.name)).toEqual(['Drums', 'Vocals', 'Solo']);

    // Add single member and deduplicate
    const addPerc = await h.chat('add Percussion to Drums');
    expect(addPerc.kind).toBe('local_message');
    expect(h.groups[0].sourceIds).toContain('ch:7');

    // Re-adding Percussion is a no-op with no Undo
    const addDup = await h.chat('add Percussion to Drums');
    expect(addDup.kind).toBe('local_message');
    if (addDup.kind === 'local_message') {
      expect(addDup.message.rollbackId).toBeUndefined();
    }

    // Add multiple members with "the ... group"
    const addTwo = await h.chat('add Click and Guide to the Drums group');
    expect(addTwo.kind).toBe('local_message');
    expect(h.groups[0].sourceIds).toContain('ch:27');
    expect(h.groups[0].sourceIds).toContain('ch:28');

    // Add category ("add BGVs to Vocals") deduplicates BGV 1 & BGV 2 and adds BGV 3
    const addBgvs = await h.chat('add BGVs to Vocals');
    expect(addBgvs.kind).toBe('local_message');
    expect(h.groups[1].sourceIds).toEqual(['ch:20', 'ch:21', 'ch:22']);

    // Remove members (individual and category)
    const remTwo = await h.chat('remove Click and Guide from the Drums group');
    expect(remTwo.kind).toBe('local_message');
    expect(h.groups[0].sourceIds).not.toContain('ch:27');
    expect(h.groups[0].sourceIds).not.toContain('ch:28');

    const remToms = await h.chat('remove toms from Drums');
    expect(remToms.kind).toBe('local_message');
    expect(h.groups[0].sourceIds).not.toContain('ch:4');
    expect(h.groups[0].sourceIds).not.toContain('ch:5');

    // Undo removing toms restores Rack Tom & Floor Tom
    if (remToms.kind === 'local_message' && remToms.message.rollbackId) {
      const uToms = await h.undo(remToms.message.rollbackId);
      expect(uToms.kind).toBe('local_undone');
      expect(h.groups[0].sourceIds).toContain('ch:4');
      expect(h.groups[0].sourceIds).toContain('ch:5');
    }

    // Minimum-1-member protection: removing the last member is rejected and suggests deleting
    const emptyErr = await h.chat('remove Lead Vocal from Solo');
    expect(emptyErr.kind).toBe('local_message');
    if (emptyErr.kind === 'local_message') {
      expect(emptyErr.message.error).toBe(true);
      expect(emptyErr.message.text.toLowerCase()).toContain('delete');
      expect(emptyErr.message.rollbackId).toBeUndefined();
    }
    expect(h.groups[2].sourceIds).toEqual(['ch:19']);

    // Rename group (and duplicate protection)
    const renameDup = await h.chat('rename Drums to Vocals');
    expect(renameDup.kind).toBe('local_message');
    if (renameDup.kind === 'local_message') {
      expect(renameDup.message.error).toBe(true);
      expect(renameDup.message.rollbackId).toBeUndefined();
    }

    const renameRes = await h.chat('rename the Drums group to Rhythm');
    expect(renameRes.kind).toBe('local_message');
    expect(h.groups[0].name).toBe('Rhythm');

    if (renameRes.kind === 'local_message' && renameRes.message.rollbackId) {
      const undoRename = await h.undo(renameRes.message.rollbackId);
      expect(undoRename.kind).toBe('local_undone');
      expect(h.groups[0].name).toBe('Drums');
    }

    // Delete middle group ("Vocals") — send levels stay untouched, Undo restores exact id, name, col, members, and position!
    const snapBeforeDelete = structuredClone(h.snapshot.sends);
    const originalVocals = structuredClone(h.groups[1]);

    const delRes = await h.chat('delete the Vocals group');
    expect(delRes.kind).toBe('local_message');
    expect(h.groups.map((g) => g.name)).toEqual(['Drums', 'Solo']);
    expect(h.snapshot.sends).toEqual(snapBeforeDelete);

    if (delRes.kind === 'local_message' && delRes.message.rollbackId) {
      const undoDel = await h.undo(delRes.message.rollbackId);
      expect(undoDel.kind).toBe('local_undone');
      expect(h.groups.map((g) => g.name)).toEqual(['Drums', 'Vocals', 'Solo']);
      expect(h.groups[1]).toEqual(originalVocals);
    }

    // Also test "delete group ..." and "remove the ... group" phrasings
    const del2 = await h.chat('delete group Solo');
    expect(del2.kind).toBe('local_message');
    expect(h.groups.map((g) => g.name)).toEqual(['Drums', 'Vocals']);

    const del3 = await h.chat('remove the Drums group');
    expect(del3.kind).toBe('local_message');
    expect(h.groups.map((g) => g.name)).toEqual(['Vocals']);

    // Zero console writes throughout all app-setting operations
    expect(h.sendMixChatSpy).toHaveBeenCalledTimes(0);
    expect(h.undoConsoleSpy).toHaveBeenCalledTimes(0);
  });

  it('adjusts custom groups by name (delta, qualitative, explicit dB, mute/unmute, absolute, compound, names with "and"/numbers, precedence, safety limits) with one Undo', async () => {
    const h = createDemoChatHarness(3);

    // Create custom "Drums" with ONLY Kick and Snare to verify custom-group precedence over built-in drums alias
    await h.chat('create a group called Drums with Kick and Snare');
    await h.chat('create a group called "Bass and Click" with Bass and Click');
    await h.chat('create a group called "Band 2" with Acoustic Gtr and Synth Pad');

    const kick0 = h.snapshot.sends['ch:1'].levelDb;
    const snare0 = h.snapshot.sends['ch:2'].levelDb;
    const hat0 = h.snapshot.sends['ch:3'].levelDb;

    // 1. "less Drums" adjusts ONLY Kick and Snare (-2 dB), NOT Hi-Hat, in one undoable change
    const lessRes = await h.chat('less Drums');
    expect(lessRes.kind).toBe('console_response');
    if (lessRes.kind !== 'console_response') throw new Error('expected console_response');
    expect(lessRes.response.ok).toBe(true);
    expect(lessRes.response.historyEntry?.changes).toHaveLength(2);
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kick0 - 2, 1);
    expect(h.snapshot.sends['ch:2'].levelDb).toBeCloseTo(snare0 - 2, 1);
    expect(h.snapshot.sends['ch:3'].levelDb).toBeCloseTo(hat0, 1);

    // One Undo reverts both Kick and Snare
    const undoLess = await h.undo(lessRes.response.historyEntry!.rollbackId);
    expect(undoLess.kind).toBe('console_undo_response');
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kick0, 1);
    expect(h.snapshot.sends['ch:2'].levelDb).toBeCloseTo(snare0, 1);

    // 2. Qualitative step ("a little less the Drums group" -> -1 dB) & explicit dB ("Drums -3 dB")
    await h.chat('a little less the Drums group');
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kick0 - 1, 1);
    expect(h.snapshot.sends['ch:2'].levelDb).toBeCloseTo(snare0 - 1, 1);

    await h.chat('Drums -3 dB');
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kick0 - 4, 1);
    expect(h.snapshot.sends['ch:2'].levelDb).toBeCloseTo(snare0 - 4, 1);

    // 3. Mute & unmute custom group
    const muteRes = await h.chat('mute Drums');
    expect(muteRes.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:1'].on).toBe(false);
    expect(h.snapshot.sends['ch:2'].on).toBe(false);

    const unmuteRes = await h.chat('unmute the Drums group');
    expect(unmuteRes.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:1'].on).toBe(true);
    expect(h.snapshot.sends['ch:2'].on).toBe(true);

    // 4. Absolute level + ±6 dB per-request cap + +3 dB ear-safety ceiling
    const capRes = await h.chat('Drums +12 dB');
    expect(capRes.kind).toBe('console_response');
    if (capRes.kind === 'console_response') {
      expect(capRes.response.resolveResult?.status).toBe('resolved');
      if (capRes.response.resolveResult?.status === 'resolved') {
        expect(capRes.response.resolveResult.notes?.some((n) => n.includes(`±${MIX_MAX_REQUEST_DELTA_DB}`))).toBe(true);
      }
    }
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kick0 - 4 + MIX_MAX_REQUEST_DELTA_DB, 1);

    // Push above +3 dB ceiling -> clamped to +3 dB
    await h.chat('set Drums to +9 dB');
    await h.chat('set Drums to +9 dB');
    expect(h.snapshot.sends['ch:1'].levelDb).toBeLessThanOrEqual(MIX_EAR_SAFETY_MAX_DB);
    expect(h.snapshot.sends['ch:2'].levelDb).toBeLessThanOrEqual(MIX_EAR_SAFETY_MAX_DB);

    // 5. Compound request: "less Drums and more piano"
    const kickPreComp = h.snapshot.sends['ch:1'].levelDb;
    const snarePreComp = h.snapshot.sends['ch:2'].levelDb;
    const keysPreComp = h.snapshot.sends['ch:15'].levelDb;
    const compRes = await h.chat('less Drums and more piano');
    expect(compRes.kind).toBe('console_response');
    if (compRes.kind !== 'console_response') throw new Error('expected console_response');
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kickPreComp - 2, 1);
    expect(h.snapshot.sends['ch:2'].levelDb).toBeCloseTo(snarePreComp - 2, 1);
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keysPreComp + 2, 1);
    // One Undo reverts all 3 channels
    await h.undo(compRes.response.historyEntry!.rollbackId);
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kickPreComp, 1);
    expect(h.snapshot.sends['ch:2'].levelDb).toBeCloseTo(snarePreComp, 1);
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keysPreComp, 1);

    // 6. Group name containing "and" ("Bass and Click") & compound with another channel
    const bass0 = h.snapshot.sends['ch:9'].levelDb;
    const click0 = h.snapshot.sends['ch:27'].levelDb;
    const andRes = await h.chat('less Bass and Click and more piano');
    expect(andRes.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:9'].levelDb).toBeCloseTo(bass0 - 2, 1);
    expect(h.snapshot.sends['ch:27'].levelDb).toBeCloseTo(click0 - 2, 1);
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keysPreComp + 2, 1);

    // 7. Group name containing number ("Band 2") — "more Band 2" and "Band 2 -3 dB"
    const ac0 = h.snapshot.sends['ch:10'].levelDb;
    const syn0 = h.snapshot.sends['ch:16'].levelDb;
    await h.chat('more Band 2');
    expect(h.snapshot.sends['ch:10'].levelDb).toBeCloseTo(ac0 + 2, 1);
    expect(h.snapshot.sends['ch:16'].levelDb).toBeCloseTo(syn0 + 2, 1);
    await h.chat('Band 2 -3 dB');
    expect(h.snapshot.sends['ch:10'].levelDb).toBeCloseTo(ac0 - 1, 1);
    expect(h.snapshot.sends['ch:16'].levelDb).toBeCloseTo(syn0 - 1, 1);

    // 8. "me" / "myself" always refers to Me mapping even if a group is named "Me"
    await h.chat('create a group called Me with Kick and Snare');
    const keysBeforeMe = h.snapshot.sends['ch:15'].levelDb;
    const kickBeforeMe = h.snapshot.sends['ch:1'].levelDb;
    await h.chat('less me');
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keysBeforeMe - 2, 1);
    expect(h.snapshot.sends['ch:1'].levelDb).toBeCloseTo(kickBeforeMe, 1);

    // 9. Two equally matching custom groups trigger clarification chips that complete the adjustment
    await h.chat('create a group called "Vocal Lead" with Lead Vocal');
    await h.chat('create a group called "Vocal BGV" with BGV 1 and BGV 2');
    const ambigGroup = await h.chat('less vocal');
    expect(ambigGroup.kind).toBe('local_message');
    if (ambigGroup.kind !== 'local_message' || !ambigGroup.message.clarification) {
      throw new Error('expected group clarification');
    }
    expect(ambigGroup.message.clarification.options.map((o) => o.label)).toEqual([
      'Vocal Lead',
      'Vocal BGV',
    ]);
    const bgv1Before = h.snapshot.sends['ch:20'].levelDb;
    const bgv2Before = h.snapshot.sends['ch:21'].levelDb;
    const picked = await h.chat(ambigGroup.message.clarification.options[1].resolvedPrompt);
    expect(picked.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:20'].levelDb).toBeCloseTo(bgv1Before - 2, 1);
    expect(h.snapshot.sends['ch:21'].levelDb).toBeCloseTo(bgv2Before - 2, 1);
  });

  it('protects Undo against newer chat/manual UI conflicts, prioritizes typed "undo" for local changes, and isolates buses', async () => {
    const h = createDemoChatHarness(3);

    // 1. Typed "undo" immediately after a local change undoes the local change rather than an earlier console change
    const bass0 = h.snapshot.sends['ch:9'].levelDb;
    await h.chat('less bass');
    expect(h.snapshot.sends['ch:9'].levelDb).toBeCloseTo(bass0 - 2, 1);

    await h.chat('make a drums group');
    expect(h.groups.map((g) => g.name)).toEqual(['Drums']);

    // First typed "undo" undoes "Drums" locally without touching Bass or calling undoConsole
    const undoCallsBefore = h.undoConsoleSpy.mock.calls.length;
    const typedUndo1 = await h.chat('undo');
    expect(typedUndo1.kind).toBe('local_undone');
    expect(h.groups).toHaveLength(0);
    expect(h.snapshot.sends['ch:9'].levelDb).toBeCloseTo(bass0 - 2, 1);
    expect(h.undoConsoleSpy).toHaveBeenCalledTimes(undoCallsBefore);

    // Second typed "undo" falls through to console and reverts "less bass"
    const typedUndo2 = await h.chat('undo');
    expect(typedUndo2.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:9'].levelDb).toBeCloseTo(bass0, 1);

    // 2. Conflict safety: Me changed again via manual UI -> earlier chat Undo refuses to overwrite
    const setMe1 = await h.chat('set me to Lead Vocal');
    expect(setMe1.kind).toBe('local_message');
    if (setMe1.kind !== 'local_message' || !setMe1.message.rollbackId) {
      throw new Error('expected rollbackId');
    }
    // Simulate manual edit in Options modal
    h.setPrefsManual({
      ...h.prefs,
      meMappingByBus: { ...h.prefs.meMappingByBus, 3: ['ch:10'] },
    });
    const conflictMe = await h.undo(setMe1.message.rollbackId);
    expect(conflictMe.kind).toBe('local_undo_error');
    if (conflictMe.kind === 'local_undo_error') {
      expect(conflictMe.code).toBe('CONFLICT');
    }
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:10']);

    // 3. Conflict safety: group created then edited via manual UI -> Undo create refuses to delete newer edit
    const createG = await h.chat('create a group called Kit with Kick and Snare');
    if (createG.kind !== 'local_message' || !createG.message.rollbackId) {
      throw new Error('expected rollbackId');
    }
    const createdKit = h.groups.find((g) => g.name === 'Kit')!;
    h.saveGroupManual({ ...createdKit, sourceIds: ['ch:1', 'ch:2', 'ch:3'] });
    const conflictGroup = await h.undo(createG.message.rollbackId);
    expect(conflictGroup.kind).toBe('local_undo_error');
    if (conflictGroup.kind === 'local_undo_error') {
      expect(conflictGroup.code).toBe('CONFLICT');
    }
    expect(h.groups.find((g) => g.id === createdKit.id)?.sourceIds).toEqual([
      'ch:1',
      'ch:2',
      'ch:3',
    ]);

    // 4. Conflict safety: chat edit after chat edit -> must undo newer change first, then earlier succeeds
    const addG = await h.chat('add Percussion to Kit');
    const renameG = await h.chat('rename Kit to Drums');
    if (
      addG.kind !== 'local_message' ||
      !addG.message.rollbackId ||
      renameG.kind !== 'local_message' ||
      !renameG.message.rollbackId
    ) {
      throw new Error('expected rollbackIds');
    }
    const blockedEarly = await h.undo(addG.message.rollbackId);
    expect(blockedEarly.kind).toBe('local_undo_error');
    if (blockedEarly.kind === 'local_undo_error') {
      expect(blockedEarly.code).toBe('CONFLICT');
    }
    // Undo newer rename first -> now earlier add Undo succeeds!
    expect((await h.undo(renameG.message.rollbackId)).kind).toBe('local_undone');
    expect((await h.undo(addG.message.rollbackId)).kind).toBe('local_undone');
    expect(h.groups.find((g) => g.id === createdKit.id)?.name).toBe('Kit');
    expect(h.groups.find((g) => g.id === createdKit.id)?.sourceIds).toEqual([
      'ch:1',
      'ch:2',
      'ch:3',
    ]);

    // 5. Per-bus isolation (Bus 3 vs Bus 5)
    h.setBus(5);
    expect(h.groups).toEqual([]);
    expect(h.prefs.meMappingByBus[5]).toBeUndefined();
    await h.chat('set me to Bass');
    await h.chat('create a group called LowEnd with Kick and Bass');
    expect(h.prefs.meMappingByBus[5]).toEqual(['ch:9']);
    expect(h.groups.map((g) => g.name)).toEqual(['LowEnd']);

    // Bus 3 remains completely untouched
    h.setBus(3);
    expect(h.prefs.meMappingByBus[3]).toEqual(['ch:10']);
    expect(h.groups.map((g) => g.name)).toEqual(['Kit']);
  });

  it('produces older-bridge-compatible explicit mix_chat requests, preserves existing commands, and renders inline Undo in MixAppShell', async () => {
    const h = createDemoChatHarness(3);
    const sources = h.engine.catalog.sources;

    // Older-bridge compatibility: translated group adjustment uses only standard explicit channel clauses
    const translated = translateCustomGroupMixCommand('less Drums and more piano', {
      busIndex: 3,
      sources,
      groupsByBus: {
        3: [{ id: 'grp-1', name: 'Drums', col: 9, sourceIds: ['ch:1', 'ch:2', 'aux:1'] }],
      },
      stepSizeDb: 2,
      origin: 'chat',
    });
    expect(translated).toEqual({
      kind: 'translated_mix',
      translatedText: 'ch 1 -2 dB, ch 2 -2 dB, aux 1 -2 dB, more piano',
    });

    // Regressions for existing commands (with no matching custom group)
    const keys0 = h.snapshot.sends['ch:15'].levelDb;
    await h.chat('a little more piano');
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keys0 + 1, 1);

    await h.chat('give me more piano');
    expect(h.snapshot.sends['ch:15'].levelDb).toBeCloseTo(keys0 + 3, 1);

    const click0 = h.snapshot.sends['ch:27'].on;
    await h.chat('mute click');
    expect(h.snapshot.sends['ch:27'].on).toBe(false);
    expect(click0).toBe(true);

    const ambigGuitar = await h.chat('more guitar');
    expect(ambigGuitar.kind).toBe('console_response');
    if (ambigGuitar.kind === 'console_response') {
      expect(ambigGuitar.response.resolveResult?.status).toBe('ambiguous');
    }

    const resetRes = await h.chat('reset');
    expect(resetRes.kind).toBe('console_response');
    expect(h.snapshot.sends['ch:27'].on).toBe(true);

    // UI check: MixAppShell renders the same inline Undo & Undone states for local app-setting messages
    const activeMsg: MixChatMessage = {
      id: 'con-local-1',
      role: 'console',
      timestamp: new Date().toISOString(),
      busIndex: 3,
      text: 'Created group "Drums" on Bus 3 with Kick and Snare.',
      rollbackId: 'local-rb-1',
      canUndo: true,
      undone: false,
    };
    const undoneMsg: MixChatMessage = {
      ...activeMsg,
      id: 'con-local-2',
      rollbackId: 'local-rb-2',
      undone: true,
    };

    const mockSession: MixSessionController = {
      isDemoMode: true,
      demoReason: 'Demo Mode',
      connectionStatus: 'demo',
      latencyMs: null,
      catalog: h.engine.catalog,
      activeBus: h.engine.catalog.buses[2],
      activeBusIndex: 3,
      snapshot: h.snapshot,
      history: [],
      messages: [activeMsg, undoneMsg],
      metersBySourceId: {},
      prefs: h.prefs,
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
    };

    const html = renderToStaticMarkup(<MixAppShell session={mockSession} />);
    expect(html).toContain('data-rollback-id="local-rb-1"');
    expect(html).toContain('>Undo<');
    expect(html).toContain('data-rollback-id="local-rb-2"');
    expect(html).toContain('>Undone<');

    // Verify storage key prefixes remain isolated under wing-rig:
    expect(STORAGE_KEY_MIX_PREFS).toBe('wing-rig:mix:prefs:v1');
    expect(STORAGE_KEY_MIX_GROUPS).toBe('wing-rig:mix:groups:v1');
  });

  it('preserves LocalRuleResolver single-token priority over alias categories for existing mix commands ("less vocal", "less ambient", "less piano")', async () => {
    const h = createDemoChatHarness(3);

    // Demo "less vocal" resolves directly to the single token match Lead Vocal (ch:19) without ambiguity
    const leadBefore = h.snapshot.sends['ch:19'].levelDb;
    const vocalRes = await h.chat('less vocal');
    expect(vocalRes.kind).toBe('console_response');
    if (vocalRes.kind !== 'console_response') throw new Error('expected console_response');
    expect(vocalRes.response.resolveResult?.status).toBe('resolved');
    expect(vocalRes.response.historyEntry?.changes.map((c) => c.sourceId)).toEqual(['ch:19']);
    expect(h.snapshot.sends['ch:19'].levelDb).toBeCloseTo(leadBefore - 2, 1);

    // Demo "less ambient" resolves directly to the single token match Ambient Mics (aux:4) without ambiguity
    const ambientBefore = h.snapshot.sends['aux:4'].levelDb;
    const ambientRes = await h.chat('less ambient');
    expect(ambientRes.kind).toBe('console_response');
    if (ambientRes.kind !== 'console_response') throw new Error('expected console_response');
    expect(ambientRes.response.resolveResult?.status).toBe('resolved');
    expect(ambientRes.response.historyEntry?.changes.map((c) => c.sourceId)).toEqual(['aux:4']);
    expect(h.snapshot.sends['aux:4'].levelDb).toBeCloseTo(ambientBefore - 2, 1);

    // With Grand Piano and Keys, "less piano" resolves directly to Grand Piano (single token match) without ambiguity
    const resolver = new LocalRuleResolver();
    const customSources: MixSourceInfo[] = [
      { id: 'ch:1', kind: 'ch', index: 1, name: 'Grand Piano', col: 12, icon: 401, isUnused: false },
      { id: 'ch:2', kind: 'ch', index: 2, name: 'Keys', col: 12, icon: 401, isUnused: false },
    ];
    const pianoRes = await resolver.resolve('less piano', {
      busIndex: 3,
      busName: 'Keys',
      sources: customSources,
      sends: {
        'ch:1': { sourceId: 'ch:1', kind: 'ch', index: 1, levelDb: -6, on: true, pan: 0, mode: 'PRE' },
        'ch:2': { sourceId: 'ch:2', kind: 'ch', index: 2, levelDb: -6, on: true, pan: 0, mode: 'PRE' },
      },
      meSourceIds: ['ch:1'],
      stepSizeDb: 2,
    });
    expect(pianoRes.status).toBe('resolved');
    if (pianoRes.status === 'resolved') {
      expect(pianoRes.actions).toHaveLength(1);
      expect(pianoRes.actions[0]).toMatchObject({
        type: 'set_send',
        sourceId: 'ch:1',
        levelDb: -8,
      });
    }

    // Meanwhile, category-based group creation still selects the entire category via preferAliasCategory
    const createVocals = await h.chat('create a group with all the vocals');
    expect(createVocals.kind).toBe('local_message');
    expect(h.groups.find((g) => g.name === 'Vocals')?.sourceIds).toEqual([
      'ch:19',
      'ch:20',
      'ch:21',
      'ch:22',
      'ch:23',
      'ch:24',
    ]);
  });
  it('forwards mix-level add and remove phrasing to normal mix chat without editing groups', async () => {
    const amounts = [
      '2 dB', '2dB', '2.5 dB', '.5 dB', '+2 dB', '-2 dB', '−2 dB', '-2',
      'two dB', 'two decibels', 'half a dB', 'another 2 dB', 'a couple of dB',
      '10%', 'a little', 'a little bit', 'a touch', 'some', 'more volume',
      'a little bit of volume',
    ];
    for (const withGroup of [false, true]) {
      const h = createDemoChatHarness(3);
      if (withGroup) {
        h.saveGroupManual({ id: 'drums', name: 'Drums', col: 4, sourceIds: ['ch:1', 'ch:2', 'ch:7'] });
      }
      const before = structuredClone(h.groupsByBus);
      const targets = withGroup ? ['Drums', 'the Drums group', 'Bass', 'the Missing group'] : ['Drums', 'Bass'];
      for (const amount of amounts) {
        for (const target of targets) {
          for (const prompt of ['add ' + amount + ' to ' + target, 'remove ' + amount + ' from ' + target]) {
            h.sendMixChatSpy.mockClear();
            const result = await h.chat(prompt);
            expect(result.kind, prompt).toBe('console_response');
            expect(h.sendMixChatSpy, prompt).toHaveBeenCalledTimes(1);
            expect(h.sendMixChatSpy.mock.calls[0][0].text, prompt).toBe(prompt);
            expect(h.groupsByBus, prompt).toEqual(before);
          }
        }
      }
    }
  });

  it('forwards unmatched group-edit phrasing unless the request clearly mentions a group', async () => {
    const h = createDemoChatHarness(3);
    h.saveGroupManual({ id: 'drums', name: 'Drums', col: 4, sourceIds: ['ch:1', 'ch:2', 'ch:7'] });
    const before = structuredClone(h.groupsByBus);

    const fallback = [
      'remove Percussion from Bass',
      'add Percussion to Bass',
      'add piano to my mix',
      'remove click from my mix',
      'add reverb to Bass',
      'add Group Vocals to Bass',
      'delete Bass',
      'rename Bass to Low End',
    ];
    for (const prompt of fallback) {
      h.sendMixChatSpy.mockClear();
      const result = await h.chat(prompt);
      expect(result.kind, prompt).toBe('console_response');
      expect(h.sendMixChatSpy, prompt).toHaveBeenCalledTimes(1);
      expect(h.sendMixChatSpy.mock.calls[0][0].text, prompt).toBe(prompt);
    }
    expect(h.groupsByBus).toEqual(before);

    h.sendMixChatSpy.mockClear();
    const explicit = [
      'remove Percussion from the Missing group',
      'remove Percussion from group Missing',
      'add Percussion to the Missing group',
      'add Percussion to group "Missing"',
      'delete the Missing group',
      'delete group Missing',
      'rename the Missing group to Rhythm',
    ];
    for (const prompt of explicit) {
      const result = await h.chat(prompt);
      expect(result.kind, prompt).toBe('local_message');
      if (result.kind === 'local_message') {
        expect(result.message.error, prompt).toBe(true);
        expect(result.message.text, prompt).toContain('No custom group matching');
      }
    }
    expect(h.sendMixChatSpy).not.toHaveBeenCalled();
    expect(h.groupsByBus).toEqual(before);
  });

  it('still removes and adds named and numbered channels in an existing group', async () => {
    const h = createDemoChatHarness(3);
    h.saveGroupManual({ id: 'drums', name: 'Drums', col: 4, sourceIds: ['ch:1', 'ch:2', 'ch:7'] });

    const removed = await h.chat('remove Percussion from Drums');
    expect(removed.kind).toBe('local_message');
    expect(h.groups[0].sourceIds).toEqual(['ch:1', 'ch:2']);

    await h.chat('add Percussion to Drums');
    await h.chat('add BGV 1 and channel 27 to the Drums group');
    expect(h.groups[0].sourceIds).toEqual(['ch:1', 'ch:2', 'ch:7', 'ch:20', 'ch:27']);

    await h.chat('remove channel 27 from Drums');
    expect(h.groups[0].sourceIds).toEqual(['ch:1', 'ch:2', 'ch:7', 'ch:20']);
    expect(h.sendMixChatSpy).not.toHaveBeenCalled();
  });
});
