import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { ProbeSchema, type Evidence, type Probe } from '../shared/schema.js';
import type { Collector, ProbeContext, TargetConfig } from './types.js';
import { COMMAND_OUTPUT_LIMIT, sshTransport, type CommandResult, type Transport } from './ssh.js';
import { isAllowedNginxPath, parseNginx } from './nginx.js';
import { redact } from './redact.js';

export const RUN_OUTPUT_LIMIT = 256 * 1024;
export const MAX_PROBES = 12;
export const CONTAINERS_COMMAND = ['docker', 'ps', '-a', '--no-trunc', '--filter'];
const STATE_FORMAT = '{"project":{{json (index .Config.Labels "com.docker.compose.project")}},"status":{{json .State.Status}},"running":{{json .State.Running}},"paused":{{json .State.Paused}},"restarting":{{json .State.Restarting}},"oomKilled":{{json .State.OOMKilled}},"dead":{{json .State.Dead}},"exitCode":{{json .State.ExitCode}},"startedAt":{{json .State.StartedAt}},"finishedAt":{{json .State.FinishedAt}},"health":{{with (index .State "Health")}}{{json .Status}}{{else}}null{{end}},"restartCount":{{json .RestartCount}},"networks":[{{$networkFirst := true}}{{range $name, $network := .NetworkSettings.Networks}}{{if not $networkFirst}},{{end}}{{$networkFirst = false}}{"name":{{json $name}},"ipv4":{{json $network.IPAddress}},"ipv6":{{json $network.GlobalIPv6Address}}}{{end}}],"publishedPorts":[{{$portFirst := true}}{{range $port, $bindings := .NetworkSettings.Ports}}{{range $bindings}}{{if not $portFirst}},{{end}}{{$portFirst = false}}{"containerPort":{{json $port}},"hostIp":{{json .HostIp}},"hostPort":{{json .HostPort}}}{{end}}{{end}}]}';
const SCOPE_FORMAT = '{{json (index .Config.Labels "com.docker.compose.project")}}';
const VANTAGE = 'SSH host network/filesystem; not a container-network probe';

export function isSafePinnedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return a !== 0 && a < 224 && !(a === 169 && b === 254) && !(a === 100 && b >= 64 && b <= 127) &&
      !(a === 192 && b === 0 && c === 0) && address !== '168.63.129.16';
  }
  if (version !== 6 || address.includes('%') || address.includes('.')) return false;
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
  if (canonical === '::' || canonical.startsWith('::ffff:') || canonical === 'fd00:ec2::254' || canonical === 'fd20:ce::254') return false;
  // Reject IPv4-compatible forms as well as mapped forms and link-local/multicast.
  if (canonical.startsWith('::') && canonical !== '::1') return false;
  const first = Number.parseInt(canonical.split(':')[0] || '0', 16);
  return (first & 0xffc0) !== 0xfe80 && (first & 0xff00) !== 0xff00;
}

