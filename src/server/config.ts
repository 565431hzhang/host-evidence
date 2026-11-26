import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { buildHttpCommand } from './probes.js';
import { isAllowedNginxPath } from './nginx.js';
import type { AppConfig, TargetConfig } from './types.js';
import type { PublicConfig } from '../shared/schema.js';

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const targetSchema = z.object({
  id: identifier, label: z.string().min(1).max(100),
  url: z.string().max(2048), address: z.string().refine((v) => isIP(v) !== 0),
}).strict().superRefine((target, ctx) => {
  try { validateTarget(target); } catch { ctx.addIssue({ code: 'custom', message: 'Target must be a plain HTTP(S) URL with a permitted pinned IP.' }); }
});
const hostSchema = z.object({
  id: identifier, label: z.string().min(1).max(100), sshAlias: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
  sshConfig: z.string().refine(isAbsolute).optional(),
  composeProject: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  targets: z.array(targetSchema).min(1).max(10),
  nginxConfigs: z.array(z.object({ id: identifier, path: z.string().refine(isAllowedNginxPath) }).strict()).max(10).default([]),
}).strict();
export const ModelConfigSchema = z.object({
  provider: z.enum(['anthropic', 'openai-compatible']),
  baseUrl: z.string().max(2048).refine(value => {
    try {
      const url = new URL(value);
      return !/[\s\\\x00-\x1f]/.test(value) && !url.username && !url.password && !url.search && !url.hash &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
    } catch { return false; }
  }, 'Use HTTPS, or HTTP on loopback only; no credentials, query or fragment.'),
  model: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/),
  auth: z.enum(['api-key', 'bearer', 'none']),
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/).optional(),
}).strict().superRefine((ai, ctx) => {
  if (ai.auth !== 'none' && !ai.apiKeyEnv) ctx.addIssue({ code: 'custom', message: 'An explicit credential environment variable is required.' });
  if (ai.auth === 'none' && ai.apiKeyEnv) ctx.addIssue({ code: 'custom', message: 'No-auth mode must not name a credential.' });
  if (ai.provider === 'openai-compatible' && ai.auth === 'api-key') ctx.addIssue({ code: 'custom', message: 'Chat Completions uses bearer or none authentication.' });
});
export const ConfigSchema = z.object({
  ai: ModelConfigSchema.optional(),
  hosts: z.array(hostSchema).max(10),
}).strict().superRefine((config, ctx) => {
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  if (!unique(config.hosts.map(h => h.id)) || config.hosts.some(h => !unique(h.targets.map(t => t.id)) || !unique(h.nginxConfigs.map(n => n.id)))) {
    ctx.addIssue({ code: 'custom', message: 'IDs must be unique within their scope.' });
  }
});

export function validateTarget(target: TargetConfig): URL {
  buildHttpCommand(target);
  return new URL(target.url);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): { config: AppConfig; issues: string[] } {
  const empty: AppConfig = { hosts: [] };
  if (!env.HOST_EVIDENCE_CONFIG) return { config: empty, issues: ['未配置 HOST_EVIDENCE_CONFIG。请使用示例创建私有配置文件，再重启服务。'] };
  try {
    const bytes = readFileSync(env.HOST_EVIDENCE_CONFIG);
    if (bytes.length > 65536) throw new Error('Too large');
    return { config: ConfigSchema.parse(JSON.parse(bytes.toString('utf8'))), issues: [] };
  } catch {
    return { config: empty, issues: ['私有配置读取或校验失败。请检查路径、JSON、唯一 ID、IPv4 固定地址和允许的配置文件路径。'] };
  }
}

export function publicConfig(config: AppConfig, issues: string[], env: NodeJS.ProcessEnv = process.env): PublicConfig {
  const setupIssues = [...issues];
  if (!config.ai) setupIssues.push('请自行配置 ai：接口类型、服务地址、模型和认证方式。本项目不提供模型或内置密钥。');
  else if (config.ai.auth !== 'none' && !env[config.ai.apiKeyEnv!]?.trim()) setupIssues.push(`未设置模型凭据环境变量 ${config.ai.apiKeyEnv}；请配置后重启。`);
  if (!config.hosts.length && !issues.length) setupIssues.push('请在私有配置中添加至少一台主机。');
  return {
    model: config.ai?.model ?? '', provider: config.ai?.provider ?? '', endpoint: config.ai?.baseUrl ?? '',
    setupIssues, liveReady: !setupIssues.length,
    hosts: config.hosts.map(h => ({ id: h.id, label: h.label, project: h.composeProject, targets: h.targets.map(({ id, label, url }) => ({ id, label, url })) })),
  };
}
