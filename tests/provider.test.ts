import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagnose } from '../src/server/providers/anthropic.js';
import type { Evidence } from '../src/shared/schema.js';
import type { ProbeContext } from '../src/server/types.js';

const target = { id: 'web', label: 'Web', url: 'http://web.example.test/', address: '192.0.2.10' };
const context: ProbeContext = { host: { id: 'lab', label: 'Lab', sshAlias: 'lab', composeProject: 'lab', targets: [target], nginxConfigs: [] }, target, includeLogs: false, signal: new AbortController().signal };
const item: Evidence = { id: 'E1', kind: 'containers', text: 'No containers discovered.', collectedAt: '2026-01-01T00:00:00Z', vantage: 'test', status: 'ok', truncated: false, redacted: false };
const report = { summary: 'No evidence of a running app', findings: [], nextSteps: ['Check selected project'], unknowns: ['HTTP not tested'] };

function response(block: Record<string, unknown>, stopReason = 'end_turn'): Response {
  const events = [
    { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: block.type === 'tool_use' ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 50 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe('official SDK adapter contract (no external API)', () => {
  it.each(['api-key', 'bearer', 'none'] as const)('uses only explicit Anthropic %s authentication and endpoint', async auth => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-secret');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ambient-token');
    const requests: { url: string; headers: Headers; body: any; redirect?: RequestRedirect }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
      requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body as string), redirect: init.redirect });
      return response({ type: 'text', text: JSON.stringify(report) });
    }));
    await diagnose({ model: 'custom-model', baseUrl: 'https://models.example.test', auth, apiKey: auth === 'none' ? undefined : 'selected-key', symptom: 'down', context, collector: { collect: async () => item }, onEvidence: () => {}, onProgress: () => {} });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://models.example.test/v1/messages?beta=true');
    expect(requests[0].body.model).toBe('custom-model');
    expect(requests[0].redirect).toBe('error');
    expect(requests[0].headers.get('x-api-key')).toBe(auth === 'api-key' ? 'selected-key' : null);
    expect(requests[0].headers.get('authorization')).toBe(auth === 'bearer' ? 'Bearer selected-key' : null);
  });
  it('uses tools then validates the JSON result', async () => {
    const bodies: any[] = [];
    const client = new Anthropic({ apiKey: 'synthetic-test-key', maxRetries: 0, fetch: async (_url, init) => {
      bodies.push(JSON.parse(init!.body as string));
      return bodies.length === 1 ? response({ type: 'tool_use', id: 'tool_1', name: 'inspect', input: { probe: { kind: 'containers' } } }, 'tool_use') : response({ type: 'text', text: JSON.stringify(report) });
    } });
    const collect = vi.fn(async () => item);
    const onEvidence = vi.fn();
    expect(await diagnose({ model: 'claude-sonnet-5', symptom: 'site down', context, collector: { collect }, onEvidence, onProgress: () => {}, client })).toEqual(report);
    expect(collect).toHaveBeenCalledOnce();
    expect(onEvidence).toHaveBeenCalledWith(item);
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1].messages)).toContain('No containers discovered.');
  });
  it.each(['max_tokens', 'refusal'])('never executes tools after %s', async stop => {
    const client = new Anthropic({ apiKey: 'synthetic-test-key', maxRetries: 0, fetch: async () => response({ type: 'tool_use', id: 'tool_1', name: 'inspect', input: { probe: { kind: 'containers' } } }, stop) });
    const collect = vi.fn(async () => item);
    await expect(diagnose({ model: 'claude-sonnet-5', symptom: 'site down', context, collector: { collect }, onEvidence: () => {}, onProgress: () => {}, client })).rejects.toThrow('截断');
    expect(collect).not.toHaveBeenCalled();
  });
  it('rejects invented citations even with well-formed JSON', async () => {
    const client = new Anthropic({ apiKey: 'synthetic-test-key', maxRetries: 0, fetch: async () => response({ type: 'text', text: JSON.stringify({ ...report, findings: [{ title: 'fake', confidence: 'supported', explanation: 'fake', evidenceIds: ['invented'] }] }) }) });
    await expect(diagnose({ model: 'claude-sonnet-5', symptom: 'site down', context, collector: { collect: async () => item }, onEvidence: () => {}, onProgress: () => {}, client })).rejects.toThrow('校验');
  });
  it('does not dispatch after cancellation', async () => {
    const abort = new AbortController(); abort.abort();
    const collect = vi.fn(async () => item);
    const client = new Anthropic({ apiKey: 'synthetic-test-key', maxRetries: 0, fetch: async () => response({ type: 'text', text: JSON.stringify(report) }) });
    await expect(diagnose({ model: 'claude-sonnet-5', symptom: 'site down', context: { ...context, signal: abort.signal }, collector: { collect }, onEvidence: () => {}, onProgress: () => {}, client })).rejects.toThrow();
    expect(collect).not.toHaveBeenCalled();
  });
});
