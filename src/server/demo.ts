import { setTimeout as delay } from 'node:timers/promises';
import type { Evidence, Report, Scenario } from '../shared/schema.js';
import type { EvidenceSink, ProgressSink } from './types.js';
import { validateReport } from './report.js';

export const DEMO_CASES: Record<Scenario, { observations: { kind: string; text: string; status?: 'error' }[]; report: Report }> = {
  upstream: {
    observations: [
      { kind: 'containers', text: 'proxy: running\nweb: running\nBoth belong to synthetic project demo-shop.' },
      { kind: 'http', text: 'HEAD https://shop.example.test/ -> HTTP 502 (synthetic host-network observation)' },
      { kind: 'nginx_config', text: 'Static source: location / -> proxy_pass http://web:3000; includes not inspected; active config unknown.' },
      { kind: 'container_logs', text: 'proxy: connect() failed (111: Connection refused) while connecting to upstream web:3000\nweb: listening on 0.0.0.0:8080 (synthetic recent logs)' },
    ],
    report: {
      summary: '演示：上游端口不一致是本次 502 的主要嫌疑。尚未验证容器内连通性或已加载配置。',
      findings: [{ title: '配置端口与应用启动日志不一致', confidence: 'hypothesis', explanation: '静态代理配置指向 3000，应用日志显示监听 8080，代理也记录对 3000 的连接拒绝。这组证据支持端口不一致的推断，但不足以证明当前运行配置。', evidenceIds: ['E3', 'E4'] }],
      nextSteps: ['核实应用当前监听端口和 Nginx 实际加载配置，再将上游端口调整到正确值。', '操作前备份配置并执行配置校验；确认维护影响后再重载，最后重新访问网站。此工具不会执行这些修改。'],
      unknowns: ['未从代理容器内做连通性验证。', '未检查 include 内容或已加载配置；这是合成演示，不是真实服务结果。'],
    },
  },
  stopped: {
    observations: [
      { kind: 'containers', text: 'proxy: running\nweb: exited' },
      { kind: 'container_state', text: 'web: status=exited exitCode=1 oomKilled=false restartCount=3' },
      { kind: 'container_logs', text: 'web: startup failed: database connection refused at db:5432 (synthetic)' },
    ],
    report: {
      summary: '演示：应用已退出；启动日志显示数据库连接被拒绝，但数据库侧原因尚未查明。',
      findings: [{ title: '应用未在运行', confidence: 'supported', explanation: '容器状态为 exited，退出码为 1。日志中的数据库错误可能解释启动失败，不能仅凭此判断密码错误或数据损坏。', evidenceIds: ['E2', 'E3'] }],
      nextSteps: ['检查数据库容器状态、网络和监听端口，再确认应用启动配置。', '先处理启动失败原因，不要无限重启应用或重置数据库。'],
      unknowns: ['未检查数据库状态、网络和实际配置。', '本次为合成演示。'],
    },
  },
  healthy: {
    observations: [{ kind: 'containers', text: 'proxy: running\nweb: running' }, { kind: 'http', text: 'HEAD from host -> HTTP 200; TLS verification succeeded (synthetic)' }],
    report: {
      summary: '演示：当前检查没有复现访问故障，不代表业务功能或外网访问均正常。',
      findings: [{ title: '主机侧 HTTP 检查成功', confidence: 'supported', explanation: '本次 HEAD 请求收到 200；这只能说明该视角下的 HTTP 响应，不能证明登录、数据库或外部访问正常。', evidenceIds: ['E2'] }],
      nextSteps: ['记录失败发生时间、访问路径和客户端网络，再在受影响的访问位置复现。'],
      unknowns: ['未覆盖真实浏览器、外网 DNS、登录与业务流程。', '本次为合成演示。'],
    },
  },
  unknown: {
    observations: [{ kind: 'containers', text: 'Permission denied while reading Docker socket; container state unavailable.', status: 'error' }, { kind: 'http', text: 'Connection timed out; no HTTP response received.', status: 'error' }],
    report: {
      summary: '演示：证据不足，无法确认根因。Docker 权限不足且 HTTP 检查超时。', findings: [],
      nextSteps: ['确认当前 SSH 账号是否被授权访问 Docker；不要盲目提权。', '检查目标地址与主机网络，解决访问条件后重新诊断。'],
      unknowns: ['没有容器、代理或应用日志证据，不能判断服务是否停止。', '超时可能涉及多个网络层；本次为合成演示。'],
    },
  },
};

export async function runDemo(scenario: Scenario, signal: AbortSignal, onEvidence: EvidenceSink, onProgress: ProgressSink, pace = 550): Promise<Report> {
  const fixture = DEMO_CASES[scenario];
  const evidence: Evidence[] = [];
  onProgress('合成演示回放：不连接服务器，不调用模型，不产生 API 费用');
  for (const observation of fixture.observations) {
    signal.throwIfAborted();
    onProgress(`回放检查：${observation.kind}`);
    await delay(pace, undefined, { signal });
    const item: Evidence = {
      id: `E${evidence.length + 1}`, collectedAt: new Date().toISOString(),
      vantage: '合成夹具（非真实主机）', status: observation.status ?? 'ok',
      kind: observation.kind, text: observation.text, truncated: false, redacted: false,
    };
    evidence.push(item); onEvidence(item);
  }
  return validateReport(fixture.report, evidence);
}
