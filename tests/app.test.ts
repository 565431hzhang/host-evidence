import { afterEach, describe, expect, it } from 'vitest';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server/app.js';

const active: { server: Server; stop: () => void }[] = [];
afterEach(async () => { for (const item of active.splice(0)) { item.stop(); await new Promise<void>(resolve => item.server.close(() => resolve())); } });
async function setup() {
  const { app, stop } = createApp({ config: { hosts: [] }, setupIssues: [], env: {}, port: 4318, demoPace: 10 });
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
