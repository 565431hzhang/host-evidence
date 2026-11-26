import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { buildRemoteCommand, buildSshArgs, shellQuote, sshTransport, LOCAL_TIMEOUT_MS } from '../src/server/ssh.js';
import type { HostConfig } from '../src/server/types.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const host: HostConfig = { id: 'h', label: 'Host', sshAlias: 'test-host', sshConfig: '/operator/private/config', composeProject: 'app', targets: [], nginxConfigs: [] };
function child() {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
}
describe('SSH boundary', () => {
  beforeEach(() => { vi.mocked(spawn).mockReset(); });
  afterEach(() => vi.useRealTimers());
  it('quotes every remote argument, including single quotes and shell syntax', () => {
    expect(shellQuote("x'; touch /tmp/pwn; '$(id)\n")).toBe("'x'\\''; touch /tmp/pwn; '\\''$(id)\n'");
    expect(buildRemoteCommand(['head', '-c', '65537', '--', '/srv/a.conf'])).toBe("'timeout' '-k' '1s' '12s' 'head' '-c' '65537' '--' '/srv/a.conf'");
    expect(() => shellQuote('bad\0arg')).toThrow();
  });
  it('uses strict noninteractive SSH with forwarding disabled and an operator config', () => {
    const args = buildSshArgs(host, ['df', '-Pk']);
    for (const flag of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ClearAllForwardings=yes', 'ForwardAgent=no', 'ForwardX11=no', 'PermitLocalCommand=no', 'ControlPath=none']) expect(args).toContain(flag);
    expect(args.slice(0, 2)).toEqual(['-F', host.sshConfig]);
    expect(args.slice(-3, -1)).toEqual(['--', 'test-host']);
    for (const sshAlias of ['-oProxyCommand=evil', 'host;id', 'user@host', 'host\nother']) expect(() => buildSshArgs({ sshAlias }, ['df'])).toThrow();
  });
  it('spawns system SSH without a local shell', async () => {
    const proc = child(); vi.mocked(spawn).mockReturnValue(proc as never);
    const promise = sshTransport(host, ['df', '-Pk'], { signal: new AbortController().signal, maxOutputBytes: 65536 });
    proc.stdout.write('ok'); proc.emit('close', 0);
    expect(await promise).toMatchObject({ stdout: 'ok', code: 0, truncated: false });
    expect(spawn).toHaveBeenCalledWith('ssh', expect.any(Array), expect.objectContaining({ shell: false, stdio: ['ignore', 'pipe', 'pipe'] }));
  });
  it('caps stdout plus stderr together and kills on overflow', async () => {
    const proc = child(); vi.mocked(spawn).mockReturnValue(proc as never);
    const promise = sshTransport(host, ['df'], { signal: new AbortController().signal, maxOutputBytes: 5 });
    proc.stdout.write('abc'); proc.stderr.write('defg');
    expect(await promise).toMatchObject({ stdout: 'abc', stderr: 'de', truncated: true, failure: 'output_limit' });
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('cancels before spawn and during collection', async () => {
    const cancelled = new AbortController(); cancelled.abort();
    expect(await sshTransport(host, ['df'], { signal: cancelled.signal, maxOutputBytes: 99 })).toMatchObject({ failure: 'cancelled' });
    expect(spawn).not.toHaveBeenCalled();
    const proc = child(); vi.mocked(spawn).mockReturnValue(proc as never);
    const controller = new AbortController();
    const promise = sshTransport(host, ['df'], { signal: controller.signal, maxOutputBytes: 99 });
    controller.abort(); expect(await promise).toMatchObject({ failure: 'cancelled' });
    expect(proc.kill).toHaveBeenCalled();
  });
  it('enforces the local deadline even if close never arrives', async () => {
    vi.useFakeTimers(); const proc = child(); vi.mocked(spawn).mockReturnValue(proc as never);
    const promise = sshTransport(host, ['df'], { signal: new AbortController().signal, maxOutputBytes: 99 });
    await vi.advanceTimersByTimeAsync(LOCAL_TIMEOUT_MS);
    expect(await promise).toMatchObject({ failure: 'timeout', code: null });
  });
  it('suppresses local spawn exception details', async () => {
    vi.mocked(spawn).mockImplementation(() => { throw new Error('/private/id_rsa secret-host'); });
    const result = await sshTransport(host, ['df'], { signal: new AbortController().signal, maxOutputBytes: 99 });
    expect(result.failure).toBe('spawn'); expect(JSON.stringify(result)).not.toContain('id_rsa');
  });
});
