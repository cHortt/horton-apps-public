import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLogStore } from './auditLog';

describe('AuditLogStore (persistent append-only audit.jsonl)', () => {
  const tmpDirs: string[] = [];

  const makeTmpDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wing-rig-audit-'));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends NDJSON lines strictly append-only and reconstructs undoneBy across restarts', () => {
    const dataDir = makeTmpDir();
    const store1 = new AuditLogStore({ dataDir });

    const first = store1.append({
      actor: 'agent',
      tier: 1,
      mode: 'rehearsal',
      action: 'tier1.fader',
      reason: 'Bring piano up +2 dB',
      consoleNodeId: 'foh-wing',
      changes: [
        {
          consoleNodeId: 'foh-wing',
          path: 'ch.11.fdr',
          before: -4,
          after: -2,
          summary: 'Set CH 11 fader -4 dB -> -2 dB',
        },
      ],
    });

    const second = store1.append({
      actor: 'agent',
      tier: 1,
      mode: 'rehearsal',
      action: 'tier1.mute',
      reason: 'Mute synth during talk',
      consoleNodeId: 'foh-wing',
      changes: [
        {
          consoleNodeId: 'foh-wing',
          path: 'ch.12.mute',
          before: false,
          after: true,
          summary: 'Mute CH 12',
        },
      ],
    });

    const undoFirst = store1.append({
      actor: 'undo',
      tier: 1,
      mode: 'rehearsal',
      action: 'undo',
      reason: 'Revert piano fader',
      consoleNodeId: 'foh-wing',
      revertsRollbackId: first.rollbackId,
      changes: [
        {
          consoleNodeId: 'foh-wing',
          path: 'ch.11.fdr',
          before: -2,
          after: -4,
          summary: 'Restore ch.11.fdr -> -4',
        },
      ],
    });

    // Verify 3 strict append-only lines exist on disk
    const rawLines = fs
      .readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(rawLines).toHaveLength(3);

    // Reload in a brand-new AuditLogStore instance simulating bridge restart
    const store2 = new AuditLogStore({ dataDir });
    const recent = store2.getRecent(10);
    expect(recent).toHaveLength(3);
    expect(recent[0].id).toBe(undoFirst.id);
    expect(recent[1].id).toBe(second.id);
    expect(recent[2].id).toBe(first.rollbackId ? first.id : '');

    const reloadedFirst = store2.findByRollbackId(first.rollbackId);
    expect(reloadedFirst?.undoneBy).toBe(undoFirst.rollbackId);
    expect(store2.findByRollbackId(second.rollbackId)?.undoneBy).toBeUndefined();
  });

  it('keeps a bounded tail in memory while retaining full append-only disk history', () => {
    const dataDir = makeTmpDir();
    const store = new AuditLogStore({ dataDir, maxMemoryEntries: 25 });

    for (let i = 1; i <= 35; i += 1) {
      store.append({
        actor: 'agent',
        tier: 1,
        mode: 'rehearsal',
        action: 'tier1.mute',
        reason: `Test change #${i}`,
        consoleNodeId: 'stage-wing',
        changes: [
          {
            consoleNodeId: 'stage-wing',
            path: 'ch.1.mute',
            before: i % 2 === 0,
            after: i % 2 === 1,
            summary: `Toggle #${i}`,
          },
        ],
      });
    }

    expect(store.getRecent(100)).toHaveLength(25);
    const diskLines = fs
      .readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(diskLines).toHaveLength(35);
  });
});
