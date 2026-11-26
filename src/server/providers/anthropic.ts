import Anthropic from '@anthropic-ai/sdk';
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { ProbeSchema, type Evidence, type Report } from '../../shared/schema.js';
import { parseReport } from '../report.js';
import { SYSTEM_PROMPT, TOOL_DESCRIPTION, diagnosisInput, type DiagnoseOptions } from './common.js';

export async function diagnose(options: DiagnoseOptions & { client?: Anthropic }): Promise<Report> {
  const { context, collector, onEvidence, onProgress } = options;
  context.signal.throwIfAborted();
  const evidence: Evidence[] = [];
  let calls = 0;
  const client = options.client ?? new Anthropic({
    baseURL: options.baseUrl,
    apiKey: options.auth === 'none' ? 'unused-local-auth-placeholder' : options.auth === 'api-key' ? options.apiKey : null,
    authToken: options.auth === 'bearer' ? options.apiKey : null,
    defaultHeaders: options.auth === 'none' ? { 'x-api-key': null, Authorization: null } : undefined,
    timeout: 45000, maxRetries: 0,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([context.signal, ...(init?.signal ? [init.signal] : [])]) }),
  });
  const inputSchema = z.object({ probe: ProbeSchema }).strict();
  const probe = betaZodTool({
    name: 'inspect', description: TOOL_DESCRIPTION, inputSchema,
    run: async (input) => {
      context.signal.throwIfAborted();
      if (++calls > 12) throw new Error('Probe budget exhausted');
      const request = ProbeSchema.parse(input.probe);
      onProgress(`正在检查：${request.kind}`);
      const item = await collector.collect(request);
      context.signal.throwIfAborted();
      evidence.push(item); onEvidence(item);
      return JSON.stringify(item);
    },
  });
  const runner = client.beta.messages.toolRunner({
    model: options.model, max_tokens: 3000, max_iterations: 6, stream: true,
    system: SYSTEM_PROMPT, tools: [probe],
    messages: [{ role: 'user', content: diagnosisInput(options) }],
  });
  let finalMessage: Anthropic.Beta.Messages.BetaMessage | undefined;
  let turn = 0;
  const seen = new Set<string>();
  for await (const stream of runner) {
    context.signal.throwIfAborted();
    onProgress(`模型正在分析第 ${++turn} 轮证据`);
    finalMessage = await stream.finalMessage();
    if (finalMessage.stop_reason === 'max_tokens' || finalMessage.stop_reason === 'refusal') {
      throw new Error('模型拒绝或输出被截断，本轮未执行工具；请缩小诊断范围重试。');
    }
    const tools = finalMessage.content.filter(b => b.type === 'tool_use');
    if (tools.length && (turn === 6 || finalMessage.stop_reason !== 'tool_use' || calls + tools.length > 12)) throw new Error('已到检查预算或工具响应无效，本轮未执行。');
    for (const tool of tools) {
      if (tool.name !== 'inspect' || !tool.id || seen.has(tool.id) || !inputSchema.safeParse(tool.input).success) throw new Error('模型工具参数未通过校验，本轮未执行。');
      seen.add(tool.id);
    }
  }
  context.signal.throwIfAborted();
  if (!finalMessage || finalMessage.stop_reason !== 'end_turn') throw new Error('已到模型轮次上限，未得到完整诊断；已采集证据仍可查看。');
  const text = finalMessage.content.filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text').map(b => b.text).join('\n');
  try { return parseReport(text, evidence); }
  catch { throw new Error('模型返回的结构或证据引用未通过校验；已采集证据仍可查看。'); }
}
