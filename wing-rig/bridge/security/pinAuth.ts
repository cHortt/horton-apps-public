import crypto from 'node:crypto';
import type { LiveArmSessionStatus } from '../../src/schema/live';

export interface StoredPinHash {
  saltHex: string;
  derivedHex: string;
}

export interface PinAuthOptions {
  /** Strictly disables all arming/writes even when a PIN exists */
  readOnlyEnforced: boolean;
  /** Session auto-lock duration in ms (default 15 minutes) */
  autoLockMs?: number;
  /** Max consecutive failed PIN attempts before lockout (default 5) */
  maxFailedAttempts?: number;
  /** Cooldown lockout duration in ms (default 30 seconds) */
  lockoutMs?: number;
  initialPinHash?: StoredPinHash | null;
  onPinHashChanged?: (hash: StoredPinHash) => void;
}

interface ArmedSessionRecord {
  expiresAtMs: number;
}

interface FailedAttemptTracker {
  count: number;
  lockedOutUntilMs: number;
}

const SCRYPT_KEYLEN = 32;

export function validatePinFormat(pin: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const normalized = pin.trim();
  if (normalized.length < 4 || normalized.length > 32) {
    return { ok: false, error: 'PIN must be between 4 and 32 characters.' };
  }
  return { ok: true, normalized };
}

export function createPinHash(pin: string): StoredPinHash {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(pin, salt, SCRYPT_KEYLEN);
  return {
    saltHex: salt.toString('hex'),
    derivedHex: derived.toString('hex'),
  };
}

