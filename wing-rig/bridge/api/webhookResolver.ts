import crypto from 'node:crypto';
import { enforceIntentSafetyCaps } from '../../src/mix/resolver';
import type {
  MixClarificationOption,
  MixIntentAction,
  MixIntentContext,
  MixIntentResolver,
  MixResolveResult,
  MixSourceKind,
} from '../../src/mix/types';

export interface WebhookLlmResolverOptions {
  /** Private webhook URL from env/config (never committed to repo) */
  url?: string;
  /** Shared HMAC-SHA256 signing secret from env/config (never committed to repo) */
  signingSecret?: string;
  /** Request timeout in ms (default 4000) */
  timeoutMs?: number;
  /** Optional custom fetch implementation for unit tests */
  fetchImpl?: typeof fetch;
}

/**
 * Computes HMAC-SHA256 signature over `${timestampMs}.${rawBody}` for webhook verification.
 */
export function signWebhookPayload(
  secret: string,
  timestampMs: string,
  rawBody: string,
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestampMs}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

function parseWebhookAction(raw: unknown): MixIntentAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'undo') {
    return {
      type: 'undo',
      ...(typeof obj.rollbackId === 'string' ? { rollbackId: obj.rollbackId } : {}),
    };
  }
  if (obj.type === 'reset_session') {
    return { type: 'reset_session' };
  }
  const kind: MixSourceKind | null =
    obj.kind === 'ch' || obj.kind === 'aux' ? obj.kind : null;
  const index = typeof obj.index === 'number' && Number.isInteger(obj.index) ? obj.index : null;
  if (!kind || index === null) return null;
  const sourceId = typeof obj.sourceId === 'string' ? obj.sourceId : `${kind}:${index}`;

  if (obj.type === 'adjust_send' && typeof obj.deltaDb === 'number' && Number.isFinite(obj.deltaDb)) {
    return {
      type: 'adjust_send',
      sourceId,
      kind,
      index,
      deltaDb: obj.deltaDb,
    };
  }

  if (obj.type === 'set_send') {
    const levelDb =
      typeof obj.levelDb === 'number' && Number.isFinite(obj.levelDb) ? obj.levelDb : undefined;
    const on = typeof obj.on === 'boolean' ? obj.on : undefined;
    if (levelDb === undefined && on === undefined) return null;
    return {
      type: 'set_send',
      sourceId,
      kind,
      index,
      ...(levelDb !== undefined ? { levelDb } : {}),
      ...(on !== undefined ? { on } : {}),
    };
  }

  return null;
}

/**
 * Signed Webhook LLM fallback resolver.
 * Invoked ONLY when LocalRuleResolver (and any LocalLlmResolver) returns `unresolved`.
 * Every returned action still passes through enforceIntentSafetyCaps (±6 dB cap, +3 dB ceiling)
 * and the bridge's Hard Per-Bus Sandbox Validator before touching the console.
 */
export class WebhookLlmResolver implements MixIntentResolver {
  readonly name = 'webhook' as const;
  private readonly url?: string;
  private readonly signingSecret?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WebhookLlmResolverOptions = {}) {
    this.url = options.url?.trim() || undefined;
    this.signingSecret = options.signingSecret?.trim() || undefined;
    this.timeoutMs = Math.max(500, Math.min(15_000, options.timeoutMs ?? 4000));
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    return Boolean(this.url && this.signingSecret);
  }

  async resolve(requestText: string, ctx: MixIntentContext): Promise<MixResolveResult> {
    if (!this.url || !this.signingSecret) {
      return {
        status: 'unresolved',
        message: 'No webhook fallback configured for unrecognized mix requests.',
        resolver: 'webhook',
      };
    }

    const payload = {
      version: 1,
      busIndex: ctx.busIndex,
      busName: ctx.busName,
      requestText,
      meSourceIds: ctx.meSourceIds,
      stepSizeDb: ctx.stepSizeDb ?? 2,
      sources: ctx.sources
        .filter((s) => !s.isUnused)
        .map((s) => ({
          id: s.id,
          kind: s.kind,
          index: s.index,
          name: s.name,
          levelDb: ctx.sends[s.id]?.levelDb,
          on: ctx.sends[s.id]?.on,
        })),
    };

    const rawBody = JSON.stringify(payload);
    const timestampMs = String(Date.now());
    const signature = signWebhookPayload(this.signingSecret, timestampMs, rawBody);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Wing-Timestamp': timestampMs,
          'X-Wing-Signature-256': signature,
        },
        body: rawBody,
        signal: controller.signal,
      });

      if (!response.ok) {
        return {
          status: 'unresolved',
          message: `Webhook fallback returned HTTP ${response.status}.`,
          resolver: 'webhook',
        };
      }

      const data = (await response.json()) as Record<string, unknown>;
      if (data.status === 'ambiguous' && typeof data.prompt === 'string' && Array.isArray(data.options)) {
        const options: MixClarificationOption[] = [];
        for (const opt of data.options) {
          if (
            opt &&
            typeof opt === 'object' &&
            typeof (opt as Record<string, unknown>).label === 'string' &&
            typeof (opt as Record<string, unknown>).resolvedPrompt === 'string'
          ) {
            const o = opt as Record<string, unknown>;
            options.push({
              label: o.label as string,
              sourceIds: Array.isArray(o.sourceIds)
                ? o.sourceIds.filter((s): s is string => typeof s === 'string')
                : [],
              resolvedPrompt: o.resolvedPrompt as string,
            });
          }
        }
        if (options.length > 0) {
          return {
            status: 'ambiguous',
            prompt: data.prompt,
            options,
            resolver: 'webhook',
          };
        }
      }

      if (data.status === 'resolved' && Array.isArray(data.actions)) {
        const parsedActions = data.actions
          .map(parseWebhookAction)
          .filter((a): a is MixIntentAction => a !== null);

        const { actions, notes } = enforceIntentSafetyCaps(parsedActions, ctx);
        if (actions.length > 0) {
          return {
            status: 'resolved',
            actions,
            explanation:
              typeof data.explanation === 'string' && data.explanation.trim()
                ? data.explanation.trim()
                : 'Applied webhook fallback mix adjustment.',
            resolver: 'webhook',
            ...(notes.length > 0 ? { notes } : {}),
          };
        }
      }

      return {
        status: 'unresolved',
        message:
          typeof data.message === 'string' && data.message.trim()
            ? data.message.trim()
            : 'Webhook fallback could not resolve that mix request.',
        resolver: 'webhook',
      };
    } catch (err) {
      return {
        status: 'unresolved',
        message:
          err instanceof Error && err.name === 'AbortError'
            ? 'Webhook fallback timed out.'
            : 'Webhook fallback was unreachable.',
        resolver: 'webhook',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
