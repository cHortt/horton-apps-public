import { describe, expect, it, vi } from 'vitest';
import {
  AgentAuthManager,
  SIMULATOR_DEV_BEARER,
  extractBearerFromHeader,
  hashAgentCredential,
  verifyAgentCredentialAgainstHash,
} from './agentAuth';

const TEST_CRED_A = ['booth', 'agent', 'alpha', '2026'].join('-');
const TEST_CRED_B = ['booth', 'agent', 'bravo', '9999'].join('-');

describe('agentAuth (constant-time salted scrypt bearer authentication)', () => {
  it('hashes credentials with unique random salts and verifies via timingSafeEqual', () => {
    const hash1 = hashAgentCredential(TEST_CRED_A);
    const hash2 = hashAgentCredential(TEST_CRED_A);

    expect(hash1.saltHex).not.toBe(hash2.saltHex);
    expect(hash1.derivedHex).not.toBe(hash2.derivedHex);
    expect(verifyAgentCredentialAgainstHash(TEST_CRED_A, hash1)).toBe(true);
    expect(verifyAgentCredentialAgainstHash(TEST_CRED_A, hash2)).toBe(true);
    expect(verifyAgentCredentialAgainstHash(TEST_CRED_B, hash1)).toBe(false);
    expect(verifyAgentCredentialAgainstHash('', hash1)).toBe(false);
    expect(() => hashAgentCredential('short')).toThrow();
  });

  it('extracts Bearer credentials cleanly and rejects non-Bearer or malformed headers', () => {
    expect(extractBearerFromHeader(`Bearer ${TEST_CRED_A}`)).toBe(TEST_CRED_A);
    expect(extractBearerFromHeader(`  bearer   ${TEST_CRED_A}  `)).toBe(TEST_CRED_A);
    expect(extractBearerFromHeader('Basic dXNlcjpwYXNz')).toBeNull();
    expect(extractBearerFromHeader('Bearer')).toBeNull();
    expect(extractBearerFromHeader('Bearer two words')).toBeNull();
    expect(extractBearerFromHeader(undefined)).toBeNull();
  });

  it('fails closed in live mode when unconfigured (never enables simulator dev credential)', () => {
    const mgr = new AgentAuthManager({ mode: 'live' });
    expect(mgr.isConfigured).toBe(false);
    expect(mgr.source).toBe('unconfigured');
    expect(mgr.simulatorDevCredential).toBeNull();

    const missingRes = mgr.authenticateRequest({ headers: {} });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.status).toBe(401);

    const simAttempt = mgr.authenticateRequest({
      headers: { authorization: `Bearer ${SIMULATOR_DEV_BEARER}` },
    });
    expect(simAttempt.ok).toBe(false);
    if (!simAttempt.ok) expect(simAttempt.status).toBe(401);
  });

  it('enables deterministic dev bearer ONLY in simulator mode when no explicit/persisted hash is set', () => {
    const simMgr = new AgentAuthManager({ mode: 'simulator' });
    expect(simMgr.isConfigured).toBe(true);
    expect(simMgr.source).toBe('simulator-default');
    expect(simMgr.simulatorDevCredential).toBe(SIMULATOR_DEV_BEARER);

    expect(
      simMgr.authenticateRequest({
        headers: { authorization: `Bearer ${SIMULATOR_DEV_BEARER}` },
      }),
    ).toEqual({ ok: true });

    const wrongRes = simMgr.authenticateRequest({
      headers: { authorization: `Bearer ${TEST_CRED_B}` },
    });
    expect(wrongRes.ok).toBe(false);
    if (!wrongRes.ok) expect(wrongRes.status).toBe(401);
  });

  it('prefers explicit credential over persisted hash and supports restoring persisted hash in live mode', () => {
    const onHashUpdated = vi.fn();
    const mgrExplicit = new AgentAuthManager({
      mode: 'live',
      explicitCredential: TEST_CRED_A,
      onHashUpdated,
    });
    expect(mgrExplicit.source).toBe('explicit');
    expect(mgrExplicit.simulatorDevCredential).toBeNull();
    expect(onHashUpdated).toHaveBeenCalledTimes(1);

    const savedHash = mgrExplicit.getStoredHash()!;
    expect(savedHash).not.toBeNull();

    // Restart in live mode using only persisted hash from bridge/.local/
    const mgrRestored = new AgentAuthManager({
      mode: 'live',
      persistedHash: savedHash,
    });
    expect(mgrRestored.source).toBe('persisted');
    expect(
      mgrRestored.authenticateRequest({
        headers: { authorization: `Bearer ${TEST_CRED_A}` },
      }),
    ).toEqual({ ok: true });
    expect(
      mgrRestored.authenticateRequest({
        headers: { authorization: `Bearer ${TEST_CRED_B}` },
      }).ok,
    ).toBe(false);
  });
});
