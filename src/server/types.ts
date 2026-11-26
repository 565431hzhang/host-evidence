import type { Evidence, Probe } from '../shared/schema.js';

export interface TargetConfig { id: string; label: string; url: string; address: string }
export interface HostConfig {
  id: string; label: string; sshAlias: string; sshConfig?: string;
  composeProject: string; targets: TargetConfig[];
  nginxConfigs: { id: string; path: string }[];
}
export interface ModelConfig {
  provider: 'anthropic' | 'openai-compatible';
  baseUrl: string; model: string;
  auth: 'api-key' | 'bearer' | 'none';
  apiKeyEnv?: string;
}
export interface AppConfig { ai?: ModelConfig; hosts: HostConfig[] }
export interface ProbeContext {
  host: HostConfig; target: TargetConfig; includeLogs: boolean; signal: AbortSignal;
}
export interface Collector {
  collect(probe: Probe): Promise<Evidence>;
}
export type EvidenceSink = (evidence: Evidence) => void;
export type ProgressSink = (message: string) => void;
