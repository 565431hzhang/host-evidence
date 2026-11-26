import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagnose } from '../src/server/providers/openai.js';
import type { DiagnoseOptions } from '../src/server/providers/common.js';
import type { Evidence } from '../src/shared/schema.js';
import type { ProbeContext } from '../src/server/types.js';

const target = { id: 'web', label: 'Web', url: 'http://web.example.test/', address: '192.0.2.10' };
const context: ProbeContext = {
  host: { id: 'lab', label: 'Lab', sshAlias: 'lab', composeProject: 'lab', targets: [target], nginxConfigs: [] },
  target, includeLogs: false, signal: new AbortController().signal,
};
const evidence: Evidence = {
  id: 'E1', kind: 'containers', text: 'No containers discovered.',
  collectedAt: '2026-01-01T00:00:00Z', vantage: 'test', status: 'ok', truncated: false, redacted: false,
};
const report = { summary: 'No evidence of a running app', findings: [], nextSteps: ['Check selected project'], unknowns: ['HTTP not tested'] };
const finding = { title: 'Observation', confidence: 'supported', explanation: 'Observed result', evidenceIds: ['E1'] };
type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };
function tool(id = 'call_1', args: unknown = { probe: { kind: 'containers' } }, name = 'inspect'): Call {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

// Real SDK stream accumulation, including arguments fragmented across SSE events.
function response({ calls = [], text, finish = calls.length ? 'tool_calls' : 'stop', refusal }: {
  calls?: Call[]; text?: string; finish?: string; refusal?: string;
} = {}): Response {
  const chunk = (delta: Record<string, unknown>, reason: string | null = null) => ({
    id: 'chat_test', object: 'chat.completion.chunk', created: 1, model: 'custom-model',
    choices: [{ index: 0, delta, finish_reason: reason }],
  });
  const events = [chunk({ role: 'assistant', content: '' })];
  if (text !== undefined) {
    const mid = Math.floor(text.length / 2);
    events.push(chunk({ content: text.slice(0, mid) }), chunk({ content: text.slice(mid) }));
  }
  if (refusal !== undefined) events.push(chunk({ refusal }));
  calls.forEach((call, index) => {
    const mid = Math.floor(call.function.arguments.length / 2);
    events.push(chunk({ tool_calls: [{ index, ...call, function: { name: call.function.name, arguments: call.function.arguments.slice(0, mid) } }] }));
    events.push(chunk({ tool_calls: [{ index, function: { arguments: call.function.arguments.slice(mid) } }] }));
  });
  events.push(chunk({}, finish));
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}
function harness(replies: (() => Response)[]) {
  const bodies: Record<string, any>[] = [];
  const fetch = vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
    bodies.push(JSON.parse(init!.body as string));
    const reply = replies[bodies.length - 1];
    if (!reply) throw new Error('Unexpected extra model request');
    return reply();
  });
  const client = new OpenAI({ apiKey: 'synthetic-test-key', baseURL: 'https://model.example.test/v1', fetch, maxRetries: 0 });
  const collect = vi.fn(async () => evidence);
  const onEvidence = vi.fn();
  const options: DiagnoseOptions & { client: OpenAI } = {
    model: 'custom-model', symptom: 'site down', context, collector: { collect }, onEvidence, onProgress: vi.fn(), client,
  };
  return { options, bodies, fetch, collect, onEvidence };
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('OpenAI-compatible official SDK adapter (fake HTTP only)', () => {
  it('streams a complete tool roundtrip and preserves assistant calls and results', async () => {
    const finalReport = { ...report, findings: [finding] };
    const h = harness([
      () => response({ calls: [tool()], text: 'Inspecting approved target.' }),
      () => response({ text: JSON.stringify(finalReport) }),
    ]);
    expect(await diagnose(h.options)).toEqual(finalReport);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(String(h.fetch.mock.calls[0][0])).toBe('https://model.example.test/v1/chat/completions');
    expect(h.bodies[0]).toMatchObject({ model: 'custom-model', stream: true, tools: [{ type: 'function', function: { name: 'inspect' } }] });
    expect(h.bodies[0].tools[0].function.parameters.properties.probe).toBeDefined();
    expect(h.bodies[1].messages.slice(-2)).toEqual([
      { role: 'assistant', content: 'Inspecting approved target.', tool_calls: [tool()] },
      { role: 'tool', tool_call_id: 'call_1', content: JSON.stringify(evidence) },
    ]);
    expect(h.collect).toHaveBeenCalledExactlyOnceWith({ kind: 'containers' });
    expect(h.onEvidence).toHaveBeenCalledExactlyOnceWith(evidence);
  });

  it.each(['api-key', 'bearer', 'none'] as const)('uses configured endpoint/model and %s auth without redirect following', async auth => {
    vi.stubEnv('OPENAI_API_KEY', 'must-not-use-environment-key');
    vi.stubEnv('OPENAI_BASE_URL', 'https://must-not-use.example.test/');
    const fetch = vi.fn(async () => response({ text: JSON.stringify(report) }));
    vi.stubGlobal('fetch', fetch);
    const h = harness([]);
    const { client: _client, ...options } = h.options;
    expect(await diagnose({ ...options, baseUrl: 'https://gateway.example.test/custom/v1', apiKey: 'configured-key', auth, model: 'operator/model-v2' })).toEqual(report);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe('https://gateway.example.test/custom/v1/chat/completions');
    expect(JSON.parse(init.body as string).model).toBe('operator/model-v2');
    expect(new Headers(init.headers).get('Authorization')).toBe(auth === 'none' ? null : 'Bearer configured-key');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('never silently takes an API key from the environment', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'must-not-use-environment-key');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { client: _client, ...options } = harness([]).options;
    await expect(diagnose(options)).rejects.toThrow('密钥');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid JSON', tool('bad', '{')],
    ['unknown probe', tool('bad', { probe: { kind: 'shell', command: 'anything' } })],
    ['extra arguments', tool('bad', { probe: { kind: 'disk' }, extra: true })],
    ['extra probe arguments', tool('bad', { probe: { kind: 'http', url: 'http://elsewhere.test' } })],
    ['invalid resource ID', tool('bad', { probe: { kind: 'container_logs', resourceId: '../../anything' } })],
    ['unknown tool', tool('bad', { probe: { kind: 'disk' } }, 'shell')],
    ['duplicate ID', tool('call_1')],
    ['blank ID', tool(' ')],
  ])('validates all calls before any execution: %s', async (_label, bad) => {
    const h = harness([() => response({ calls: [tool(), bad as Call] })]);
    await expect(diagnose(h.options)).rejects.toThrow();
    expect(h.collect).not.toHaveBeenCalled();
    expect(h.onEvidence).not.toHaveBeenCalled();
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it('rejects IDs reused across turns without partially executing the next turn', async () => {
    const h = harness([
      () => response({ calls: [tool('old')] }),
      () => response({ calls: [tool('new'), tool('old')] }),
    ]);
    await expect(diagnose(h.options)).rejects.toThrow('校验');
    expect(h.collect).toHaveBeenCalledOnce();
  });

  it.each(['length', 'content_filter', 'stop', 'function_call'])('never executes tool calls with finish reason %s', async finish => {
    const h = harness([() => response({ calls: [tool()], finish })]);
    await expect(diagnose(h.options)).rejects.toThrow();
    expect(h.collect).not.toHaveBeenCalled();
  });

  it('rejects refusal text even alongside otherwise valid tool calls', async () => {
    const h = harness([() => response({ calls: [tool()], refusal: 'Cannot comply.' })]);
    await expect(diagnose(h.options)).rejects.toThrow();
    expect(h.collect).not.toHaveBeenCalled();
  });

  it.each(['length', 'content_filter', 'tool_calls'])('does not accept final JSON with finish reason %s', async finish => {
    const h = harness([() => response({ text: JSON.stringify(report), finish })]);
    await expect(diagnose(h.options)).rejects.toThrow();
  });

  it('reserves the sixth model turn for the report', async () => {
    const h = harness(Array.from({ length: 6 }, (_, i) => () => response({ calls: [tool(`call_${i}`)] })));
    await expect(diagnose(h.options)).rejects.toThrow('预算');
    expect(h.fetch).toHaveBeenCalledTimes(6);
    expect(h.collect).toHaveBeenCalledTimes(5);
  });

  it('accepts a complete report on the sixth turn', async () => {
    const h = harness([
      ...Array.from({ length: 5 }, (_, i) => () => response({ calls: [tool(`call_${i}`)] })),
      () => response({ text: JSON.stringify(report) }),
    ]);
    expect(await diagnose(h.options)).toEqual(report);
    expect(h.fetch).toHaveBeenCalledTimes(6);
  });

  it('rejects an over-budget first turn without executing any calls', async () => {
    const h = harness([() => response({ calls: Array.from({ length: 13 }, (_, i) => tool(`call_${i}`)) })]);
    await expect(diagnose(h.options)).rejects.toThrow('预算');
    expect(h.collect).not.toHaveBeenCalled();
  });

  it('validates the cumulative budget before executing any call in the next turn', async () => {
    const h = harness([
      () => response({ calls: Array.from({ length: 11 }, (_, i) => tool(`call_${i}`)) }),
      () => response({ calls: [tool('call_11'), tool('call_12')] }),
    ]);
    await expect(diagnose(h.options)).rejects.toThrow('预算');
    expect(h.collect).toHaveBeenCalledTimes(11);
  });

  it('allows exactly twelve probes followed by a report', async () => {
    const h = harness([
      () => response({ calls: Array.from({ length: 12 }, (_, i) => tool(`call_${i}`)) }),
      () => response({ text: JSON.stringify(report) }),
    ]);
    expect(await diagnose(h.options)).toEqual(report);
    expect(h.collect).toHaveBeenCalledTimes(12);
  });

  it('does not dispatch anything if already cancelled', async () => {
    const abort = new AbortController(); abort.abort();
    const h = harness([]);
    await expect(diagnose({ ...h.options, context: { ...context, signal: abort.signal } })).rejects.toThrow();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.collect).not.toHaveBeenCalled();
  });

  it('propagates cancellation to an in-flight SDK request', async () => {
    const abort = new AbortController();
    const h = harness([]);
    let requestSignal: AbortSignal | null | undefined;
    const fetch = vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
      requestSignal = init?.signal;
      abort.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    const client = new OpenAI({ apiKey: 'synthetic-test-key', fetch, maxRetries: 0 });
    await expect(diagnose({ ...h.options, client, context: { ...context, signal: abort.signal } })).rejects.toThrow();
    expect(requestSignal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(h.collect).not.toHaveBeenCalled();
  });

  it('stops after a cancelled collector without publishing evidence or executing later calls', async () => {
    const abort = new AbortController();
    const h = harness([() => response({ calls: [tool('one'), tool('two')] })]);
    h.collect.mockImplementation(async () => { abort.abort(); return evidence; });
    await expect(diagnose({ ...h.options, context: { ...context, signal: abort.signal } })).rejects.toThrow();
    expect(h.collect).toHaveBeenCalledOnce();
    expect(h.onEvidence).not.toHaveBeenCalled();
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it('checks cancellation after progress callbacks before collecting', async () => {
    const abort = new AbortController();
    const h = harness([() => response({ calls: [tool()] })]);
    await expect(diagnose({ ...h.options, context: { ...context, signal: abort.signal }, onProgress: text => {
      if (text.includes('正在检查')) abort.abort();
    } })).rejects.toThrow();
    expect(h.collect).not.toHaveBeenCalled();
  });

  it('rejects invented evidence citations', async () => {
    const h = harness([() => response({ text: JSON.stringify({ ...report, findings: [finding] }) })]);
    await expect(diagnose(h.options)).rejects.toThrow('校验');
  });

  it('rejects a supported finding citing only a failed check', async () => {
    const h = harness([
      () => response({ calls: [tool()] }),
      () => response({ text: JSON.stringify({ ...report, findings: [finding] }) }),
    ]);
    h.collect.mockResolvedValue({ ...evidence, status: 'error' });
    await expect(diagnose(h.options)).rejects.toThrow('校验');
  });

  it('parses JSON before recursively redacting string values', async () => {
    const h = harness([
      () => response({ calls: [tool()] }),
      () => response({ text: '```json\n' + JSON.stringify({
        ...report, summary: 'Authorization: Bearer synthetic-secret',
        findings: [{ ...finding, explanation: 'password="test-password"' }],
        nextSteps: ['Inspect https://web.example.test/?token=hidden'],
        unknowns: ['Cookie: session=hidden'],
      }) + '\n```' }),
    ]);
    const result = await diagnose(h.options);
    expect(result.summary).toBe('Authorization: [REDACTED]');
    expect(result.findings[0].explanation).toBe('password=[REDACTED]');
    expect(result.findings[0].evidenceIds).toEqual(['E1']);
    expect(result.nextSteps).toEqual(['Inspect https://web.example.test/?[REDACTED]']);
    expect(result.unknowns).toEqual(['Cookie: [REDACTED]']);
  });

  it.each(['not JSON', JSON.stringify({ ...report, unknowns: [] })])('rejects invalid report output', async text => {
    const h = harness([() => response({ text })]);
    await expect(diagnose(h.options)).rejects.toThrow('校验');
  });

  it('fails closed on unsupported HTTP responses without retries or fallback', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Tools unsupported' } }), {
      status: 503, headers: { 'Content-Type': 'application/json' },
    }));
    const h = harness([]);
    const client = new OpenAI({ apiKey: 'synthetic-test-key', fetch, maxRetries: 2 });
    await expect(diagnose({ ...h.options, client })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
    expect(h.collect).not.toHaveBeenCalled();
    expect(h.onEvidence).not.toHaveBeenCalled();
  });
});
