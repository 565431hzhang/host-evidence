import { spawn } from 'node:child_process';
import type { HostConfig } from './types.js';

export const COMMAND_OUTPUT_LIMIT = 64 * 1024;
export const LOCAL_TIMEOUT_MS = 15_000;
export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  truncated: boolean;
  failure?: 'spawn' | 'timeout' | 'cancelled' | 'output_limit';
}
export interface TransportOptions { signal: AbortSignal; maxOutputBytes: number }
export type Transport = (host: HostConfig, argv: readonly string[], options: TransportOptions) => Promise<CommandResult>;

/** POSIX shell quoting: SSH sends one command string to the remote login shell. */
export function shellQuote(value: string): string {
  if (value.includes('\0')) throw new Error('Invalid command argument');
  return `'${value.replaceAll("'", "'\\''")}'`;
}
export function buildRemoteCommand(argv: readonly string[]): string {
  if (!argv.length) throw new Error('Missing command');
  return ['timeout', '-k', '1s', '12s', ...argv].map(shellQuote).join(' ');
}
export function buildSshArgs(host: Pick<HostConfig, 'sshAlias' | 'sshConfig'>, argv: readonly string[]): string[] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(host.sshAlias)) throw new Error('Invalid SSH alias');
  if (host.sshConfig && /[\0\r\n]/.test(host.sshConfig)) throw new Error('Invalid SSH configuration');
  return [
    ...(host.sshConfig ? ['-F', host.sshConfig] : []),
    '-T', '-n',
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'Tunnel=no', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no', '-o', 'RequestTTY=no',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1', '-o', 'LogLevel=ERROR',
    '--', host.sshAlias, buildRemoteCommand(argv),
  ];
}

/** Never exposes exception messages, which can contain local key/config paths. */
export const sshTransport: Transport = (host, argv, options) => new Promise((resolve) => {
  const empty = { stdout: '', stderr: '', code: null, truncated: false };
  if (options.signal.aborted) { resolve({ ...empty, failure: 'cancelled' }); return; }
  const limit = Math.max(0, Math.min(COMMAND_OUTPUT_LIMIT, Math.floor(options.maxOutputBytes)));
  if (!Number.isFinite(limit) || !limit) { resolve({ ...empty, truncated: true, failure: 'output_limit' }); return; }
  let args: string[];
  try { args = buildSshArgs(host, argv); } catch { resolve({ ...empty, failure: 'spawn' }); return; }
  let child: ReturnType<typeof spawn>;
  try { child = spawn('ssh', args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { resolve({ ...empty, failure: 'spawn' }); return; }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let size = 0;
  let settled = false;
  let failure: CommandResult['failure'];
  let truncated = false;
  const finish = (code: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal.removeEventListener('abort', cancel);
    resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code, truncated, ...(failure ? { failure } : {}) });
  };
  const stop = (reason: NonNullable<CommandResult['failure']>) => {
    failure = reason;
    child.kill('SIGKILL');
    // Do not depend on a misbehaving subprocess emitting close after cancellation.
    finish(null);
  };
  const cancel = () => stop('cancelled');
  const timer = setTimeout(() => stop('timeout'), LOCAL_TIMEOUT_MS);
  const consume = (chunks: Buffer[], chunk: Buffer | string) => {
    if (settled) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const available = limit - size;
    if (available > 0) { const kept = buffer.subarray(0, available); chunks.push(kept); size += kept.length; }
    if (buffer.length > available) { truncated = true; stop('output_limit'); }
  };
  child.stdout?.on('data', (chunk: Buffer) => consume(stdout, chunk));
  child.stderr?.on('data', (chunk: Buffer) => consume(stderr, chunk));
  child.on('error', () => { failure = 'spawn'; finish(null); });
  child.on('close', (code) => finish(code));
  options.signal.addEventListener('abort', cancel, { once: true });
  if (options.signal.aborted) cancel();
});
