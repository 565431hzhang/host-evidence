import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { StartSchema, type Run } from '../shared/schema.js';
import type { AppConfig, ProbeContext } from './types.js';
import { publicConfig } from './config.js';
import { createCollector } from './probes.js';
import { diagnose, providerError, type ConfiguredDiagnosis } from './providers/index.js';
import { runDemo } from './demo.js';

export interface AppOptions {
  config: AppConfig; setupIssues: string[]; env?: NodeJS.ProcessEnv;
  port: number; diagnose?: (options: ConfiguredDiagnosis) => ReturnType<typeof diagnose>;
  demoPace?: number;
}

export function createApp(options: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  const token = randomBytes(32).toString('hex');
  const hosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`]);
  const origins = new Set([...hosts].map(h => `http://${h}`));
  const runs = new Map<string, { run: Run; abort: AbortController }>();
  const env = options.env ?? process.env;
  const config = publicConfig(options.config, options.setupIssues, env);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (!hosts.has(req.headers.host ?? '') || req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && !origins.has(req.headers.origin))) {
      res.status(403).json({ error: '仅允许从本机同源页面访问。' }); return;
    }
    next();
  });
  app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  app.get('/api/session', (_req, res) => { res.json({ token, config }); });
  app.use('/api', (req, res, next) => {
    const supplied = req.headers['x-session-token'];
    if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(token) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
      res.status(401).json({ error: '本机会话已失效，请刷新页面。' }); return;
    }
    if (req.method !== 'GET' && (!origins.has(req.headers.origin ?? '') || !req.is('application/json'))) {
      res.status(403).json({ error: '写入请求需要同源页面与 JSON。' }); return;
    }
    next();
  });
  app.use('/api', express.json({ limit: '8kb' }));
  app.post('/api/runs', (req, res) => {
    const parsed = StartSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: '诊断参数无效，请检查故障描述与目标。' }); return; }
    const input = parsed.data;
    if ([...runs.values()].some(r => r.run.status === 'running')) { res.status(409).json({ error: '已有诊断运行，请先等待或停止。' }); return; }
    let context: ProbeContext | undefined;
    const abort = new AbortController();
    if (input.mode === 'live') {
      if (!config.liveReady) { res.status(400).json({ error: '真实模式未配置完成，请查看设置提示。' }); return; }
      if (!input.consent) { res.status(400).json({ error: '开始前需要确认诊断范围与模型数据外发。' }); return; }
      const host = options.config.hosts.find(h => h.id === input.hostId);
      const target = host?.targets.find(t => t.id === input.targetId);
      if (!host || !target) { res.status(400).json({ error: '目标不在本机配置的允许列表中。' }); return; }
      context = { host, target, includeLogs: input.includeLogs, signal: abort.signal };
    }
    for (const [id, item] of runs) {
      if (runs.size >= 12 || Date.now() - Date.parse(item.run.startedAt) > 3600000) runs.delete(id);
    }
    const run: Run = {
      id: randomUUID(), mode: input.mode, status: 'running', startedAt: new Date().toISOString(),
      target: context?.target.url ?? 'https://shop.example.test/（合成演示）', progress: [], evidence: [],
    };
    runs.set(run.id, { run, abort });
    res.status(202).json(run);
    const onProgress = (message: string) => { if (run.status === 'running' && run.progress.length < 80) run.progress.push({ at: new Date().toISOString(), message }); };
    const onEvidence: ConfiguredDiagnosis['onEvidence'] = evidence => { if (run.status === 'running') run.evidence.push(evidence); };
    let expired = false;
    const timer = setTimeout(() => { expired = true; abort.abort(); }, 180000);
    timer.unref();
    void (async () => {
      try {
        run.report = context
          ? await (options.diagnose ?? diagnose)({ ai: options.config.ai!, apiKey: options.config.ai?.apiKeyEnv ? env[options.config.ai.apiKeyEnv] : undefined, symptom: input.symptom, context, collector: createCollector(context), onEvidence, onProgress })
          : await runDemo(input.scenario, abort.signal, onEvidence, onProgress, options.demoPace);
        if (abort.signal.aborted || run.status !== 'running') { delete run.report; return; }
        onProgress('检查结束。结论仅基于本次证据；没有执行任何修复。');
        run.status = 'completed';
      } catch (error) {
        if (run.status !== 'running') return;
        run.status = expired ? 'failed' : abort.signal.aborted ? 'cancelled' : 'failed';
        run.error = expired ? '诊断超过 180 秒，已停止后续检查；已采集证据仍可查看。' : abort.signal.aborted ? undefined : providerError(error);
      } finally { clearTimeout(timer); }
    })();
  });
  app.get('/api/runs/:id', (req, res) => {
    const item = runs.get(req.params.id);
    if (!item || Date.now() - Date.parse(item.run.startedAt) > 3600000) { res.status(404).json({ error: '记录已过期或服务已重启，请重新诊断。' }); return; }
    res.json(item.run);
  });
  app.post('/api/runs/:id/cancel', (req, res) => {
    const item = runs.get(req.params.id);
    if (!item) { res.status(404).json({ error: '记录不存在。' }); return; }
    if (item.run.status === 'running') {
      item.run.status = 'cancelled'; item.abort.abort();
      item.run.progress.push({ at: new Date().toISOString(), message: '已取消，不再调度新检查；远端命令由超时限制退出。' });
    }
    res.json(item.run);
  });
  app.use('/api', (_req, res) => { res.status(404).json({ error: '接口不存在。' }); });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: '请求无法处理，请检查输入格式与大小。' });
  });
  return { app, stop: () => { for (const item of runs.values()) item.abort.abort(); } };
}
