import fs from 'node:fs';
import path from 'node:path';
import type { RigDocument } from '../../src/schema/rig';
import type { ConsoleBinding } from '../../src/schema/live';
import { createMockRig } from '../../src/schema/mockRig';
import { validateRigDocument } from '../../src/schema/helpers';
import { parseWingSnap } from '../../src/parser/wingSnapParser';
import { applySnapMerge } from '../../src/parser/merge';
import type { StoredPinHash } from '../security/pinAuth';
import type { StoredAgentTokenHash } from '../security/agentAuth';

export interface BridgePersistedConfig {
  bindings: ConsoleBinding[];
  /** Optional static IP/port targets for routed VLANs where UDP broadcast is blocked */
  staticTargets: Array<{ host: string; port?: number }>;
  /** Salted scrypt PIN hash for arming live writes (never stored as plaintext) */
  pinHash?: StoredPinHash;
  /** Salted scrypt hash for read-only /api/v1/* and /mcp bearer auth (never stored as plaintext) */
  agentTokenHash?: StoredAgentTokenHash;
}

export interface BridgeStoreOptions {
  /** Local untracked directory for rig-state.json & bindings.json. Omit for in-memory mode (tests). */
  dataDir?: string;
  initialRig?: RigDocument;
  initialBindings?: ConsoleBinding[];
  initialStaticTargets?: Array<{ host: string; port?: number }>;
}

/**
 * Shared booth rig store hosted on the LAN bridge.
 *
 * - Persists Layer 2 annotations, manual gear, canvas layout, console hardware bindings,
 *   salted PIN hash, and salted agent API hash on disk.
 * - Merges live Layer 1 console state through the canonical parseWingSnap() + applySnapMerge()
 *   pipeline so user annotations and manual hardware are never overwritten.
 */
export class BridgeStore {
  private readonly dataDir?: string;
  private rig: RigDocument;
  private config: BridgePersistedConfig;

  constructor(options: BridgeStoreOptions = {}) {
    this.dataDir = options.dataDir;
    this.rig = options.initialRig ? structuredClone(options.initialRig) : createMockRig();
    this.config = {
      bindings: options.initialBindings ? structuredClone(options.initialBindings) : [],
      staticTargets: options.initialStaticTargets ? structuredClone(options.initialStaticTargets) : [],
    };

    if (this.dataDir) {
      this.loadFromDisk();
    }
  }

  getRig(): RigDocument {
    return this.rig;
  }

  getBindings(): ConsoleBinding[] {
    return this.config.bindings;
  }

  getStaticTargets(): Array<{ host: string; port?: number }> {
    return this.config.staticTargets;
  }

  getPinHash(): StoredPinHash | null {
    return this.config.pinHash ?? null;
  }

  setPinHash(hash: StoredPinHash): void {
    this.config.pinHash = hash;
    this.saveConfig();
  }

  getAgentTokenHash(): StoredAgentTokenHash | null {
    return this.config.agentTokenHash ?? null;
  }

  setAgentTokenHash(hash: StoredAgentTokenHash): void {
    this.config.agentTokenHash = hash;
    this.saveConfig();
  }

  upsertBinding(binding: ConsoleBinding): ConsoleBinding[] {
    const filtered = this.config.bindings.filter(
      (b) => b.consoleNodeId !== binding.consoleNodeId && b.serial !== binding.serial,
    );
    this.config.bindings = [...filtered, { ...binding }];
    this.saveConfig();
    return this.config.bindings;
  }

  removeBinding(consoleNodeId: string): ConsoleBinding[] {
    this.config.bindings = this.config.bindings.filter((b) => b.consoleNodeId !== consoleNodeId);
    this.saveConfig();
    return this.config.bindings;
  }

  /**
   * Merges a live console snapshot (synthetic RawWingSnap JSON built from live TCP 2222 ae_data)
   * into the shared RigDocument while preserving Layer 2 annotations, manual gear, and layout.
   */
  applyLiveConsoleSnapshot(
    consoleNodeId: string,
    rawSnapJson: string,
    fileNameHint = 'live-console.snap',
  ): {
    rig: RigDocument;
    stats: {
      activeInputs: number;
      activeOutputs: number;
      activeChannels: number;
      namedBuses: number;
    };
  } {
    const parsed = parseWingSnap(rawSnapJson, {
      fileName: fileNameHint,
      consoleNodeId,
    });
    const merged = applySnapMerge(this.rig, parsed, consoleNodeId);
    this.rig = merged.rig;
    this.saveRig();

    return {
      rig: this.rig,
      stats: {
        activeInputs: parsed.stats.activeInputs,
        activeOutputs: parsed.stats.activeOutputs,
        activeChannels: parsed.stats.activeChannels,
        namedBuses: parsed.stats.namedBuses,
      },
    };
  }

  /**
   * Updates the shared RigDocument from a connected browser editing Layer 2 annotations,
   * manual gear/trunks, rig metadata, or canvas node positions.
   */
  updateRigFromClient(incoming: RigDocument): { ok: true; rig: RigDocument } | { ok: false; error: string } {
    const validation = validateRigDocument(incoming);
    if (!validation.valid) {
      return { ok: false, error: validation.issues.map((i) => i.message).join('; ') };
    }
    this.rig = {
      ...structuredClone(incoming),
      updatedAt: new Date().toISOString(),
    };
    this.saveRig();
    return { ok: true, rig: this.rig };
  }

  private get rigFilePath(): string | undefined {
    return this.dataDir ? path.join(this.dataDir, 'rig-state.json') : undefined;
  }

  private get configFilePath(): string | undefined {
    return this.dataDir ? path.join(this.dataDir, 'bridge-config.json') : undefined;
  }

  private loadFromDisk(): void {
    if (!this.dataDir) return;
    fs.mkdirSync(this.dataDir, { recursive: true });

    const rigPath = this.rigFilePath!;
    if (fs.existsSync(rigPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(rigPath, 'utf8')) as unknown;
        if (validateRigDocument(raw).valid) {
          this.rig = raw as RigDocument;
        }
      } catch {
        // Keep default rig if local cache is unreadable
      }
    }

    const cfgPath = this.configFilePath!;
    if (fs.existsSync(cfgPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<BridgePersistedConfig>;
        if (Array.isArray(raw.bindings)) {
          this.config.bindings = raw.bindings;
        }
        if (Array.isArray(raw.staticTargets)) {
          this.config.staticTargets = raw.staticTargets;
        }
        if (
          raw.pinHash &&
          typeof raw.pinHash.saltHex === 'string' &&
          typeof raw.pinHash.derivedHex === 'string'
        ) {
          this.config.pinHash = raw.pinHash;
        }
        if (
          raw.agentTokenHash &&
          typeof raw.agentTokenHash.saltHex === 'string' &&
          typeof raw.agentTokenHash.derivedHex === 'string'
        ) {
          this.config.agentTokenHash = raw.agentTokenHash;
        }
      } catch {
        // Keep empty config if local file is unreadable
      }
    }
  }

  private saveRig(): void {
    const rigPath = this.rigFilePath;
    if (!rigPath || !this.dataDir) return;
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(rigPath, JSON.stringify(this.rig, null, 2), 'utf8');
  }

  private saveConfig(): void {
    const cfgPath = this.configFilePath;
    if (!cfgPath || !this.dataDir) return;
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(this.config, null, 2), 'utf8');
  }
}
