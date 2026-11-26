import { beforeEach, describe, expect, it, vi } from 'vitest';
const adapters = vi.hoisted(() => ({ anthropic: vi.fn(), openai: vi.fn() }));
vi.mock('../src/server/providers/anthropic.js', () => ({ diagnose: adapters.anthropic }));
vi.mock('../src/server/providers/openai.js', () => ({ diagnose: adapters.openai }));
import { diagnose, providerError } from '../src/server/providers/index.js';
import type { ConfiguredDiagnosis } from '../src/server/providers/index.js';

const target = { id: 't', label: 'T', url: 'http://127.0.0.1/', address: '127.0.0.1' };
const base: Omit<ConfiguredDiagnosis, 'ai'> = {
  apiKey: 'selected-key', symptom: 'down',
  context: { host: { id: 'h', label: 'H', sshAlias: 'lab', composeProject: 'app', targets: [target], nginxConfigs: [] }, target, includeLogs: false, signal: new AbortController().signal },
  collector: { collect: vi.fn() }, onEvidence: vi.fn(), onProgress: vi.fn(),
};
beforeEach(() => vi.clearAllMocks());
describe('model routing', () => {
  it.each(['anthropic', 'openai-compatible'] as const)('dispatches only configured %s adapter', async provider => {
    await diagnose({ ...base, ai: { provider, model: 'chosen', baseUrl: 'https://model.example.test', auth: 'bearer', apiKeyEnv: 'MODEL_KEY' } });
    const selected = provider === 'anthropic' ? adapters.anthropic : adapters.openai;
    const other = provider === 'anthropic' ? adapters.openai : adapters.anthropic;
    expect(selected).toHaveBeenCalledWith(expect.objectContaining({ model: 'chosen', baseUrl: 'https://model.example.test', apiKey: 'selected-key', auth: 'bearer' }));
    expect(other).not.toHaveBeenCalled();
  });
  it('fails before dispatch when selected credentials are missing', () => {
    expect(() => diagnose({ ...base, apiKey: undefined, ai: { provider: 'anthropic', model: 'chosen', baseUrl: 'https://model.example.test', auth: 'api-key', apiKeyEnv: 'MODEL_KEY' } })).toThrow('凭据');
    expect(adapters.anthropic).not.toHaveBeenCalled();
  });
  it('does not expose arbitrary SDK or network error details', () => {
    expect(providerError(new Error('https://secret-endpoint.test token=private'))).not.toMatch(/secret-endpoint|private/);
  });
});