export function buildHttpCommand(target: TargetConfig): string[] {
  if (target.url.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(target.url) || !isSafePinnedAddress(target.address)) throw new Error('Unsafe HTTP target');
  const raw = /^(https?):\/\/(\[[0-9a-fA-F:]+\]|[^/:?#]+)(?::([1-9][0-9]{0,4}))?(\/[^?#]*)?$/i.exec(target.url);
  if (!raw) throw new Error('Unsafe HTTP URL');
  const url = new URL(target.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Unsafe HTTP URL');
  const port = raw[3] ? Number(raw[3]) : url.protocol === 'https:' ? 443 : 80;
  if (port < 1 || port > 65535) throw new Error('Unsafe HTTP port');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(hostname);
  if (literal) {
    const rawHost = raw[2].replace(/^\[|\]$/g, '');
    if (!isIP(rawHost) || !isSafePinnedAddress(hostname)) throw new Error('Unsafe numeric host');
    const canonicalAddress = isIP(target.address) === 6 ? new URL(`http://[${target.address}]/`).hostname.slice(1, -1) : target.address;
    if (hostname !== canonicalAddress) throw new Error('Literal target must match pinned address');
  } else if (hostname !== raw[2].toLowerCase() || hostname.length > 253 || !hostname.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) {
    throw new Error('Unsafe HTTP hostname');
  }
  const resolveHost = literal === 6 ? `[${hostname}]` : hostname;
  const address = isIP(target.address) === 6 ? `[${target.address}]` : target.address;
  return ['curl', '-q', '--noproxy', '*', '--globoff', '--head', '--silent', '--show-error', '--proto', '=http,https',
    '--max-time', '10', '--connect-timeout', '5', '--max-redirs', '0',
    '--resolve', `${resolveHost}:${port}:${address}`, '-o', '/dev/null',
    '-w', 'http_code=%{http_code}\ntime_total=%{time_total}\n', '--', target.url];
}

function clip(text: string, limit: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text);
  if (buffer.length <= limit) return { text, truncated: false };
  // Avoid emitting replacement characters when a budget cuts a multibyte character.
  let end = Math.max(0, limit);
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true };
}

export function createCollector(context: ProbeContext, options: { transport?: Transport } = {}): Collector {
  const transport = options.transport ?? sshTransport;
  const discovered = new Set<string>();
  let count = 0;
  let rawRemaining = RUN_OUTPUT_LIMIT;
  let probeRemaining = COMMAND_OUTPUT_LIMIT;
  let evidenceRemaining = RUN_OUTPUT_LIMIT;
  let queue: Promise<unknown> = Promise.resolve();
  const evidence = (kind: string, status: Evidence['status'], text: string, truncated = false, alreadyRedacted = false): Evidence => {
    const sanitized = redact(text);
    const capped = clip(sanitized.text, Math.min(COMMAND_OUTPUT_LIMIT, evidenceRemaining));
    evidenceRemaining -= Buffer.byteLength(capped.text);
    return { id: randomUUID(), kind, collectedAt: new Date().toISOString(), vantage: VANTAGE, status,
      text: capped.text, truncated: truncated || capped.truncated, redacted: sanitized.redacted || alreadyRedacted };
  };
  const execute = async (argv: string[]): Promise<CommandResult> => {
    if (context.signal.aborted) return { stdout: '', stderr: '', code: null, truncated: false, failure: 'cancelled' };
    const limit = Math.min(COMMAND_OUTPUT_LIMIT, probeRemaining, rawRemaining);
    if (limit <= 0) return { stdout: '', stderr: '', code: null, truncated: true, failure: 'output_limit' };
    let result: CommandResult;
    try { result = await transport(context.host, argv, { signal: context.signal, maxOutputBytes: limit }); }
    catch { return { stdout: '', stderr: '', code: null, truncated: false, failure: 'spawn' }; }
    // Enforce budgets even for an injected transport, not only system SSH.
    const stdout = clip(result.stdout, limit);
    const stderr = clip(result.stderr, limit - Buffer.byteLength(stdout.text));
    const used = Buffer.byteLength(stdout.text) + Buffer.byteLength(stderr.text);
    rawRemaining -= used;
    probeRemaining -= used;
    const truncated = result.truncated || stdout.truncated || stderr.truncated;
    return { ...result, stdout: stdout.text, stderr: stderr.text, truncated,
      ...(context.signal.aborted ? { failure: 'cancelled' as const, code: null } : {}),
      ...(stdout.truncated || stderr.truncated ? { failure: 'output_limit' as const, code: null } : {}) };
  };
  const failed = (kind: string, result: CommandResult): Evidence | undefined => {
    if (result.code === 0 && !result.failure) return;
    const httpFailures: Record<number, string> = {
      6: 'HTTP target resolution failed; no DNS fallback is permitted.',
      7: 'HTTP connection to the pinned target failed.',
      28: 'HTTP request to the pinned target timed out.',
      35: 'HTTP TLS handshake failed.',
      60: 'HTTP TLS certificate validation failed.',
    };
    const httpFailure = kind === 'http' && !result.failure && result.code !== null ? httpFailures[result.code] : undefined;
    const reason = result.failure === 'cancelled' ? 'Probe cancelled.' : result.failure === 'timeout' || result.code === 124 || result.code === 137 ? 'Probe timed out.' :
      result.failure === 'output_limit' ? 'Probe exceeded its output budget; partial output is not evidence of success.' : httpFailure ?? 'Remote probe failed; SSH and command diagnostics are withheld to avoid exposing connection details.';
    return evidence(kind, 'error', reason, result.truncated);
  };
  const run = async (input: Probe, allowed: boolean): Promise<Evidence> => {
    probeRemaining = COMMAND_OUTPUT_LIMIT;
    const parsed = ProbeSchema.safeParse(input);
    if (!parsed.success) return evidence('invalid', 'unsupported', 'Only fixed, schema-validated probes are supported.');
    const probe = parsed.data;
    if (!allowed) return evidence(probe.kind, 'unsupported', 'Run probe limit reached.');
    if (context.signal.aborted) return evidence(probe.kind, 'error', 'Probe cancelled.');
    if (rawRemaining <= 0 || evidenceRemaining <= 0) return evidence(probe.kind, 'unsupported', 'Run output budget exhausted.', true);
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(context.host.composeProject)) return evidence(probe.kind, 'unsupported', 'Invalid configured Compose project.');
    try {
      if (probe.kind === 'containers') {
        const result = await execute([...CONTAINERS_COMMAND, `label=com.docker.compose.project=${context.host.composeProject}`, '--format', '{{json .ID}}\t{{json .Names}}\t{{json .State}}']);
        const failure = failed(probe.kind, result); if (failure) return failure;
        const rows = result.stdout.trim() ? result.stdout.trim().split('\n').map((line) => {
          const fields = line.split('\t');
          if (fields.length !== 3) throw new Error('Invalid discovery');
          const [id, name, state] = fields.map((field) => JSON.parse(field) as unknown);
          if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof name !== 'string' || typeof state !== 'string' || name.length > 256 || state.length > 64) throw new Error('Invalid discovery');
          return { id, name, state };
        }) : [];
        discovered.clear(); rows.forEach((row) => discovered.add(row.id));
        return evidence(probe.kind, 'ok', JSON.stringify({ composeProject: context.host.composeProject, containers: rows }), result.truncated);
      }
      if (probe.kind === 'container_state' || probe.kind === 'container_logs') {
        if (!discovered.has(probe.resourceId)) return evidence(probe.kind, 'unsupported', 'Container must first be discovered in the configured Compose project.');
        if (probe.kind === 'container_logs' && !context.includeLogs) return evidence(probe.kind, 'unsupported', 'Container logs were not authorized for this run.');
        const inspection = await execute(['docker', 'inspect', '--type', 'container', '--format', probe.kind === 'container_state' ? STATE_FORMAT : SCOPE_FORMAT, probe.resourceId]);
        const failure = failed(probe.kind, inspection); if (failure) return failure;
        const value: unknown = JSON.parse(inspection.stdout);
        const project = probe.kind === 'container_logs' ? value : value && typeof value === 'object' && 'project' in value ? value.project : undefined;
        if (project !== context.host.composeProject) { discovered.delete(probe.resourceId); return evidence(probe.kind, 'unsupported', 'Container no longer belongs to the configured Compose project.'); }
        if (probe.kind === 'container_state') {
          // Re-select fields even when using an injected transport; never expose arbitrary inspect data.
          const record = value as Record<string, unknown>;
          const state: Record<string, string | number | boolean | null> = {};
          for (const key of ['status', 'running', 'paused', 'restarting', 'oomKilled', 'dead', 'exitCode', 'startedAt', 'finishedAt', 'health']) {
            const field = record[key];
            if (!(field === null || typeof field === 'boolean' || typeof field === 'number' || (typeof field === 'string' && field.length < 256))) throw new Error('Invalid state');
            state[key] = field;
          }
          if (!Number.isSafeInteger(record.restartCount) || (record.restartCount as number) < 0 || !Array.isArray(record.networks) || !Array.isArray(record.publishedPorts)) throw new Error('Invalid network state');
          const networks = record.networks.slice(0, 32).map((network: unknown) => {
            if (!network || typeof network !== 'object') throw new Error('Invalid network');
            const { name, ipv4, ipv6 } = network as Record<string, unknown>;
            if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name) || typeof ipv4 !== 'string' || (ipv4 !== '' && isIP(ipv4) !== 4) || typeof ipv6 !== 'string' || (ipv6 !== '' && isIP(ipv6) !== 6)) throw new Error('Invalid network');
            return { name, ipv4, ipv6 };
          });
          const publishedPorts = record.publishedPorts.slice(0, 128).map((binding: unknown) => {
            if (!binding || typeof binding !== 'object') throw new Error('Invalid port');
            const { containerPort, hostIp, hostPort } = binding as Record<string, unknown>;
            if (typeof containerPort !== 'string' || !/^[1-9][0-9]{0,4}\/(?:tcp|udp|sctp)$/.test(containerPort) || Number(containerPort.split('/')[0]) > 65535 || typeof hostIp !== 'string' || (hostIp !== '' && !isIP(hostIp)) || typeof hostPort !== 'string' || !/^[1-9][0-9]{0,4}$/.test(hostPort) || Number(hostPort) > 65535) throw new Error('Invalid port');
            return { containerPort, hostIp, hostPort };
          });
          const detailsTruncated = record.networks.length > networks.length || record.publishedPorts.length > publishedPorts.length;
          return evidence(probe.kind, 'ok', JSON.stringify({ id: probe.resourceId, ...state, restartCount: record.restartCount, networks, publishedPorts }), inspection.truncated || detailsTruncated);
        }
        const logs = await execute(['docker', 'logs', '--timestamps', '--since', '15m', '--tail', '80', probe.resourceId]);
        const logFailure = failed(probe.kind, logs); if (logFailure) return logFailure;
        return evidence(probe.kind, 'ok', `${logs.stdout}${logs.stderr ? `\n${logs.stderr}` : ''}`, logs.truncated);
      }
      if (probe.kind === 'disk') {
        const result = await execute(['df', '-Pk']);
        return failed(probe.kind, result) ?? evidence(probe.kind, 'ok', result.stdout, result.truncated);
      }
      if (probe.kind === 'http') {
        if (!context.host.targets.some((target) => target.id === context.target.id && target.url === context.target.url && target.address === context.target.address)) return evidence(probe.kind, 'unsupported', 'HTTP target is not configured for this host.');
        const result = await execute(buildHttpCommand(context.target));
        const failure = failed(probe.kind, result); if (failure) return failure;
        if (!/^http_code=[1-5][0-9]{2}\ntime_total=[0-9]+(?:\.[0-9]+)?\n?$/.test(result.stdout)) return evidence(probe.kind, 'error', 'HTTP probe did not return a valid minimal status/timing result.', result.truncated);
        return evidence(probe.kind, 'ok', result.stdout, result.truncated);
      }
      const config = context.host.nginxConfigs.find((entry) => entry.id === probe.configId);
      if (!config || !isAllowedNginxPath(config.path)) return evidence(probe.kind, 'unsupported', 'Nginx file is not in the safe operator allowlist.');
      const result = await execute(['head', '-c', '65537', '--', config.path]);
      const failure = failed(probe.kind, result); if (failure) return failure;
      const subset = parseNginx(result.stdout);
      return evidence(probe.kind, 'ok', JSON.stringify(subset), result.truncated, subset.redacted);
    } catch {
      return evidence(probe.kind, 'error', 'Probe configuration or bounded remote output could not be validated.');
    }
  };
  return {
    collect(probe) {
      const allowed = ++count <= MAX_PROBES;
      const next = queue.then(() => run(probe, allowed));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
