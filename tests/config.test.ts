import { describe, expect, it } from 'vitest';
import { ConfigSchema, validateTarget, publicConfig } from '../src/server/config.js';
import { ProbeSchema, StartSchema } from '../src/shared/schema.js';

const target = { id: 'web', label: 'Web', url: 'https://app.example.test/', address: '192.0.2.10' };
const host = { id: 'lab', label: 'Lab', sshAlias: 'lab', composeProject: 'app', targets: [target], nginxConfigs: [] };
describe('configuration boundary', () => {
  it('accepts a scoped host and does not expose private paths or aliases', () => {
    const config = ConfigSchema.parse({ hosts: [{ ...host, sshAlias: 'private-alias', sshConfig: 'C:/private/config' }] });
    expect(JSON.stringify(publicConfig(config, [], {}))).not.toContain('private');
  });
  it.each(['file:///etc/passwd', 'https://user:password@app.example.test/', 'http://app.example.test/?token=secret', 'http://app.example.test/#x'])('denies unsafe URL %s', url => {
    expect(() => validateTarget({ ...target, url })).toThrow();
  });
  it.each(['169.254.169.254', '100.100.100.200', '0.0.0.0', '224.0.0.1', 'fe80::1', '::ffff:169.254.169.254'])('denies unsupported or special IP %s', address => {
    expect(() => validateTarget({ ...target, address })).toThrow();
  });
  it('rejects ambiguous IDs and command-like aliases', () => {
    expect(ConfigSchema.safeParse({ hosts: [host, host] }).success).toBe(false);
    expect(ConfigSchema.safeParse({ hosts: [{ ...host, sshAlias: '-oProxyCommand=bad' }] }).success).toBe(false);
  });
  it('rejects nginx paths outside the operator allowlist pattern', () => {
    expect(ConfigSchema.safeParse({ hosts: [{ ...host, nginxConfigs: [{ id: 'x', path: '/etc/shadow' }] }] }).success).toBe(false);
  });
  it('cannot enable live mode without credentials', () => {
    expect(publicConfig({ ai: { provider: 'anthropic', model: 'chosen-model', baseUrl: 'https://api.anthropic.com', auth: 'api-key', apiKeyEnv: 'MY_MODEL_KEY' }, hosts: [host] }, [], {}).liveReady).toBe(false);
  });
  it('requires explicit model configuration even when ambient credentials exist', () => {
    const result = publicConfig({ hosts: [host] }, [], { ANTHROPIC_API_KEY: 'do-not-use', OPENAI_API_KEY: 'do-not-use' });
    expect(result.liveReady).toBe(false); expect(result.model).toBe('');
    expect(JSON.stringify(result)).not.toContain('do-not-use');
  });
  it.each(['anthropic', 'openai-compatible'] as const)('accepts custom %s models and only the selected credential', provider => {
    const ai = { provider, baseUrl: 'https://models.example.test/v1', model: 'vendor/custom-model', auth: 'bearer', apiKeyEnv: 'MY_KEY' };
    const config = ConfigSchema.parse({ ai, hosts: [host] });
    expect(publicConfig(config, [], { OPENAI_API_KEY: 'wrong' }).liveReady).toBe(false);
    const result = publicConfig(config, [], { MY_KEY: 'private-value' });
    expect(result.liveReady).toBe(true); expect(result.endpoint).toBe(ai.baseUrl);
    expect(JSON.stringify(result)).not.toContain('private-value');
  });
  it('supports explicitly unauthenticated loopback endpoints', () => {
    const config = ConfigSchema.parse({ ai: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'local-model', auth: 'none' }, hosts: [host] });
    expect(publicConfig(config, [], {}).liveReady).toBe(true);
  });
  it.each(['http://remote.example.test/v1', 'https://user:secret@models.example.test', 'https://models.example.test/?key=secret', 'file:///etc/passwd'])('rejects unsafe provider endpoint %s', baseUrl => {
    expect(ConfigSchema.safeParse({ ai: { provider: 'openai-compatible', baseUrl, model: 'm', auth: 'none' }, hosts: [] }).success).toBe(false);
  });
  it('rejects credentials embedded in model config or ambiguous auth', () => {
    const ai = { provider: 'openai-compatible', baseUrl: 'https://models.example.test/v1', model: 'm', auth: 'bearer' };
    expect(ConfigSchema.safeParse({ ai, hosts: [] }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ai: { ...ai, apiKeyEnv: 'MY_KEY', apiKey: 'secret' }, hosts: [] }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ai: { ...ai, auth: 'none', apiKeyEnv: 'MY_KEY' }, hosts: [] }).success).toBe(false);
  });
  it('rejects arbitrary tool input', () => {
    expect(ProbeSchema.safeParse({ kind: 'shell', command: 'rm' }).success).toBe(false);
    expect(ProbeSchema.safeParse({ kind: 'http', url: 'http://169.254.169.254' }).success).toBe(false);
    expect(StartSchema.safeParse({ mode: 'live', symptom: 'x', command: 'reboot' }).success).toBe(false);
  });
});