export function verifyPinAgainstHash(pin: string, stored: StoredPinHash): boolean {
  try {
    const salt = Buffer.from(stored.saltHex, 'hex');
    const expected = Buffer.from(stored.derivedHex, 'hex');
    const actual = crypto.scryptSync(pin, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * Bridge-enforced PIN & session arming manager.
 *
 * - Every browser session starts Read-Only (disarmed).
 * - Armed sessions automatically expire after `autoLockMs` of inactivity.
 * - Failed PIN attempts are rate-limited per client session.
 * - Never stores plaintext PINs on disk.
 */
export class PinAuthManager {
  private readonly readOnlyEnforced: boolean;
  private readonly autoLockMs: number;
  private readonly maxFailedAttempts: number;
  private readonly lockoutMs: number;
  private readonly onPinHashChanged?: (hash: StoredPinHash) => void;

  private pinHash: StoredPinHash | null;
  private readonly armedSessions = new Map<string, ArmedSessionRecord>();
  private readonly failures = new Map<string, FailedAttemptTracker>();

  constructor(options: PinAuthOptions) {
    this.readOnlyEnforced = options.readOnlyEnforced;
    this.autoLockMs = options.autoLockMs ?? 15 * 60 * 1000;
    this.maxFailedAttempts = options.maxFailedAttempts ?? 5;
    this.lockoutMs = options.lockoutMs ?? 30 * 1000;
    this.pinHash = options.initialPinHash ?? null;
    this.onPinHashChanged = options.onPinHashChanged;
  }

  get isReadOnlyEnforced(): boolean {
    return this.readOnlyEnforced;
  }

  get isPinConfigured(): boolean {
    return this.pinHash !== null;
  }

  getPinHash(): StoredPinHash | null {
    return this.pinHash;
  }

  getSessionStatus(clientId: string, nowMs = Date.now()): LiveArmSessionStatus {
    const tracker = this.failures.get(clientId);
    const lockedOutUntil =
      tracker && tracker.lockedOutUntilMs > nowMs
        ? new Date(tracker.lockedOutUntilMs).toISOString()
        : undefined;

    if (this.readOnlyEnforced) {
      return {
        armed: false,
        pinConfigured: this.isPinConfigured,
        readOnlyEnforced: true,
        lockedOutUntil,
      };
    }

    const session = this.armedSessions.get(clientId);
    if (!session || session.expiresAtMs <= nowMs) {
      this.armedSessions.delete(clientId);
      return {
        armed: false,
        pinConfigured: this.isPinConfigured,
        readOnlyEnforced: false,
        lockedOutUntil,
      };
    }

    return {
      armed: true,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      pinConfigured: this.isPinConfigured,
      readOnlyEnforced: false,
      lockedOutUntil,
    };
  }

  isArmed(clientId: string, nowMs = Date.now()): boolean {
    return this.getSessionStatus(clientId, nowMs).armed;
  }

  /**
   * Refreshes an active armed session's inactivity deadline.
   */
  touch(clientId: string, nowMs = Date.now()): LiveArmSessionStatus {
    const existing = this.armedSessions.get(clientId);
    if (existing && existing.expiresAtMs > nowMs && !this.readOnlyEnforced) {
      existing.expiresAtMs = nowMs + this.autoLockMs;
    }
    return this.getSessionStatus(clientId, nowMs);
  }

  setupPin(
    clientId: string,
    newPin: string,
    currentPin?: string,
    nowMs = Date.now(),
  ): { ok: true; session: LiveArmSessionStatus } | { ok: false; error: string; session: LiveArmSessionStatus } {
    if (this.readOnlyEnforced) {
      return {
        ok: false,
        error: 'Bridge is running in strict read-only mode; PIN setup is disabled.',
        session: this.getSessionStatus(clientId, nowMs),
      };
    }

    const check = validatePinFormat(newPin);
    if (!check.ok) {
      return { ok: false, error: check.error, session: this.getSessionStatus(clientId, nowMs) };
    }

    if (this.pinHash) {
      if (!currentPin || !verifyPinAgainstHash(currentPin.trim(), this.pinHash)) {
        return {
          ok: false,
          error: 'Current PIN is required and did not match.',
          session: this.getSessionStatus(clientId, nowMs),
        };
      }
    }

    const hash = createPinHash(check.normalized);
    this.pinHash = hash;
    this.onPinHashChanged?.(hash);
    // Disarm all other sessions when PIN changes, and arm the configuring session
    this.armedSessions.clear();
    this.failures.delete(clientId);
    this.armedSessions.set(clientId, { expiresAtMs: nowMs + this.autoLockMs });

    return { ok: true, session: this.getSessionStatus(clientId, nowMs) };
  }

  arm(
    clientId: string,
    pin: string,
    nowMs = Date.now(),
  ): { ok: true; session: LiveArmSessionStatus } | { ok: false; error: string; session: LiveArmSessionStatus } {
    if (this.readOnlyEnforced) {
      return {
        ok: false,
        error: 'Bridge is running in strict read-only mode; live writes are disabled.',
        session: this.getSessionStatus(clientId, nowMs),
      };
    }

    if (!this.pinHash) {
      return {
        ok: false,
        error: 'No live-control PIN is configured on this bridge yet. Set a PIN first.',
        session: this.getSessionStatus(clientId, nowMs),
      };
    }

    const tracker = this.failures.get(clientId);
    if (tracker && tracker.lockedOutUntilMs > nowMs) {
      const secs = Math.ceil((tracker.lockedOutUntilMs - nowMs) / 1000);
      return {
        ok: false,
        error: `Too many failed PIN attempts. Try again in ${secs}s.`,
        session: this.getSessionStatus(clientId, nowMs),
      };
    }

    if (!verifyPinAgainstHash(pin.trim(), this.pinHash)) {
      const nextCount = (tracker?.count ?? 0) + 1;
      const lockedOutUntilMs =
        nextCount >= this.maxFailedAttempts ? nowMs + this.lockoutMs : 0;
      this.failures.set(clientId, {
        count: nextCount >= this.maxFailedAttempts ? 0 : nextCount,
        lockedOutUntilMs,
      });
      return {
        ok: false,
        error:
          lockedOutUntilMs > 0
            ? `Incorrect PIN. Session locked for ${Math.round(this.lockoutMs / 1000)}s.`
            : 'Incorrect PIN.',
        session: this.getSessionStatus(clientId, nowMs),
      };
    }

    this.failures.delete(clientId);
    this.armedSessions.set(clientId, { expiresAtMs: nowMs + this.autoLockMs });
    return { ok: true, session: this.getSessionStatus(clientId, nowMs) };
  }

  disarm(clientId: string): LiveArmSessionStatus {
    this.armedSessions.delete(clientId);
    return this.getSessionStatus(clientId);
  }

  removeClient(clientId: string): void {
    this.armedSessions.delete(clientId);
    this.failures.delete(clientId);
  }
}
