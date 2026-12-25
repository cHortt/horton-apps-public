import { describe, expect, it } from 'vitest';
import { createDemoBusSnapshot, createDemoSources } from '../../src/mix/demoData';
import { MIX_EAR_SAFETY_MAX_DB } from '../../src/mix/sandbox';
import { WebhookLlmResolver, signWebhookPayload } from './webhookResolver';

describe('WebhookLlmResolver (signed HMAC-SHA256 fallback)', () => {
  const sources = createDemoSources();
  const snap = createDemoBusSnapshot(3, sources);
  const ctx = {
    busIndex: 3,
    busName: 'Keys',
    sources,
    sends: snap.sends,
    meSourceIds: ['ch:15'],
    stepSizeDb: 2,
  };

  it('returns unresolved cleanly when webhook URL or secret is unconfigured', async () => {
    const resolver = new WebhookLlmResolver({});
    expect(resolver.isConfigured).toBe(false);
    const res = await resolver.resolve('make it sit nicer', ctx);
    expect(res.status).toBe('unresolved');
    expect(res.resolver).toBe('webhook');
  });

  it('signs outbound requests with HMAC-SHA256 and enforces ±6 dB cap + +3 dB ceiling on returned actions', async () => {
    let capturedSig = '';
    let capturedTs = '';
    let capturedBody = '';
    const testSecret = 'ephemeral-unit-test-hmac-key';

    const fakeFetch: typeof fetch = async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      capturedSig = headers['X-Wing-Signature-256'];
      capturedTs = headers['X-Wing-Timestamp'];
      capturedBody = String(init?.body ?? '');

      return new Response(
        JSON.stringify({
          status: 'resolved',
          explanation: 'Lift Keys and trim Bass',
          actions: [
            // Attempt an unsafe +12 dB jump to verify safety cap enforcement on webhook output
            { type: 'adjust_send', sourceId: 'ch:15', kind: 'ch', index: 15, deltaDb: 12 },
            { type: 'adjust_send', sourceId: 'ch:9', kind: 'ch', index: 9, deltaDb: -2 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    ctx.sends['ch:15'].levelDb = 0;
    ctx.sends['ch:9'].levelDb = -6;

    const resolver = new WebhookLlmResolver({
      url: 'https://webhook.example.invalid/mix-resolve',
      signingSecret: testSecret,
      fetchImpl: fakeFetch,
    });

    const res = await resolver.resolve('help keys pop over bass', ctx);
    expect(capturedTs).toMatch(/^\d+$/);
    expect(capturedSig).toBe(signWebhookPayload(testSecret, capturedTs, capturedBody));
    expect(res.status).toBe('resolved');
    if (res.status === 'resolved') {
      expect(res.resolver).toBe('webhook');
      expect(res.actions).toEqual([
        expect.objectContaining({ sourceId: 'ch:15', levelDb: MIX_EAR_SAFETY_MAX_DB }),
        expect.objectContaining({ sourceId: 'ch:9', levelDb: -8 }),
      ]);
      expect(res.notes?.length).toBeGreaterThan(0);
    }
  });
});
