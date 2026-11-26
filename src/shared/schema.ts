import { z } from 'zod';

export const ProbeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('containers') }).strict(),
  z.object({ kind: z.literal('container_state'), resourceId: z.string().regex(/^[a-f0-9]{12,64}$/) }).strict(),
  z.object({ kind: z.literal('container_logs'), resourceId: z.string().regex(/^[a-f0-9]{12,64}$/) }).strict(),
  z.object({ kind: z.literal('disk') }).strict(),
  z.object({ kind: z.literal('http') }).strict(),
  z.object({ kind: z.literal('nginx_config'), configId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }).strict(),
]);
export type Probe = z.infer<typeof ProbeSchema>;

export const EvidenceSchema = z.object({
  id: z.string(), kind: z.string(), collectedAt: z.string(),
  vantage: z.string(), status: z.enum(['ok', 'error', 'unsupported']),
  text: z.string(), truncated: z.boolean(), redacted: z.boolean(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const ReportSchema = z.object({
  summary: z.string().min(1).max(1600),
  findings: z.array(z.object({
    title: z.string().min(1).max(200),
    confidence: z.enum(['supported', 'hypothesis']),
    explanation: z.string().min(1).max(2400),
    evidenceIds: z.array(z.string()).min(1).max(12),
  }).strict()).max(8),
  nextSteps: z.array(z.string().max(1200)).max(10),
  unknowns: z.array(z.string().max(1200)).min(1).max(10),
}).strict();
export type Report = z.infer<typeof ReportSchema>;
export const ScenarioSchema = z.enum(['upstream', 'stopped', 'healthy', 'unknown']);
export type Scenario = z.infer<typeof ScenarioSchema>;

export const StartSchema = z.object({
  mode: z.enum(['demo', 'live']),
  hostId: z.string().max(64).optional(),
  targetId: z.string().max(64).optional(),
  symptom: z.string().trim().min(1).max(2000),
  scenario: ScenarioSchema.default('upstream'),
  consent: z.boolean().default(false),
  includeLogs: z.boolean().default(false),
}).strict();
export type StartInput = z.infer<typeof StartSchema>;
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export interface Progress { at: string; message: string }
export interface Run {
  id: string; mode: 'demo' | 'live'; status: RunStatus; startedAt: string;
  target: string; progress: Progress[]; evidence: Evidence[];
  report?: Report; error?: string;
}
export interface PublicConfig {
  liveReady: boolean;
  model: string;
  provider: string;
  endpoint: string;
  setupIssues: string[];
  hosts: { id: string; label: string; project: string; targets: { id: string; label: string; url: string }[] }[];
}
