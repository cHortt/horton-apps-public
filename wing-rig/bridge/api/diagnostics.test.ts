import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createMockRig } from '../../src/schema/mockRig';
import { parseWingSnap } from '../../src/parser/wingSnapParser';
import { applySnapMerge } from '../../src/parser/merge';
import {
  diagnoseSignalFlow,
  type CompactSignalFlowMatch,
  type SignalFlowTrace,
} from './diagnostics';
import { diagnoseSignalFlow as diagnoseFromIndex } from './diagnostics/index';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STAGE_SNAP_PATH = path.resolve(__dirname, '..', '..', 'fixtures', 'snapshots', 'SHC-Monitor.snap');

function createTestRigContext() {
  const stageSnapJson = fs.readFileSync(STAGE_SNAP_PATH, 'utf8');
  const parsed = parseWingSnap(stageSnapJson, {
    fileName: 'SHC-Monitor.snap',
    consoleNodeId: 'stage-wing',
  });
  const merged = applySnapMerge(createMockRig(), parsed, 'stage-wing');
  const rawAe = (JSON.parse(stageSnapJson) as { ae_data: Record<string, unknown> }).ae_data;

  return {
    rig: merged.rig,
    consoleStatuses: [
      {
        consoleNodeId: 'stage-wing',
        binding: {
          consoleNodeId: 'stage-wing',
          serial: 'SIM-UNIT-1',
          expectedName: 'SHC-MONITOR',
        },
        state: 'live' as const,
        mode: 'simulator' as const,
        name: 'SHC-MONITOR',
      },
    ],
    metersByConsole: new Map(),
    aeDataByConsole: new Map([['stage-wing', rawAe]]),
    windowMs: 250,
  };
}

describe('Modularized signal-flow diagnostics & compact mode', () => {
  it('re-exports identical diagnoseSignalFlow from barrel and modular index', () => {
    expect(diagnoseSignalFlow).toBe(diagnoseFromIndex);
  });

  it('defaults to compact: true with maxMatches: 5 and reports totalMatches & truncated metadata', () => {
    const ctx = createTestRigContext();

    // Broad query matching many active channel strips across SHC-Monitor.snap
    const compactDefault = diagnoseSignalFlow(ctx, { query: 'ch', consoleId: 'stage-wing' });
    expect(compactDefault.compact).toBe(true);
    expect(compactDefault.maxMatches).toBe(5);
    expect(compactDefault.totalMatches).toBeGreaterThan(5);
    expect(compactDefault.truncated).toBe(true);
    expect(compactDefault.matches).toHaveLength(5);

    const firstCompact = compactDefault.matches[0] as CompactSignalFlowMatch;
    expect(firstCompact.stripRef).toBeTruthy();
    expect(typeof firstCompact.source).toBe('string');
    expect(Array.isArray(firstCompact.transportSummary)).toBe(true);
    expect(Array.isArray(firstCompact.rootCauses)).toBe(true);
    // Compact summaries omit heavy nested strip/headamp sub-objects
    expect('strip' in firstCompact).toBe(false);

    // Explicit maxMatches cap works within 1..20
    const cappedTwo = diagnoseSignalFlow(ctx, {
      query: 'ch',
      consoleId: 'stage-wing',
      compact: true,
      maxMatches: 2,
    });
    expect(cappedTwo.matches).toHaveLength(2);
    expect(cappedTwo.truncated).toBe(true);
    expect(cappedTwo.totalMatches).toBe(compactDefault.totalMatches);

    // compact: false returns full untruncated SignalFlowTrace objects
    const fullReport = diagnoseSignalFlow(ctx, {
      query: 'ch',
      consoleId: 'stage-wing',
      compact: false,
    });
    expect(fullReport.compact).toBe(false);
    expect(fullReport.truncated).toBe(false);
    expect(fullReport.matches.length).toBe(fullReport.totalMatches);
    expect(fullReport.matches.length).toBeGreaterThan(5);

    const firstFull = fullReport.matches[0] as SignalFlowTrace;
    expect(firstFull.strip).toBeDefined();
    expect(Array.isArray(firstFull.transport)).toBe(true);
    expect(firstFull.meters.destinations).toBeDefined();
  });
});
