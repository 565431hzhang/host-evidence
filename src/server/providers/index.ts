import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { diagnose as anthropic } from './anthropic.js';
import { diagnose as openai } from './openai.js';
import type { DiagnoseOptions } from './common.js';
import type { ModelConfig } from '../types.js';

export type ConfiguredDiagnosis = Omit<DiagnoseOptions, 'model' | 'baseUrl' | 'apiKey' | 'auth'> & { ai: ModelConfig; apiKey?: string };
export function diagnose({ ai, ...options }: ConfiguredDiagnosis) {
  const request = { ...options, model: ai.model, baseUrl: ai.baseUrl, auth: ai.auth };
  if (ai.auth !== 'none' && !options.apiKey?.trim()) throw new Error('模型凭据未配置，请设置指定的环境变量。');
  return ai.provider === 'anthropic' ? anthropic(request) : openai(request);
}

export function providerError(error: unknown): string {
  if (error instanceof Anthropic.APIConnectionError || error instanceof OpenAI.APIConnectionError) return '模型连接失败或超时，请检查接口地址与网络。';
  if (error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) {
    if (error.status === 401 || error.status === 403) return '模型认证失败或无权限，请检查所选接口的凭据。';
    if (error.status === 404) return '模型或接口路径不存在，请检查模型名和 baseUrl。';
    if (error.status === 429) return '模型限流，请稍后重试；本次不自动重试。';
    return `模型接口请求失败（${error.status ?? '未知状态'}）。请核对协议及工具调用支持情况。`;
  }
  if (error instanceof Error && /^(模型|已到)/.test(error.message)) return error.message;
  return '诊断未完成。请检查主机与模型接口配置，已采集证据仍可查看。';
}
