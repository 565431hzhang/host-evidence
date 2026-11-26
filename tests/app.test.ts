import { afterEach, describe, expect, it, vi } from 'vitest';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type AppOptions } from '../src/server/app.js';
import type { Run } from '../src/shared/schema.js';

const active: { server: Server; stop: () => void }[] = [];
afterEach(async () => { for (const item of active.splice(0)) { item.stop(); await new Promise<void>(resolve => item.server.close(() => resolve())); } vi.unstubAllGlobals(); });
async function setup(overrides: Partial<AppOptions> = {}) {
  const { app, stop } = createApp({ config: { hosts: [] }, setupIssues: [], env: {}, port: 4318, demoPace: 10, ...overrides });
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  active.push({ server, stop });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (url: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    const req = httpRequest(base + url, { method: init.method ?? 'GET', headers: { host: '127.0.0.1:4318', ...init.headers as Record<string, string> } }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve(new Response(body, { status: res.statusCode })));
    });
    req.on('error', reject); req.end(init.body as string | undefined);
  });
  const session = await (await request('/api/session')).json();
  const headers = { 'x-session-token': session.token, origin: 'http://127.0.0.1:4318', 'content-type': 'application/json' };
  return { request, headers, session };
}
const liveInput = { mode: 'live', symptom: '502', consent: true, hostId: 'lab', targetId: 'web' };
function liveOptions(provider: 'anthropic' | 'openai-compatible'): Partial<AppOptions> {
  return {
    config: {
      ai: { provider, baseUrl: 'https://model.example.test', model: 'selected-model', auth: 'bearer', apiKeyEnv: 'SELECTED_KEY' },
      hosts: [{ id: 'lab', label: 'Lab', sshAlias: 'never-contact', composeProject: 'lab', nginxConfigs: [], targets: [{ id: 'web', label: 'Web', url: 'http://127.0.0.1/', address: '127.0.0.1' }] }],
    }, env: { SELECTED_KEY: 'synthetic-selected-key' },
  };
}
const finalReport = { summary: 'Insufficient evidence', findings: [], nextSteps: ['Collect more evidence'], unknowns: ['No probes performed'] };
function modelResponse(provider: 'anthropic' | 'openai-compatible') {
  const text = JSON.stringify(finalReport);
  const events = provider === 'anthropic' ? [
    { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: 'selected-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 50 } },
    { type: 'message_stop' },
  ] : [
    { id: 'chat_test', object: 'chat.completion.chunk', created: 1, model: 'selected-model', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'chat_test', object: 'chat.completion.chunk', created: 1, model: 'selected-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  return new Response(events.map(e => `${'type' in e ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('') + (provider === 'openai-compatible' ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } });
}
async function terminalRun(api: Awaited<ReturnType<typeof setup>>, id: string): Promise<Run> {
  let run: Run | undefined;
  await vi.waitFor(async () => {
    run = await (await api.request(`/api/runs/${id}`, { headers: api.headers })).json();
    expect(run!.status).not.toBe('running');
  }, { timeout: 2000, interval: 10 });
  return run!;
}

describe('configured live API integration without external services', () => {
  it.each(['anthropic', 'openai-compatible'] as const)('routes HTTP requests through the real %s SDK adapter', async provider => {
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer synthetic-selected-key');
      expect(JSON.parse(init.body as string).model).toBe('selected-model');
      return modelResponse(provider);
    });
    vi.stubGlobal('fetch', fetchMock);
    const api = await setup(liveOptions(provider));
    expect(api.session.config).toMatchObject({ provider, model: 'selected-model', endpoint: 'https://model.example.test', liveReady: true });
    expect(JSON.stringify(api.session)).not.toContain('synthetic-selected-key');
    const created = await api.request('/api/runs', { method: 'POST', headers: api.headers, body: JSON.stringify(liveInput) });
    expect(created.status).toBe(202);
    const run = await terminalRun(api, (await created.json()).id);
    expect(run).toMatchObject({ mode: 'live', status: 'completed', report: finalReport, evidence: [] });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it.each([{ consent: false }, { hostId: 'other' }, { targetId: 'other' }])('rejects unapproved scope before contacting a model: %j', async changes => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const api = await setup(liveOptions('openai-compatible'));
    const response = await api.request('/api/runs', { method: 'POST', headers: api.headers, body: JSON.stringify({ ...liveInput, ...changes }) });
    expect(response.status).toBe(400); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('preserves live failure without leaking provider response or falling back', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'private-upstream-token', type: 'invalid_api_key' } }), { status: 401, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = await setup(liveOptions('openai-compatible'));
    const created = await (await api.request('/api/runs', { method: 'POST', headers: api.headers, body: JSON.stringify(liveInput) })).json();
    const run = await terminalRun(api, created.id);
    expect(run).toMatchObject({ mode: 'live', status: 'failed' });
    expect(run.report).toBeUndefined(); expect(run.error).toContain('认证');
    expect(JSON.stringify(run)).not.toContain('private-upstream-token');
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it('cancels an in-flight provider request and allows the next investigation', async () => {
    let observedSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn((_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      observedSignal = init.signal;
      init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const api = await setup(liveOptions('openai-compatible'));
    const created = await (await api.request('/api/runs', { method: 'POST', headers: api.headers, body: JSON.stringify(liveInput) })).json();
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    const cancelled = await (await api.request(`/api/runs/${created.id}/cancel`, { method: 'POST', headers: api.headers, body: '{}' })).json();
    expect(cancelled.status).toBe('cancelled'); expect(observedSignal!.aborted).toBe(true);
    const next = await api.request('/api/runs', { method: 'POST', headers: api.headers, body: JSON.stringify({ mode: 'demo', symptom: 'check' }) });
    expect(next.status).toBe(202);
    expect((await terminalRun(api, (await next.json()).id)).status).toBe('completed');
    expect((await terminalRun(api, created.id)).report).toBeUndefined();
  });
});

describe('local API boundaries', () => {
  it('rejects foreign Host and Origin and cross-site fetches', async () => {
    const { request } = await setup();
    const attempts: Record<string, string>[] = [{ host: 'attacker.example:4318' }, { origin: 'https://attacker.example' }, { 'sec-fetch-site': 'cross-site' }];
    for (const headers of attempts) {
      expect((await request('/api/session', { headers })).status).toBe(403);
    }
  });
  it('protects run API with token, JSON and same origin', async () => {
    const { request, headers } = await setup();
    expect((await request('/api/runs/missing')).status).toBe(401);
    expect((await request('/api/runs', { method: 'POST', headers: { 'x-session-token': headers['x-session-token'] } })).status).toBe(403);
    expect((await request('/api/runs', { method: 'POST', headers, body: '{bad' })).status).toBe(400);
  });
  it('does not silently fall back to demo when live credentials are missing', async () => {
    const { request, headers, session } = await setup();
    expect(session.config.liveReady).toBe(false);
    const response = await request('/api/runs', { method: 'POST', headers, body: JSON.stringify({ mode: 'live', symptom: '502', consent: true }) });
    expect(response.status).toBe(400);
  });
  it('runs a labelled demo and returns valid evidence', async () => {
    const { request, headers } = await setup();
    const created = await request('/api/runs', { method: 'POST', headers, body: JSON.stringify({ mode: 'demo', symptom: '502', scenario: 'upstream' }) });
    expect(created.status).toBe(202);
    let run = await created.json();
    for (let attempt = 0; attempt < 30 && run.status === 'running'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      run = await (await request(`/api/runs/${run.id}`, { headers })).json();
    }
    expect(run.status).toBe('completed');
    expect(run.mode).toBe('demo');
    expect(run.evidence).toHaveLength(4);
    expect(run.report.findings[0].confidence).toBe('hypothesis');
  });
  it('cancels and does not allow concurrent runs', async () => {
    const { request, headers } = await setup();
    const body = JSON.stringify({ mode: 'demo', symptom: '502' });
    const run = await (await request('/api/runs', { method: 'POST', headers, body })).json();
    expect((await request('/api/runs', { method: 'POST', headers, body })).status).toBe(409);
    const cancelled = await (await request(`/api/runs/${run.id}/cancel`, { method: 'POST', headers, body: '{}' })).json();
    expect(cancelled.status).toBe('cancelled');
    expect((await request('/api/repair', { method: 'POST', headers, body: '{}' })).status).toBe(404);
  });
});
