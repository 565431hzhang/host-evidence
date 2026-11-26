import { describe, expect, it, vi } from 'vitest';
import { buildHttpCommand, createCollector, isSafePinnedAddress, MAX_PROBES, RUN_OUTPUT_LIMIT } from '../src/server/probes.js';
import type { ProbeContext } from '../src/server/types.js';
import type { CommandResult, Transport } from '../src/server/ssh.js';
import type { Probe } from '../src/shared/schema.js';

const id = 'a'.repeat(64);
const other = 'b'.repeat(64);
const ok = (stdout: string, stderr = ''): CommandResult => ({ stdout, stderr, code: 0, truncated: false });
const discovery = ok(`"${id}"\t"app-web-1"\t"running"\n`);
function context(includeLogs = false): ProbeContext {
  const target = { id: 'web', label: 'Web', url: 'http://app.test/health', address: '127.0.0.1' };
  return { host: { id: 'h', label: 'Host', sshAlias: 'host', composeProject: 'app', targets: [target], nginxConfigs: [{ id: 'site', path: '/etc/nginx/conf.d/app.conf' }] }, target, includeLogs, signal: new AbortController().signal };
}
const state = { project: 'app', status: 'running', running: true, paused: false, restarting: false, oomKilled: false, dead: false, exitCode: 0, startedAt: '2026-01-01', finishedAt: '', health: 'healthy', restartCount: 3,
  networks: [{ name: 'app_default', ipv4: '172.18.0.2', ipv6: '', secret: 'hidden' }],
  publishedPorts: [{ containerPort: '80/tcp', hostIp: '0.0.0.0', hostPort: '8080', secret: 'hidden' }] };

