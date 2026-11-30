import { describe, expect, it } from 'vitest';
import {
  createMockRig,
  DEMO_RIG_REVISION,
  hasPendingBuiltinRigUpdate,
  isStaleUnmodifiedDemoRig,
  mergeBuiltinRigUpdate,
} from './mockRig';
import {
  buildNodeTopologySummary,
  resolveBusName,
  resolveChannelName,
  resolveNodeName,
  searchRig,
  traceSignal,
  validateRigDocument,
} from './helpers';

describe('RigDocument schema & helpers', () => {
  it('validates the realistic sanctuary mock rig cleanly', () => {
    const rig = createMockRig();
    const res = validateRigDocument(rig);
    expect(res.valid).toBe(true);
    expect(res.issues).toEqual([]);
    expect(rig.nodes.length).toBe(8);
    expect(rig.trunks.length).toBe(8);
  });

  it('catches invalid rig documents with missing endpoints or bad version', () => {
    const res = validateRigDocument({
      schemaVersion: 2,
      id: '',
      name: 'Broken',
      nodes: [{ id: 'a', position: { x: 0, y: 0 }, portGroups: [] }],
      trunks: [
        {
          id: 't1',
          sourceNodeId: 'a',
          targetNodeId: 'missing-node',
          channels: [],
          returnChannels: [],
        },
      ],
      annotations: {},
    });
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.path === 'schemaVersion')).toBe(true);
    expect(res.issues.some((i) => i.path.includes('targetNodeId'))).toBe(true);
  });

  it('resolves Layer 2 friendly annotations over Layer 1 raw names', () => {
    const rig = createMockRig();
    const stageWing = rig.nodes.find((n) => n.id === 'stage-wing')!;
    expect(resolveNodeName(rig, stageWing)).toBe('Stage WING Rack (Monitor)');

    const subOut = stageWing.portGroups
      .find((pg) => pg.id === 'stage-wing:out:A')!
      .channels.find((c) => c.slot === 16)!;
    expect(resolveChannelName(rig, subOut)).toBe('Stage Sub Amp Feed');

    const drumsBus = stageWing.mixBuses.find((b) => b.kind === 'bus' && b.index === 5)!;
    expect(resolveBusName(rig, drumsBus)).toBe('Drums');
  });

  it('traces Kick end-to-end from Stage Box through Stage WING split to FOH WING', () => {
    const rig = createMockRig();
    const trace = traceSignal(rig, {
      type: 'channel',
      nodeId: 'stage-wing',
      group: 'A',
      slot: 1,
      channelId: 'stage-wing:in:A:1',
    });

    expect(trace.activeNodeIds).toContain('dl32-stage');
    expect(trace.activeNodeIds).toContain('stage-wing');
    expect(trace.activeNodeIds).toContain('foh-wing');
    expect(trace.activeTrunkIds).toContain('trunk-aes50-a');
    expect(trace.activeTrunkIds).toContain('trunk-aes50-c');
    expect(trace.steps.some((s) => s.kind === 'passthrough')).toBe(true);
  });

  it('traces FOH Sub return pass-through (C.48 -> out.A.16 -> DL32)', () => {
    const rig = createMockRig();
    const trace = traceSignal(rig, {
      type: 'channel',
      nodeId: 'stage-wing',
      group: 'C',
      slot: 48,
      channelId: 'stage-wing:in:C:48',
    });

    expect(trace.activeNodeIds).toContain('foh-wing');
    expect(trace.activeNodeIds).toContain('stage-wing');
    expect(trace.activeNodeIds).toContain('dl32-stage');
    expect(trace.activeTrunkIds).toContain('trunk-aes50-c');
    expect(trace.activeTrunkIds).toContain('trunk-aes50-a');
  });

  it('traces Piano Bus 7 through Monitor 1 indirection to Stage Box Out 5/6', () => {
    const rig = createMockRig();
    const trace = traceSignal(rig, {
      type: 'bus',
      nodeId: 'stage-wing',
      busKind: 'bus',
      busIndex: 7,
      busId: 'stage-wing:bus:7',
    });

    expect(trace.activeBusIds).toContain('stage-wing:bus:7');
    expect(trace.activeBusIds).toContain('stage-wing:mon:1');
    expect(trace.activeNodeIds).toContain('dl32-stage');
    expect(trace.activeTrunkIds).toContain('trunk-aes50-a');
  });

  it('traces Vox 6 Bus 13 multi-hop through AES50-B DL32 to IEM Rack (and back)', () => {
    const rig = createMockRig();
    const busTrace = traceSignal(rig, {
      type: 'bus',
      nodeId: 'stage-wing',
      busKind: 'bus',
      busIndex: 13,
      busId: 'stage-wing:bus:13',
    });

    expect(busTrace.activeBusIds).toContain('stage-wing:bus:13');
    expect(busTrace.activeNodeIds).toContain('stage-wing');
    expect(busTrace.activeNodeIds).toContain('dl32-b');
    expect(busTrace.activeNodeIds).toContain('iem-rack');
    expect(busTrace.activeTrunkIds).toContain('trunk-aes50-b');
    expect(busTrace.activeTrunkIds).toContain('trunk-dl32b-iem');

    const reverseTrace = traceSignal(rig, {
      type: 'channel',
      nodeId: 'iem-rack',
      portDirection: 'in',
      group: 'ANALOG',
      slot: 1,
      channelId: 'iem-rack:in:ANALOG:1',
    });
    expect(reverseTrace.activeNodeIds).toContain('iem-rack');
    expect(reverseTrace.activeNodeIds).toContain('dl32-b');
    expect(reverseTrace.activeNodeIds).toContain('stage-wing');
    expect(reverseTrace.activeBusIds).toContain('stage-wing:bus:13');
  });

  it('detects untouched legacy demo rigs cleanly without touching user-edited rigs', () => {
    const current = createMockRig();
    expect(isStaleUnmodifiedDemoRig(current)).toBe(false);

    const legacyUntouched = { ...current, updatedAt: '2026-11-25T19:00:00.000Z' };
    expect(isStaleUnmodifiedDemoRig(legacyUntouched)).toBe(true);
    expect(isStaleUnmodifiedDemoRig(legacyUntouched, { baselineCount: 1 })).toBe(false);
    expect(isStaleUnmodifiedDemoRig(legacyUntouched, { stagedPatchCount: 1 })).toBe(false);

    const legacyEdited = { ...legacyUntouched, updatedAt: '2026-11-27T14:22:00.000Z' };
    expect(isStaleUnmodifiedDemoRig(legacyEdited)).toBe(false);
  });

  it('detects cached Sanctuary rigs missing AES50-B / DL32-B and merges update while preserving user edits', () => {
    const current = createMockRig();
    expect(hasPendingBuiltinRigUpdate(current)).toBe(false);

    // Simulate a user's previously cached 7-node rig with custom note, moved node, and manual gear
    const cachedOld = {
      ...current,
      updatedAt: '2026-11-28T10:00:00.000Z',
      nodes: [
        ...current.nodes
          .filter((n) => n.id !== 'dl32-b')
          .map((n) => (n.id === 'stage-wing' ? { ...n, position: { x: 470, y: 205 } } : n)),
        {
          id: 'custom-recorder',
          kind: 'external' as const,
          rawName: 'Backup Recorder',
          model: 'Tascam',
          zone: 'FOH Booth' as const,
          position: { x: 1100, y: 500 },
          sourceOrigin: 'manual' as const,
          portGroups: [],
          mixBuses: [],
        },
      ],
      trunks: current.trunks.filter(
        (t) => t.id !== 'trunk-aes50-b' && t.id !== 'trunk-dl32b-iem',
      ),
      annotations: {
        ...current.annotations,
        nodes: {
          ...current.annotations.nodes,
          'stage-wing': {
            friendlyName: 'My Custom Stage Monitor WING',
            notes: 'Keep this engineer note!',
            position: { x: 470, y: 205 },
          },
        },
      },
    };

    expect(hasPendingBuiltinRigUpdate(cachedOld)).toBe(true);
    expect(hasPendingBuiltinRigUpdate(cachedOld, DEMO_RIG_REVISION)).toBe(false);

    const upgraded = mergeBuiltinRigUpdate(cachedOld);
    expect(validateRigDocument(upgraded).valid).toBe(true);
    expect(hasPendingBuiltinRigUpdate(upgraded)).toBe(false);
    expect(upgraded.nodes.some((n) => n.id === 'dl32-b')).toBe(true);
    expect(upgraded.nodes.some((n) => n.id === 'custom-recorder')).toBe(true);
    expect(upgraded.trunks.some((t) => t.id === 'trunk-aes50-b')).toBe(true);
    expect(upgraded.trunks.some((t) => t.id === 'trunk-dl32b-iem')).toBe(true);
    expect(upgraded.annotations.nodes['stage-wing']?.friendlyName).toBe(
      'My Custom Stage Monitor WING',
    );
    expect(upgraded.nodes.find((n) => n.id === 'stage-wing')?.position).toEqual({
      x: 470,
      y: 205,
    });
  });

  it('supports global search across labels, +48V, cable tags, and mix buses', () => {
    const rig = createMockRig();
    const phantomHits = searchRig(rig, '+48V');
    expect(phantomHits.length).toBeGreaterThanOrEqual(2);
    expect(phantomHits.some((h) => h.label.includes('Acoustic 2'))).toBe(true);

    const cableHits = searchRig(rig, 'CAT6-FOH-TRUNK');
    expect(cableHits.some((h) => h.kind === 'trunk' && h.trunkId === 'trunk-aes50-c')).toBe(true);
  });

  it('builds role-adaptive topology summaries for hubs, sources, and destinations', () => {
    const rig = createMockRig();

    const stageWing = rig.nodes.find((n) => n.id === 'stage-wing')!;
    const hubSummary = buildNodeTopologySummary(rig, stageWing);
    expect(hubSummary.role).toBe('hub');
    expect(hubSummary.statusText).toBe('48kHz MASTER');
    expect(hubSummary.sheetRef).toBe('§2–3');
    expect(hubSummary.rows.map((r) => r.left)).toEqual(['AES50-A', 'AES50-B', 'LOCAL', 'AES50-C']);
    expect(hubSummary.rows[0].right).toContain('32 in');
    expect(hubSummary.rows[0].right).toContain('16 out');
    expect(hubSummary.rows[1].right).toContain('1 in');
    expect(hubSummary.rows[1].right).toContain('8 out');

    const dl32 = rig.nodes.find((n) => n.id === 'dl32-stage')!;
    const sourceSummary = buildNodeTopologySummary(rig, dl32);
    expect(sourceSummary.role).toBe('source');
    expect(sourceSummary.sheetRef).toBe('§1');
    expect(sourceSummary.rows.some((r) => r.left === 'CH 1–24')).toBe(true);
    expect(sourceSummary.rows.some((r) => r.left === 'CH 25–32' && r.right.includes('Talkbacks'))).toBe(true);

    const iemRack = rig.nodes.find((n) => n.id === 'iem-rack')!;
    const destSummary = buildNodeTopologySummary(rig, iemRack);
    expect(destSummary.role).toBe('dest');
    expect(destSummary.statusText).toBe('8× STEREO');
    expect(destSummary.sheetRef).toBe('§4');
    expect(destSummary.rows).toHaveLength(4);
    expect(destSummary.rows[0]).toMatchObject({ left: 'LCL 1–2', right: 'IEM 1 (ST)' });
    expect(destSummary.rows[3].left).toBe('+5 MORE');
  });
});
