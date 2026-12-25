import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BridgeAuditChange,
  BridgeAuditEntry,
  BridgeControlMode,
} from '../../src/schema/live';

export interface AuditLogOptions {
  /** Local untracked directory for audit.jsonl (e.g. bridge/.local). Omit for in-memory mode. */
  dataDir?: string;
  /** Maximum recent entries retained in memory for Activity Feed & Undo lookup (default 250) */
  maxMemoryEntries?: number;
}

export interface AppendAuditInput {
  actor: BridgeAuditEntry['actor'];
  tier: 1 | 2;
  mode: BridgeControlMode;
  action: string;
  reason: string;
  consoleNodeId: string;
  changes: BridgeAuditChange[];
  rollbackId?: string;
  revertsRollbackId?: string;
  busIndex?: number;
  musicianMeta?: BridgeAuditEntry['musicianMeta'];
}

const DEFAULT_MAX_MEMORY_ENTRIES = 250;

/**
 * Zero-dependency persistent append-only NDJSON audit log (`<dataDir>/audit.jsonl`).
 *
 * - Every console write (Tier 1, Tier 2, Booth UI Patch Studio push, Musician /mix, and Undo)
 *   appends a single JSON line. Existing lines are never mutated or rewritten.
 * - On startup, tails recent lines into memory and reconstructs `undoneBy` links from
 *   appended `revertsRollbackId` records so Activity Feed and Undo survive bridge restarts.
 */
export class AuditLogStore {
  private readonly filePath?: string;
  private readonly maxMemoryEntries: number;
  private entries: BridgeAuditEntry[] = [];
  private readonly byRollbackId = new Map<string, BridgeAuditEntry>();

  constructor(options: AuditLogOptions = {}) {
    this.maxMemoryEntries = Math.max(20, options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES);
    if (options.dataDir) {
      fs.mkdirSync(options.dataDir, { recursive: true });
      this.filePath = path.join(options.dataDir, 'audit.jsonl');
      this.loadFromDisk();
    }
  }

  get auditFilePath(): string | undefined {
    return this.filePath;
  }

  /**
   * Appends a new audit record to `<dataDir>/audit.jsonl` (strictly append-only)
   * and updates the in-memory bounded ring + `undoneBy` index.
   */
  append(input: AppendAuditInput): BridgeAuditEntry {
    const nowIso = new Date().toISOString();
    const rand = crypto.randomBytes(6).toString('hex');
    const id = `aud-${Date.now().toString(36)}-${rand}`;
    const rollbackId = input.rollbackId?.trim() || `rb-${Date.now().toString(36)}-${rand}`;

    const entry: BridgeAuditEntry = {
      id,
      rollbackId,
      timestamp: nowIso,
      actor: input.actor,
      tier: input.tier,
      mode: input.mode,
      action: input.action,
      reason: input.reason,
      consoleNodeId: input.consoleNodeId,
      changes: input.changes.map((c) => ({ ...c })),
      ...(input.revertsRollbackId ? { revertsRollbackId: input.revertsRollbackId } : {}),
      ...(typeof input.busIndex === 'number' ? { busIndex: input.busIndex } : {}),
      ...(input.musicianMeta ? { musicianMeta: structuredClone(input.musicianMeta) } : {}),
    };

    if (this.filePath) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    }

    this.indexEntry(entry);
    return structuredClone(entry);
  }

  /**
   * Returns recent audit entries in reverse chronological order (newest first).
   */
  getRecent(limit = 50): BridgeAuditEntry[] {
    const safeLimit = Math.max(1, Math.min(this.maxMemoryEntries, Math.round(limit)));
    return this.entries.slice(0, safeLimit).map((e) => structuredClone(e));
  }

  /**
   * Returns recent musician audit entries belonging to a specific monitor bus (newest first).
   */
  getRecentForBus(busIndex: number, limit = 60): BridgeAuditEntry[] {
    const safeLimit = Math.max(1, Math.min(this.maxMemoryEntries, Math.round(limit)));
    return this.entries
      .filter((e) => e.actor === 'musician' && e.busIndex === busIndex)
      .slice(0, safeLimit)
      .map((e) => structuredClone(e));
  }

  /**
   * Looks up an audit entry by its rollbackId.
   */
  findByRollbackId(rollbackId: string): BridgeAuditEntry | undefined {
    const found = this.byRollbackId.get(rollbackId);
    return found ? structuredClone(found) : undefined;
  }

  private indexEntry(entry: BridgeAuditEntry): void {
    if (entry.revertsRollbackId) {
      const target = this.byRollbackId.get(entry.revertsRollbackId);
      if (target && !target.undoneBy) {
        target.undoneBy = entry.rollbackId;
      }
    }

    this.entries.unshift(entry);
    this.byRollbackId.set(entry.rollbackId, entry);

    while (this.entries.length > this.maxMemoryEntries) {
      const evicted = this.entries.pop();
      if (evicted) {
        this.byRollbackId.delete(evicted.rollbackId);
      }
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }

    const lines = raw.split(/\r?\n/);
    const parsed: BridgeAuditEntry[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Partial<BridgeAuditEntry>;
        if (
          obj &&
          typeof obj.id === 'string' &&
          typeof obj.rollbackId === 'string' &&
          typeof obj.timestamp === 'string' &&
          Array.isArray(obj.changes)
        ) {
          parsed.push(obj as BridgeAuditEntry);
        }
      } catch {
        // Ignore any partial/corrupted line so append-only log never blocks boot
      }
    }

    // Reconstruct undoneBy across the full parsed history before slicing the tail
    const undoneMap = new Map<string, string>();
    for (const entry of parsed) {
      if (entry.revertsRollbackId && !undoneMap.has(entry.revertsRollbackId)) {
        undoneMap.set(entry.revertsRollbackId, entry.rollbackId);
      }
    }

    const tail = parsed.slice(-this.maxMemoryEntries);
    this.entries = [];
    this.byRollbackId.clear();

    for (const entry of tail) {
      const undoneBy = undoneMap.get(entry.rollbackId) ?? entry.undoneBy;
      const hydrated: BridgeAuditEntry = undoneBy ? { ...entry, undoneBy } : { ...entry };
      this.entries.unshift(hydrated);
      this.byRollbackId.set(hydrated.rollbackId, hydrated);
    }
  }
}
