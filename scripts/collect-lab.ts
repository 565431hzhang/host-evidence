import { readFileSync, writeFileSync } from 'node:fs';
import { ConfigSchema } from '../src/server/config.js';
import { createCollector } from '../src/server/probes.js';
import type { Evidence } from '../src/shared/schema.js';

const [configPath, outputPath] = process.argv.slice(2);
if (!configPath || !outputPath) throw new Error('Usage: tsx scripts/collect-lab.ts PRIVATE_CONFIG OUTPUT_JSON');
const config = ConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
const host = config.hosts[0];
if (!host) throw new Error('A single lab host is required');
const signal = AbortSignal.timeout(180000);
const collector = createCollector({ host, target: host.targets[0], includeLogs: true, signal });
const evidence: Evidence[] = [];
const collect = async (probe: Parameters<typeof collector.collect>[0]) => {
  const item = await collector.collect(probe); evidence.push(item);
  console.log(`${item.kind}: ${item.status}${item.truncated ? ' (truncated)' : ''}`);
  return item;
};
const discovery = await collect({ kind: 'containers' });
await collect({ kind: 'http' });
if (discovery.status === 'ok') {
  const parsed = JSON.parse(discovery.text) as { containers: { id: string }[] };
  for (const container of parsed.containers.slice(0, 2)) {
    await collect({ kind: 'container_state', resourceId: container.id });
    await collect({ kind: 'container_logs', resourceId: container.id });
  }
}
for (const file of host.nginxConfigs.slice(0, 2)) await collect({ kind: 'nginx_config', configId: file.id });
writeFileSync(outputPath, JSON.stringify({ mode: 'live-collector-only', modelCalled: false, evidence }, null, 2), { flag: 'wx' });
if (evidence.some(e => e.status !== 'ok')) process.exitCode = 1;