describe('fixed collector', () => {
  it('discovers only via the project filter and refuses undiscovered/prefix IDs', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(discovery);
    const collector = createCollector(context(), { transport });
    expect((await collector.collect({ kind: 'container_state', resourceId: id })).status).toBe('unsupported');
    expect(transport).not.toHaveBeenCalled();
    const result = await collector.collect({ kind: 'containers' });
    expect(result.status).toBe('ok'); expect(result.text).toContain(id);
    expect(transport.mock.calls[0][1]).toContain('label=com.docker.compose.project=app');
    expect(transport.mock.calls[0][1]).toContain('--no-trunc');
    expect((await collector.collect({ kind: 'container_state', resourceId: other })).status).toBe('unsupported');
    expect((await collector.collect({ kind: 'container_state', resourceId: id.slice(0, 12) })).status).toBe('unsupported');
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('rechecks project and emits only narrow inspect fields', async () => {
    const transport = vi.fn<Transport>().mockResolvedValueOnce(discovery).mockResolvedValueOnce(ok(JSON.stringify({ ...state, Config: { Env: ['PASSWORD=hidden'] }, Health: { Log: ['hidden'] } })));
    const collector = createCollector(context(), { transport });
    await collector.collect({ kind: 'containers' });
    const result = await collector.collect({ kind: 'container_state', resourceId: id });
    expect(result.status).toBe('ok'); expect(result.text).not.toMatch(/hidden|Env|Log/);
    expect(JSON.parse(result.text)).toMatchObject({ restartCount: 3, networks: [{ name: 'app_default', ipv4: '172.18.0.2', ipv6: '' }], publishedPorts: [{ containerPort: '80/tcp', hostIp: '0.0.0.0', hostPort: '8080' }] });
    const command = transport.mock.calls[1][1].join(' ');
    expect(command).toContain('with (index .State "Health")'); expect(command).not.toContain('.State.Health'); expect(command).not.toContain('{{json .State}}'); expect(command).not.toContain('.Config.Env');
  });
  it('bounds selected network and published port collections', async () => {
    const transport = vi.fn<Transport>().mockResolvedValueOnce(discovery).mockResolvedValueOnce(ok(JSON.stringify({ ...state, networks: Array.from({ length: 40 }, () => state.networks[0]), publishedPorts: Array.from({ length: 140 }, () => state.publishedPorts[0]) })));
    const collector = createCollector(context(), { transport });
    await collector.collect({ kind: 'containers' });
    const result = await collector.collect({ kind: 'container_state', resourceId: id });
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    const data = JSON.parse(result.text);
    expect(data.networks).toHaveLength(32); expect(data.publishedPorts).toHaveLength(128); expect(result.text).not.toContain('hidden');
  });
  it('requires log consent then rechecks scope before any log read', async () => {
    const transport = vi.fn<Transport>().mockResolvedValueOnce(discovery);
    const collector = createCollector(context(), { transport });
    await collector.collect({ kind: 'containers' });
    expect((await collector.collect({ kind: 'container_logs', resourceId: id })).status).toBe('unsupported');
    expect(transport).toHaveBeenCalledTimes(1);
    const allowed = vi.fn<Transport>().mockResolvedValueOnce(discovery).mockResolvedValueOnce(ok('"other-project"'));
    const second = createCollector(context(true), { transport: allowed });
    await second.collect({ kind: 'containers' });
    expect((await second.collect({ kind: 'container_logs', resourceId: id })).status).toBe('unsupported');
    expect(allowed).toHaveBeenCalledTimes(2);
  });
  it('reads bounded timestamped logs and redacts both streams', async () => {
    const transport = vi.fn<Transport>().mockResolvedValueOnce(discovery).mockResolvedValueOnce(ok('"app"')).mockResolvedValueOnce(ok('password=hidden', 'Bearer hidden2'));
    const collector = createCollector(context(true), { transport });
    await collector.collect({ kind: 'containers' });
    const result = await collector.collect({ kind: 'container_logs', resourceId: id });
    expect(result.status).toBe('ok'); expect(result.redacted).toBe(true); expect(result.text).not.toContain('hidden');
    expect(transport.mock.calls[2][1]).toEqual(['docker', 'logs', '--timestamps', '--since', '15m', '--tail', '80', id]);
    expect(transport.mock.calls[2][2].maxOutputBytes).toBe(65536 - Buffer.byteLength('"app"'));
  });
  it('cancels queued probes and rejects post-abort transport success', async () => {
    const controller = new AbortController();
    const transport = vi.fn<Transport>().mockImplementation(async () => { controller.abort(); return ok('must not appear'); });
    const collector = createCollector({ ...context(), signal: controller.signal }, { transport });
    const results = await Promise.all([collector.collect({ kind: 'disk' }), collector.collect({ kind: 'disk' })]);
    expect(transport).toHaveBeenCalledTimes(1);
    for (const result of results) { expect(result.status).toBe('error'); expect(result.text).toContain('cancelled'); expect(result.text).not.toContain('must not appear'); }
  });
  it('does not authorize IDs from malformed or failed discovery', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(ok(`"${id}"\\t"name"\\t"running"\\nmalformed`));
    const collector = createCollector(context(), { transport });
    expect((await collector.collect({ kind: 'containers' })).status).toBe('error');
    expect((await collector.collect({ kind: 'container_state', resourceId: id })).status).toBe('unsupported');
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('rejects arbitrary commands/extra keys before transport', async () => {
    const transport = vi.fn<Transport>(); const collector = createCollector(context(), { transport });
    for (const input of [{ kind: 'exec', command: 'id' }, { kind: 'disk', command: ';id' }, { kind: 'container_logs', resourceId: `${id};id` }]) {
      expect((await collector.collect(input as Probe)).status).toBe('unsupported');
    }
    expect(transport).not.toHaveBeenCalled();
  });
  it('limits concurrent probe requests and assigns unique metadata', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(ok('disk data'));
    const collector = createCollector(context(), { transport });
    const results = await Promise.all(Array.from({ length: MAX_PROBES + 3 }, () => collector.collect({ kind: 'disk' })));
    expect(transport).toHaveBeenCalledTimes(MAX_PROBES);
    expect(results.filter((r) => r.status === 'unsupported')).toHaveLength(3);
    expect(new Set(results.map((r) => r.id)).size).toBe(results.length);
    for (const result of results) { expect(Date.parse(result.collectedAt)).not.toBeNaN(); expect(result.vantage).toContain('not a container'); }
  });
  it('enforces combined command and aggregate run byte budgets even with injected transports', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(ok('x'.repeat(65536), 'y'.repeat(99)));
    const collector = createCollector(context(), { transport });
    const results = await Promise.all(Array.from({ length: 8 }, () => collector.collect({ kind: 'disk' })));
    expect(transport).toHaveBeenCalledTimes(4);
    expect(results[0]).toMatchObject({ status: 'error', truncated: true });
    expect(results[4].status).toBe('unsupported');
    expect(results.reduce((sum, r) => sum + Buffer.byteLength(r.text), 0)).toBeLessThanOrEqual(RUN_OUTPUT_LIMIT);
    for (const call of transport.mock.calls) expect(call[2].maxOutputBytes).toBeLessThanOrEqual(65536);
  });
  it('resets the per-probe budget while retaining the aggregate limit', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(ok('x'.repeat(40_000)));
    const collector = createCollector(context(), { transport });
    const results = await Promise.all([collector.collect({ kind: 'disk' }), collector.collect({ kind: 'disk' })]);
    expect(results.map((result) => result.status)).toEqual(['ok', 'ok']);
    expect(transport.mock.calls.map((call) => call[2].maxOutputBytes)).toEqual([65536, 65536]);
  });
  it('caps redaction expansion to the evidence byte budget', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(ok('token=x '.repeat(8000)));
    const collector = createCollector(context(), { transport });
    const results = await Promise.all(Array.from({ length: 8 }, () => collector.collect({ kind: 'disk' })));
    expect(results.reduce((sum, r) => sum + Buffer.byteLength(r.text), 0)).toBeLessThanOrEqual(RUN_OUTPUT_LIMIT);
    expect(results[0].truncated).toBe(true);
  });
  it('fails honestly without leaking SSH diagnostics and respects cancellation', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue({ ...ok('partial', '/operator/id_rsa on private-host'), code: 255 });
    const collector = createCollector(context(), { transport });
    const result = await collector.collect({ kind: 'disk' });
    expect(result.status).toBe('error'); expect(result.text).not.toMatch(/id_rsa|private-host|partial/);
    const controller = new AbortController(); controller.abort();
    const cancelled = createCollector({ ...context(), signal: controller.signal }, { transport });
    expect((await cancelled.collect({ kind: 'disk' })).text).toContain('cancelled');
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('only reads an exact allowlisted nginx file with head, never nginx -T', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(ok('server { listen 80; auth_basic "hidden"; }'));
    const collector = createCollector(context(), { transport });
    expect((await collector.collect({ kind: 'nginx_config', configId: 'missing' })).status).toBe('unsupported');
    const result = await collector.collect({ kind: 'nginx_config', configId: 'site' });
    expect(result.status).toBe('ok'); expect(result.text).not.toContain('hidden');
    expect(transport.mock.calls[0][1]).toEqual(['head', '-c', '65537', '--', '/etc/nginx/conf.d/app.conf']);
  });
  it.each([[6, 'resolution'], [7, 'connection'], [28, 'timed out'], [35, 'handshake'], [60, 'certificate']] as const)('reports safe HTTP failure category for curl exit %i', async (code, category) => {
    const transport = vi.fn<Transport>().mockResolvedValue({ ...ok('', '/private/key secret-host'), code });
    const result = await createCollector(context(), { transport }).collect({ kind: 'http' });
    expect(result.status).toBe('error'); expect(result.text).toContain(category); expect(result.text).not.toMatch(/private|secret-host/);
  });
  it('uses only configured HTTP targets and validates minimal output', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(ok('http_code=503\ntime_total=0.003\n'));
    const collector = createCollector(context(), { transport });
    expect((await collector.collect({ kind: 'http' })).status).toBe('ok');
    const ctx = context(); ctx.target = { ...ctx.target, url: 'http://other.test/' };
    expect((await createCollector(ctx, { transport }).collect({ kind: 'http' })).status).toBe('unsupported');
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe('pinned HTTP command', () => {
  it('disables curl config, proxy, redirects, and bodies and pins IPv4/IPv6', () => {
    const target = context().target;
    const argv = buildHttpCommand(target);
    expect(argv.slice(0, 4)).toEqual(['curl', '-q', '--noproxy', '*']);
    for (const flag of ['--head', '--resolve', 'app.test:80:127.0.0.1', '=http,https', '/dev/null']) expect(argv).toContain(flag);
    expect(argv).not.toContain('-L'); expect(argv).not.toContain('--location');
    expect(buildHttpCommand({ ...target, address: '::1' })).toContain('app.test:80:[::1]');
    expect(buildHttpCommand({ ...target, url: 'http://[::1]/', address: '::1' })).toContain('[::1]:80:[::1]');
    expect(isSafePinnedAddress('192.0.2.10')).toBe(true);
    expect(isSafePinnedAddress('192.0.0.192')).toBe(false);
    expect(argv).toContain('--globoff');
  });
  it('rejects metadata, alternate numeric forms, unpinned targets, credentials, queries, and bad schemes/ports', () => {
    const target = context().target;
    for (const address of ['169.254.169.254', '100.100.100.200', '168.63.129.16', '0.0.0.0', '224.0.0.1', '127.1', '0177.0.0.1', '2130706433', '0x7f000001', 'fe80::1', '::ffff:7f00:1', 'fd00:ec2::254', 'hostname.test']) {
      expect(isSafePinnedAddress(address), address).toBe(false);
      expect(() => buildHttpCommand({ ...target, address }), address).toThrow();
    }
    for (const url of ['http://127.1/', 'http://0177.0.0.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://127.0.0.2/', 'http://169.254.169.254/', 'http://user:pass@app.test/', 'http://app.test/?token=secret', 'http://app.test/#fragment', 'file:///etc/passwd', 'https://app.test:0/', 'http://app.test:080/', 'http://app.test:65536/', 'http://app.test\\@evil.test/']) expect(() => buildHttpCommand({ ...target, url }), url).toThrow();
  });
});
