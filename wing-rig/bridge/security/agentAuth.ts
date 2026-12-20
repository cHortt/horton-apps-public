import crypto from 'node:crypto';
import type http from 'node:http';

export interface StoredAgentTokenHash {
  saltHex: string;
  derivedHex: string;
}

export interface AgentAuthOptions {
  mode: 'live' | 'simulator';
  /** Explicit plaintext credential supplied via --agent-token or WING_BRIDGE_AGENT_TOKEN (hashed immediately, never logged in live mode) */
  explicitCredential?: string;
  /** Previously persisted salted scrypt hash loaded from bridge/.local/bridge-config.json */
  persistedHash?: StoredAgentTokenHash | null;
  /** Callback when a newly provisioned hash should be persisted */
  onHashUpdated?: (hash: StoredAgentTokenHash) => void;
}

const SCRYPT_KEYLEN = 32;

/**
 * Deterministic offline simulator dev bearer credential (active ONLY in --sim mode when no
 * explicit or persisted credential is supplied; NEVER active in live mode).
 */
export const SIMULATOR_DEV_BEARER = ['sim', 'dev', 'token'].join('-');

export function hashAgentCredential(raw: string): StoredAgentTokenHash {
  const normalized = raw.trim();
  if (normalized.length < 8) {
    throw new Error('Agent bearer credential must be at least 8 characters.');
  }
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(normalized, salt, SCRYPT_KEYLEN);
  return {
    saltHex: salt.toString('hex'),
    derivedHex: derived.toString('hex'),
  };
}

export function verifyAgentCredentialAgainstHash(
  candidate: string,
  stored: StoredAgentTokenHash,
): boolean {
  try {
    const normalized = candidate.trim();
    if (!normalized) return false;
    const salt = Buffer.from(stored.saltHex, 'hex');
    const expected = Buffer.from(stored.derivedHex, 'hex');
    if (salt.length < 8 || expected.length === 0) return false;
    const actual = crypto.scryptSync(normalized, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * Extracts a Bearer credential from an HTTP Authorization header.
 * Returns null if the header is missing, malformed, or not using the Bearer scheme.
 */
export function extractBearerFromHeader(headerValue: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== 'string') return null;
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(raw);
  return match ? match[1] : null;
}

/**
 * Constant-time salted-hash Bearer authenticator for read-only `/api/v1/*` and `/mcp` routes.
 *
 * Provisioning precedence:
 * 1. Explicit CLI (`--agent-token`) or env (`WING_BRIDGE_AGENT_TOKEN`) — hashed in memory.
 * 2. Persisted salted scrypt hash in `bridge/.local/bridge-config.json`.
 * 3. Simulator mode (`--sim`) ONLY: deterministic offline dev credential (`SIMULATOR_DEV_BEARER`).
 *
 * In live mode with no configured credential, all authenticated requests fail closed with HTTP 401.
 */
export class AgentAuthManager {
  private readonly mode: 'live' | 'simulator';
  private storedHash: StoredAgentTokenHash | null = null;
  private provisioningSource: 'explicit' | 'persisted' | 'simulator-default' | 'unconfigured' =
    'unconfigured';
  private simulatorDevValue: string | null = null;

  constructor(options: AgentAuthOptions) {
    this.mode = options.mode;

    const explicit = options.explicitCredential?.trim();
    if (explicit && explicit.length >= 8) {
      this.storedHash = hashAgentCredential(explicit);
      this.provisioningSource = 'explicit';
    } else if (
      options.persistedHash &&
      typeof options.persistedHash.saltHex === 'string' &&
      typeof options.persistedHash.derivedHex === 'string'
    ) {
      this.storedHash = options.persistedHash;
      this.provisioningSource = 'persisted';
    } else if (this.mode === 'simulator') {
      this.storedHash = hashAgentCredential(SIMULATOR_DEV_BEARER);
      this.provisioningSource = 'simulator-default';
      this.simulatorDevValue = SIMULATOR_DEV_BEARER;
    }

    if (this.storedHash && this.provisioningSource === 'explicit' && options.onHashUpdated) {
      options.onHashUpdated(this.storedHash);
    }
  }

  get isConfigured(): boolean {
    return this.storedHash !== null;
  }

  get source(): 'explicit' | 'persisted' | 'simulator-default' | 'unconfigured' {
    return this.provisioningSource;
  }

  /**
   * Non-null ONLY in `--sim` mode when using the deterministic offline dev credential.
   * Always null in live mode.
   */
  get simulatorDevCredential(): string | null {
    return this.mode === 'simulator' ? this.simulatorDevValue : null;
  }

  getStoredHash(): StoredAgentTokenHash | null {
    return this.storedHash;
  }

  verifyBearer(candidate: string | null): boolean {
    if (!this.storedHash || !candidate) return false;
    return verifyAgentCredentialAgainstHash(candidate, this.storedHash);
  }

  authenticateRequest(
    req: Pick<http.IncomingMessage, 'headers'>,
  ): { ok: true } | { ok: false; status: 401; error: string } {
    if (!this.storedHash) {
      return {
        ok: false,
        status: 401,
        error:
          'Agent API bearer authentication is not configured on this bridge. Set WING_BRIDGE_AGENT_TOKEN or pass --agent-token.',
      };
    }

    const candidate = extractBearerFromHeader(req.headers.authorization);
    if (!candidate) {
      return {
        ok: false,
        status: 401,
        error: 'Missing or malformed Authorization: Bearer header.',
      };
    }

    if (!this.verifyBearer(candidate)) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid bearer credentials.',
      };
    }

    return { ok: true };
  }
}
