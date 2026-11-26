import OpenAI from 'openai';
import { z } from 'zod';
import { ProbeSchema, type Evidence, type Report } from '../../shared/schema.js';
import { redact } from '../redact.js';
import { validateReport } from '../report.js';
import { SYSTEM_PROMPT, TOOL_DESCRIPTION, diagnosisInput, type DiagnoseOptions } from './common.js';

const inputSchema = z.object({ probe: ProbeSchema }).strict();

// Redact parsed string values, never serialized JSON: header patterns can consume
// structural quotes/commas and otherwise turn a valid report into invalid JSON.
function redactValues(value: unknown): unknown {
  if (typeof value === 'string') return redact(value).text;
  if (Array.isArray(value)) return value.map(redactValues);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValues(item)]));
  }
  return value;
}

export async function diagnose(options: DiagnoseOptions & { client?: OpenAI }): Promise<Report> {
  const { context, collector, onEvidence, onProgress } = options;
  context.signal.throwIfAborted();
  if (!options.client && options.auth !== 'none' && !options.apiKey) {
    throw new Error('未配置模型 API 密钥。');
  }
  const client = options.client ?? new OpenAI({
    baseURL: options.baseUrl ?? 'https://api.openai.com/v1',
    apiKey: options.auth === 'none' ? 'unused-no-auth' : options.apiKey!,
    defaultHeaders: options.auth === 'none' ? { Authorization: null } : undefined,
    timeout: 45000, maxRetries: 0,
    fetch: (url, init) => fetch(url, {
      ...init, redirect: 'error',
      signal: AbortSignal.any([context.signal, ...(init?.signal ? [init.signal] : [])]),
    }),
  });
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: diagnosisInput(options) },
  ];
  const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [{
    type: 'function',
    function: { name: 'inspect', description: TOOL_DESCRIPTION, parameters: z.toJSONSchema(inputSchema) },
  }];
  const evidence: Evidence[] = [];
  const seen = new Set<string>();
  let calls = 0;
  for (let turn = 1; turn <= 6; turn++) {
    context.signal.throwIfAborted();
    onProgress(`模型正在分析第 ${turn} 轮证据`);
    context.signal.throwIfAborted();
    const completion = await client.chat.completions.stream({
      model: options.model, messages, tools, max_tokens: 3000,
    }, { signal: context.signal, maxRetries: 0, timeout: 45000 }).finalChatCompletion();
    context.signal.throwIfAborted();
    if (completion.choices.length !== 1 || completion.choices[0].index !== 0) {
      throw new Error('模型响应无效，本轮未执行工具。');
    }
    const { message, finish_reason: finish } = completion.choices[0];
    if (message.refusal != null || finish === 'length' || finish === 'content_filter') {
      throw new Error('模型拒绝或输出被截断，本轮未执行工具；请缩小诊断范围重试。');
    }
    const toolCalls = message.tool_calls ?? [];
    if (toolCalls.length) {
      if (finish !== 'tool_calls' || turn === 6 || calls + toolCalls.length > 12) {
        throw new Error('已到检查预算或工具响应无效，本轮未执行。');
      }
      // Validate the entire turn before collecting anything, including duplicate
      // IDs within this turn and IDs already used in earlier turns.
      const pendingIds = new Set<string>();
      const validated = toolCalls.map(tool => {
        if (tool.type !== 'function' || tool.function.name !== 'inspect' ||
            !tool.id?.trim() || seen.has(tool.id) || pendingIds.has(tool.id)) {
          throw new Error('模型工具参数未通过校验，本轮未执行。');
        }
        let input: z.infer<typeof inputSchema>;
        try { input = inputSchema.parse(JSON.parse(tool.function.arguments)); }
        catch { throw new Error('模型工具参数未通过校验，本轮未执行。'); }
        pendingIds.add(tool.id);
        return { id: tool.id, probe: input.probe };
      });
      messages.push({ role: 'assistant', content: message.content, tool_calls: toolCalls });
      for (const tool of validated) {
        context.signal.throwIfAborted();
        onProgress(`正在检查：${tool.probe.kind}`);
        context.signal.throwIfAborted();
        seen.add(tool.id);
        calls++;
        const item = await collector.collect(tool.probe);
        context.signal.throwIfAborted();
        evidence.push(item);
        onEvidence(item);
        messages.push({ role: 'tool', tool_call_id: tool.id, content: JSON.stringify(item) });
      }
      continue;
    }
    if (finish !== 'stop' || !message.content || message.function_call) {
      throw new Error('未得到完整诊断；已采集证据仍可查看。');
    }
    try {
      const text = message.content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      return validateReport(redactValues(JSON.parse(text)), evidence);
    } catch {
      throw new Error('模型返回的结构或证据引用未通过校验；已采集证据仍可查看。');
    }
  }
  throw new Error('已到模型轮次上限，未得到完整诊断；已采集证据仍可查看。');
}
