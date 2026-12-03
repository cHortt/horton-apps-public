import { describe, expect, it } from 'vitest';
import { createMockRig } from '../schema/mockRig';
import { createStagedEntry } from './snapPatcher';
import {
  compilePatchOpToWingWrites,
  compileStagedEntriesToWingBatches,
  extractExpectedValuesFromRig,
} from './wingPatchCompiler';

describe('wingPatchCompiler (SnapPatchOp -> WING Native TCP 2222 writes)', () => {
  it('compiles mono and stereo set-input ops with risk classification', () => {
    const writes = compilePatchOpToWingWrites(
      {
        type: 'set-input',
        group: 'A',
        slot: 3,
        mode: 'ST',
        name: 'Keys L/R',
        gainDb: 17.5,
        phantom48v: true,
        colorIndex: 4,
      },
      'Configure Keys',
    );

    expect(writes.find((w) => w.path === 'io.in.A.3.name')?.value).toBe('Keys L/R');
    expect(writes.find((w) => w.path === 'io.in.A.4.name')?.value).toBe('Keys L/R');
    expect(writes.find((w) => w.path === 'io.in.A.3.g')?.risk).toBe('headamp-gain');
    expect(writes.find((w) => w.path === 'io.in.A.3.vph')?.risk).toBe('phantom48v');
    expect(writes.find((w) => w.path === 'io.in.A.4.vph')?.value).toBe(true);
  });

  it('compiles set-output, set-channel-strip, set-bus, and set-monitor-source ops', () => {
    const outWrites = compilePatchOpToWingWrites({
      type: 'set-output',
      group: 'C',
      slot: 12,
      sourceGroup: 'A',
      sourceSlot: 12,
    });
    expect(outWrites).toEqual([
      { path: 'io.out.C.12.grp', value: 'A', summary: 'set-output', risk: 'output-routing' },
      { path: 'io.out.C.12.in', value: 12, summary: 'set-output', risk: 'output-routing' },
    ]);

    const offOut = compilePatchOpToWingWrites({
      type: 'set-output',
      group: 'C',
      slot: 12,
      sourceGroup: 'OFF',
      sourceSlot: 99,
    });
    expect(offOut[1].value).toBe(1);

    const stripWrites = compilePatchOpToWingWrites({
      type: 'set-channel-strip',
      kind: 'ch',
      index: 5,
      name: 'Acoustic',
      clink: false,
      sourceGroup: 'A',
      sourceSlot: 5,
      busSendToggles: { 3: true, 4: false },
      mainSendToggles: { 1: true },
    });
    expect(stripWrites.map((w) => [w.path, w.value])).toEqual([
      ['ch.5.name', 'Acoustic'],
      ['ch.5.clink', false],
      ['ch.5.in.conn.grp', 'A'],
      ['ch.5.in.conn.in', 5],
      ['ch.5.send.3.on', true],
      ['ch.5.send.4.on', false],
      ['ch.5.main.1.on', true],
    ]);

    const busWrites = compilePatchOpToWingWrites({
      type: 'set-bus',
      kind: 'bus',
      index: 7,
      name: 'IEM Lead',
      mono: false,
      muted: true,
    });
    expect(busWrites.map((w) => [w.path, w.value])).toEqual([
      ['bus.7.name', 'IEM Lead'],
      ['bus.7.busmono', false],
      ['bus.7.mute', true],
    ]);

    const monWrites = compilePatchOpToWingWrites({
      type: 'set-monitor-source',
      monitorIndex: 1,
      sourceRef: 'bus.7',
    });
    expect(monWrites[0]).toMatchObject({
      path: 'cfg.mon.1.src',
      value: 'BUS.7',
      risk: 'output-routing',
    });
  });

  it('coalesces duplicate writes per console (last staged edit wins) and extracts baseline values', () => {
    const rig = createMockRig();
    const entries = [
      createStagedEntry('stage-wing', 'Rename A.1', {
        type: 'set-input',
        group: 'A',
        slot: 1,
        name: 'Kick Old',
        gainDb: 15,
      }),
      createStagedEntry('stage-wing', 'Adjust A.1 again', {
        type: 'set-input',
        group: 'A',
        slot: 1,
        name: 'Kick Final',
        phantom48v: true,
      }),
    ];

    const batches = compileStagedEntriesToWingBatches(entries);
    expect(batches).toHaveLength(1);
    expect(batches[0].touchesPhantom48v).toBe(true);
    expect(batches[0].touchesHeadampParams).toBe(true);
    expect(batches[0].writes.find((w) => w.path === 'io.in.A.1.name')?.value).toBe('Kick Final');
    expect(batches[0].writes.find((w) => w.path === 'io.in.A.1.g')?.value).toBe(15);

    const expected = extractExpectedValuesFromRig(rig, entries);
    expect(expected['stage-wing']).toBeDefined();
    expect(typeof expected['stage-wing']['io.in.A.1.name']).toBe('string');
  });
});
