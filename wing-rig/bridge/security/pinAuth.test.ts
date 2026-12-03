import { describe, expect, it } from 'vitest';
import { PinAuthManager, createPinHash, verifyPinAgainstHash } from './pinAuth';

describe('PinAuthManager (bridge-enforced session arming & rate limiting)', () => {
  it('hashes and verifies PINs with salted scrypt', () => {
    const hash = createPinHash('4829');
    expect(verifyPinAgainstHash('4829', hash)).toBe(true);
    expect(verifyPinAgainstHash('0000', hash)).toBe(false);
  });

  it('arms a session, auto-locks after inactivity timeout, and disarms on demand', () => {
    const mgr = new PinAuthManager({
      readOnlyEnforced: false,
      autoLockMs: 5000,
      initialPinHash: createPinHash('2468'),
    });

    const t0 = 1_000_000;
    expect(mgr.isArmed('c1', t0)).toBe(false);

    const armed = mgr.arm('c1', '2468', t0);
    expect(armed.ok).toBe(true);
    expect(mgr.isArmed('c1', t0 + 1000)).toBe(true);

    // Touch extends expiry
    mgr.touch('c1', t0 + 4000);
    expect(mgr.isArmed('c1', t0 + 8000)).toBe(true);

    // Expires after inactivity window
    expect(mgr.isArmed('c1', t0 + 10000)).toBe(false);

    // Manual disarm
    mgr.arm('c1', '2468', t0 + 11000);
    expect(mgr.isArmed('c1', t0 + 11001)).toBe(true);
    mgr.disarm('c1');
    expect(mgr.isArmed('c1', t0 + 11002)).toBe(false);
  });

  it('locks out after repeated failed attempts and blocks arming when readOnlyEnforced is true', () => {
    const mgr = new PinAuthManager({
      readOnlyEnforced: false,
      maxFailedAttempts: 3,
      lockoutMs: 10_000,
      initialPinHash: createPinHash('9999'),
    });

    const t0 = 2_000_000;
    expect(mgr.arm('c1', '1111', t0).ok).toBe(false);
    expect(mgr.arm('c1', '2222', t0 + 100).ok).toBe(false);
    const third = mgr.arm('c1', '3333', t0 + 200);
    expect(third.ok).toBe(false);
    expect(third.session.lockedOutUntil).toBeDefined();

    // Even the right PIN is blocked during cooldown
    expect(mgr.arm('c1', '9999', t0 + 500).ok).toBe(false);
    // Allowed again after cooldown expires
    expect(mgr.arm('c1', '9999', t0 + 12_000).ok).toBe(true);

    // Read-only enforced bridge refuses arming unconditionally
    const ro = new PinAuthManager({
      readOnlyEnforced: true,
      initialPinHash: createPinHash('9999'),
    });
    expect(ro.arm('c1', '9999', t0).ok).toBe(false);
  });
});
