import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Evidence, PublicConfig, Run, Scenario, StartInput } from '../shared/schema';

const scenarios: { id: Scenario; label: string; symptom: string; description: string }[] = [
  { id: 'upstream', label: '上游连接异常', symptom: '网站返回 502，想确认反向代理与上游服务之间发生了什么。', description: '从 HTTP 响应追查反向代理和上游服务。' },
  { id: 'stopped', label: '容器已停止', symptom: '服务无法访问，怀疑应用容器已经停止。', description: '检查容器状态与服务不可达之间的关联。' },
  { id: 'healthy', label: '当前未见异常', symptom: '此前出现访问异常，请检查当前服务是否恢复。', description: '区分当前正常与历史故障已经解释。' },
  { id: 'unknown', label: '证据不足', symptom: '服务偶发异常，但暂时没有足够信息定位原因。', description: '查看工具受限或证据不足时如何保留未知项。' },
];
const statusLabels: Record<Run['status'], string> = { running: '调查进行中', completed: '调查已结束', failed: '调查未完成', cancelled: '调查已停止' };
const kindLabels: Record<string, string> = { containers: '容器清单', container_state: '容器状态', container_logs: '容器日志', disk: '磁盘检查', http: 'HTTP 检查', nginx_config: '反向代理配置' };

function time(value: string, full = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || '时间未提供';
  return new Intl.DateTimeFormat('zh-CN', full
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date);
}
function message(error: unknown) { return error instanceof Error ? error.message : '请求未完成，请检查本地服务后重试。'; }
function isAbort(error: unknown) { return error instanceof Error && error.name === 'AbortError'; }
async function request<T>(path: string, signal: AbortSignal, token?: string, body?: StartInput, method = 'GET'): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method, signal, cache: 'no-store', credentials: 'same-origin',
      headers: { ...(token ? { 'X-Session-Token': token } : {}), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  } catch (error) {
    if (isAbort(error)) throw error;
    throw new Error('无法连接本地服务。请确认 Host Evidence 正在运行，然后重试。');
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const serverError = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : null;
    throw new Error(serverError || `请求失败（HTTP ${response.status}）。请检查本地服务配置后重试。`);
  }
  if (!data || typeof data !== 'object') throw new Error('本地服务返回了无法读取的数据。请确认服务版本一致后重试。');
  return data as T;
}
function evidenceAnchor(runId: string, index: number) { return `evidence-${encodeURIComponent(runId)}-${index}`; }
function openEvidence(event: React.MouseEvent<HTMLAnchorElement>, anchor: string) {
  const element = document.getElementById(anchor);
  if (!(element instanceof HTMLDetailsElement)) return;
  event.preventDefault();
  element.open = true;
  element.focus({ preventScroll: true });
  element.scrollIntoView({ block: 'center', behavior: 'auto' });
}
function EvidenceItem({ item, index, runId }: { item: Evidence; index: number; runId: string }) {
  return <details className={`evidence-item evidence-${item.status}`} id={evidenceAnchor(runId, index)} tabIndex={-1}>
    <summary>
      <span className="evidence-id">{item.id}</span>
      <span className="evidence-heading"><strong>{kindLabels[item.kind] || item.kind}</strong><span>{item.vantage || '采集视角未提供'}</span></span>
      <span className={`tag ${item.status === 'ok' ? '' : 'tag-warning'}`}>{item.status === 'ok' ? '已采集' : item.status === 'error' ? '采集失败' : '不支持'}</span>
      <span className="expand-mark" aria-hidden="true">＋</span>
    </summary>
    <div className="evidence-body">
      <dl className="evidence-meta">
        <div><dt>采集时间</dt><dd><time dateTime={item.collectedAt}>{time(item.collectedAt, true)}</time></dd></div>
        <div><dt>采集视角</dt><dd>{item.vantage || '未提供'}</dd></div>
        <div><dt>内容范围</dt><dd>{item.truncated ? '已截断，不代表完整输出' : '未标记截断'}</dd></div>
        <div><dt>脱敏状态</dt><dd>{item.redacted ? '已执行脱敏，仍可能有遗漏' : '未标记脱敏'}</dd></div>
      </dl>
      {item.status !== 'ok' && <p className="inline-warning">{item.status === 'error' ? '此项采集失败，以下为错误信息，不能作为服务正常的证据。' : '当前环境不支持此项检查，不能据此判断服务状态。'}</p>}
      <pre className="evidence-output" tabIndex={0} aria-label={`${item.id} 的原始证据或错误信息`}>{item.text || '此项没有返回文本。'}</pre>
    </div>
  </details>;
}

export default function App() {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const token = useRef<string | null>(null);
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [sessionLoading, setSessionLoading] = useState(true);
  const [sessionError, setSessionError] = useState('');
  const [mode, setMode] = useState<'demo' | 'live'>('demo');
  const [scenario, setScenario] = useState<Scenario>('upstream');
  const [symptom, setSymptom] = useState(scenarios[0].symptom);
  const [project, setProject] = useState('');
  const [hostId, setHostId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [consent, setConsent] = useState(false);
  const [includeLogs, setIncludeLogs] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const latestRun = useRef<Run | null>(null);
  const [busy, setBusy] = useState<'start' | 'cancel' | null>(null);
  const busyRef = useRef(false);
  const [actionError, setActionError] = useState('');
  const [pollError, setPollError] = useState('');
  const [pollAttempt, setPollAttempt] = useState(0);
  const actionController = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const updateRun = useCallback((next: Run) => { latestRun.current = next; setRun(next); }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; token.current = null; actionController.current?.abort(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    token.current = null;
    setSessionLoading(true);
    setSessionError('');
    request<{ token: string; config: PublicConfig }>('/api/session', controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (typeof data.token !== 'string' || !data.token || !data.config || !Array.isArray(data.config.hosts) || !Array.isArray(data.config.setupIssues)) {
        throw new Error('会话配置不完整。请确认本地服务版本一致，再重新加载配置。');
      }
      token.current = data.token;
      setConfig(data.config);
    }).catch(error => { if (!isAbort(error) && !controller.signal.aborted) setSessionError(message(error)); })
      .finally(() => { if (!controller.signal.aborted) setSessionLoading(false); });
    return () => controller.abort();
  }, [sessionAttempt]);

  useEffect(() => {
    if (!run || run.status !== 'running' || busy || sessionLoading || !token.current) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const runId = run.id;
    const poll = async () => {
      try {
        const next = await request<Run>(`/api/runs/${encodeURIComponent(runId)}`, controller.signal, token.current!);
        if (controller.signal.aborted || busyRef.current || latestRun.current?.id !== runId) return;
        updateRun(next);
        setPollError('');
        if (next.status === 'running') timer = setTimeout(poll, 800);
      } catch (error) {
        if (!isAbort(error) && !controller.signal.aborted) setPollError(message(error));
      }
    };
    timer = setTimeout(poll, 800);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [run?.id, run?.status, busy, pollAttempt, sessionLoading, sessionAttempt, updateRun]);

  const projects = Array.from(new Set(config?.hosts.map(host => host.project) ?? []));
  const hosts = config?.hosts.filter(host => host.project === project) ?? [];
  const selectedHost = hosts.find(host => host.id === hostId);
  const selectedTarget = selectedHost?.targets.find(target => target.id === targetId);
  const liveAllowed = Boolean(config?.liveReady && selectedHost && selectedTarget && consent);
  const canStart = Boolean(token.current && !sessionLoading && !sessionError && !busy && symptom.trim() && (mode === 'demo' || liveAllowed));

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canStart || busyRef.current || !token.current) return;
    busyRef.current = true;
    setBusy('start');
    setActionError('');
    const controller = new AbortController();
    actionController.current = controller;
    const input: StartInput = { mode, symptom: symptom.trim(), scenario, consent: mode === 'live' && consent, includeLogs: mode === 'live' && includeLogs,
      ...(mode === 'live' ? { hostId, targetId } : {}) };
    try {
      if (latestRun.current?.status === 'running') {
        const stopped = await request<Run>(`/api/runs/${encodeURIComponent(latestRun.current.id)}/cancel`, controller.signal, token.current, undefined, 'POST');
        if (controller.signal.aborted) return;
        updateRun(stopped);
        if (stopped.status === 'running') throw new Error('当前调查尚未停止。请先停止当前调查，再开始新的诊断。');
      }
      const next = await request<Run>('/api/runs', controller.signal, token.current, input, 'POST');
      if (!controller.signal.aborted) { updateRun(next); setPollError(''); }
    } catch (error) {
      if (!isAbort(error) && mounted.current) setActionError(`未能开始新调查。${message(error)} 已有的调查记录仍保留在下方。`);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(null);
    }
  }
  async function cancel() {
    if (busyRef.current || !token.current || latestRun.current?.status !== 'running') return;
    busyRef.current = true;
    setBusy('cancel');
    setActionError('');
    const controller = new AbortController();
    actionController.current = controller;
    try {
      const next = await request<Run>(`/api/runs/${encodeURIComponent(latestRun.current.id)}/cancel`, controller.signal, token.current, undefined, 'POST');
      if (!controller.signal.aborted) { updateRun(next); setPollError(''); }
    } catch (error) {
      if (!isAbort(error) && mounted.current) setActionError(`停止请求未确认，调查可能仍在运行。${message(error)} 请重试停止。`);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  return <>
    <a className="skip-link" href="#diagnosis-form">跳到诊断表单</a>
    <header className="app-header">
      <div className="header-inner">
        <a className="brand" href="#" aria-label="Host Evidence 首页"><span className="brand-mark" aria-hidden="true"><span /><span /><span /></span><span>Host Evidence<small>主机故障调查工作台</small></span></a>
        <div className="header-notes"><span className="local-label">本地 · 单用户</span><div className={`header-mode ${mode === 'live' ? 'header-mode-live' : ''}`}><strong>{mode === 'demo' ? '演示模式' : '真实诊断'}</strong>{run && <small>记录：{run.mode === 'demo' ? '演示 / 合成' : '真实环境'}</small>}</div><span className="readonly-badge">v0.1 只诊断不修改服务器</span></div>
      </div>
    </header>
    <main className="page-shell">
      <section className="intro" aria-labelledby="page-title"><div><h1 id="page-title">先看证据，再判断原因。</h1><p>从一个访问异常开始，保留检查过程，让每个判断都有出处。</p></div><a className="quiet-link" href="#investigation">查看调查记录 <span aria-hidden="true">↓</span></a></section>
      <section className="setup-panel" aria-label="创建诊断">
        <div className="mode-bar">
          <fieldset className="mode-switch"><legend className="sr-only">诊断模式</legend>
            <label className={mode === 'demo' ? 'selected' : ''}><input type="radio" name="mode" value="demo" checked={mode === 'demo'} disabled={Boolean(busy)} onChange={() => { setMode('demo'); setConsent(false); setIncludeLogs(false); }} />演示模式</label>
            <label className={mode === 'live' ? 'selected' : ''}><input type="radio" name="mode" value="live" checked={mode === 'live'} disabled={Boolean(busy)} onChange={() => { setMode('live'); setConsent(false); }} />真实诊断</label>
          </fieldset>
          <p className={`mode-notice ${mode === 'live' ? 'live-notice' : ''}`}><span className="mode-dot" aria-hidden="true" />{mode === 'demo' ? '合成证据 · 不调用 AI · 不连接服务器或外网' : '真实环境 · 只读采集 · 证据将发送至已配置的 AI 提供方'}</p>
        </div>
        {sessionLoading && <p className="session-note" role="status">正在读取本地会话与配置…</p>}
        {sessionError && <div className="alert" role="alert"><strong>无法加载工作台配置</strong><p>{sessionError}</p><button type="button" className="button button-small button-secondary" onClick={() => setSessionAttempt(value => value + 1)}>重新加载配置</button></div>}
        <form id="diagnosis-form" onSubmit={start}>
          {mode === 'demo' ? <div className="demo-target">
            <div className="field"><label htmlFor="scenario">演示目标 / 故障场景</label><select id="scenario" value={scenario} disabled={Boolean(busy)} onChange={event => { const next = scenarios.find(item => item.id === event.target.value)!; setScenario(next.id); setSymptom(next.symptom); }}>
              {scenarios.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select></div><p className="field-hint">{scenarios.find(item => item.id === scenario)?.description}<br />演示使用预设合成数据，不代表你的服务器状态。</p>
          </div> : <div className="live-setup">
            <div className="config-line"><p><span className={`tag ${config?.liveReady ? '' : 'tag-warning'}`}>{config?.liveReady ? '真实诊断配置就绪' : '真实诊断尚未就绪'}</span><span>模型：<strong>{config?.model || '尚未配置'}</strong></span></p><button type="button" className="text-button" disabled={sessionLoading || Boolean(busy) || run?.status === 'running'} onClick={() => { setConsent(false); setSessionAttempt(value => value + 1); }}>刷新配置状态</button></div>
            <p className="field-hint">模型由使用者自行接入，本项目不提供内置模型或密钥。支持 Anthropic Messages 与 OpenAI 兼容 Chat Completions（需支持流式输出及工具调用）。</p>
            <p className="target-url">接口：{config?.provider === 'anthropic' ? 'Anthropic Messages' : config?.provider === 'openai-compatible' ? 'OpenAI 兼容 Chat Completions' : '尚未配置'}<br />证据发送地址：{config?.endpoint || '尚未配置'}</p>
            <p className="field-hint">修改本地配置文件后，请先重启 Host Evidence 服务，再刷新配置状态；此按钮不会重新加载配置文件。</p>
            {config && (!config.liveReady || config.setupIssues.length > 0) && <div className="setup-issues"><strong>开始前需要完成配置</strong>{config.setupIssues.length > 0 ? <ul>{config.setupIssues.map((issue, index) => <li key={index}>{issue}</li>)}</ul> : <p>请检查本地 AI 提供方、模型与主机配置；修改后重启服务，再刷新配置状态。</p>}</div>}
            <div className="target-fields">
              <div className="field"><label htmlFor="project">项目</label><select id="project" value={project} disabled={Boolean(busy)} onChange={event => { setProject(event.target.value); setHostId(''); setTargetId(''); setConsent(false); }}><option value="">选择项目</option>{projects.map(item => <option key={item} value={item}>{item || '未命名项目'}</option>)}</select></div>
              <div className="field"><label htmlFor="host">主机</label><select id="host" value={hostId} disabled={!project || Boolean(busy)} onChange={event => { setHostId(event.target.value); setTargetId(''); setConsent(false); }}><option value="">选择主机</option>{hosts.map(host => <option key={host.id} value={host.id}>{host.label}</option>)}</select></div>
              <div className="field"><label htmlFor="target">检查目标</label><select id="target" value={targetId} disabled={!selectedHost || Boolean(busy)} onChange={event => { setTargetId(event.target.value); setConsent(false); }}><option value="">选择目标</option>{selectedHost?.targets.map(target => <option key={target.id} value={target.id}>{target.label}</option>)}</select></div>
            </div>
            {selectedTarget && <p className="target-url">目标地址：{selectedTarget.url}</p>}
          </div>}
          <div className="field symptom-field"><label htmlFor="symptom">遇到了什么问题？<span>描述现象、发生时间，以及你已经观察到的变化</span></label><textarea id="symptom" rows={3} maxLength={2000} required value={symptom} disabled={Boolean(busy)} onChange={event => setSymptom(event.target.value)} aria-describedby="symptom-help" placeholder="例如：刚刚发布后网站返回 502，容器看起来仍在运行。" /><div id="symptom-help" className="input-footnote"><span>不要填写密码、令牌或其他敏感信息。</span><span>{symptom.length} / 2000</span></div></div>
          {mode === 'live' && <div className="consent-section">
            <label className="check-label"><input type="checkbox" checked={consent} disabled={Boolean(busy)} onChange={event => setConsent(event.target.checked)} /><span>我同意将问题描述和最小化的主机证据发送给已配置的 AI 提供方，用于本次诊断。<small>本地工作台不等于数据完全离线；真实诊断会连接目标主机与 AI 提供方。</small></span></label>
            <label className="check-label"><input type="checkbox" checked={includeLogs} disabled={Boolean(busy)} onChange={event => setIncludeLogs(event.target.checked)} aria-describedby="logs-warning" /><span>额外采集并发送容器日志（可选，默认关闭）</span></label>
            <p id="logs-warning" className="logs-warning">日志可能包含凭据、个人信息或业务数据。正则脱敏无法保证完整覆盖；请确认可以发送后再勾选。</p>
          </div>}
          <div className="form-footer"><p>{mode === 'demo' ? '先运行一次演示，了解证据如何形成结论。' : !config?.liveReady ? '完成本地配置后才能开始真实诊断。' : !selectedTarget ? '请选择项目、主机和检查目标。' : !consent ? '开始前，请明确同意本次证据发送。' : '仅执行受限的只读检查，不重启、不写入、不修复。'}{run?.status === 'running' && <span className="restart-note">开始新调查前，会先停止当前调查。</span>}</p><button className="button button-primary" type="submit" disabled={!canStart}>{busy === 'start' ? '正在准备调查…' : mode === 'demo' ? '运行演示' : '开始诊断'}<span aria-hidden="true">↗</span></button></div>
        </form>
      </section>
      {actionError && <div className="alert action-alert" role="alert"><strong>操作未完成</strong><p>{actionError}</p><button type="button" className="text-button" onClick={() => setActionError('')}>关闭提示</button></div>}
      <section id="investigation" className="investigation" aria-labelledby="investigation-title">
        <div className="investigation-heading"><div><h2 id="investigation-title">调查记录</h2><p>{run ? `${run.target} · ${time(run.startedAt, true)}` : '一次调查，一条可回溯的证据链。'}</p></div>{run && <div className="run-actions"><span className={`tag ${run.mode === 'live' ? 'tag-warning' : 'tag-blue'}`}>{run.mode === 'demo' ? '演示记录 / 合成证据' : '真实诊断记录'}</span>{run.status === 'running' && <button className="button button-small button-secondary" type="button" onClick={cancel} disabled={Boolean(busy)}>{busy === 'cancel' ? '正在停止…' : '停止调查'}</button>}</div>}</div>
        <div className="workspace">
          <aside className="timeline-panel" aria-labelledby="timeline-title"><div className="section-heading"><h3 id="timeline-title">检查过程</h3><span className="section-caption">实际执行记录</span></div>
            {run ? <><div className={`run-status status-${run.status}`} role="status"><span className="status-dot" aria-hidden="true" />{pollError && run.status === 'running' ? '状态更新已暂停' : statusLabels[run.status]}</div><ol className="timeline">
              <li><span className="timeline-point" aria-hidden="true" /><time dateTime={run.startedAt}>{time(run.startedAt)}</time><p>调查已创建</p><small>{run.mode === 'demo' ? '使用合成数据，不访问真实环境' : '使用已选择的真实目标'}</small></li>
              {run.progress.map((entry, index) => <li key={`${index}-${entry.at}`}><span className="timeline-point" aria-hidden="true" /><time dateTime={entry.at}>{time(entry.at)}</time><p>{entry.message}</p></li>)}
            </ol>{run.status === 'running' && <p className="timeline-note">{pollError ? '无法确认最新状态；已收到的证据仍保留。' : '仅显示服务端已经返回的步骤；等待下一条记录。'}</p>}{run.status === 'cancelled' && <p className="timeline-note">本次调查已停止。已采集证据保留，不代表完成了全部检查。</p>}</> : <div className="timeline-empty"><span className="empty-line" aria-hidden="true" /><p>尚未开始调查</p><small>运行后，这里会按时间记录检查动作与返回结果，不预填模拟进度。</small></div>}
            {pollError && <div className="alert poll-alert" role="alert"><strong>无法更新调查状态</strong><p>{pollError}</p><button type="button" className="button button-small button-secondary" disabled={Boolean(busy)} onClick={() => { setPollError(''); setPollAttempt(value => value + 1); }}>重试状态更新</button></div>}
          </aside>
          <div className="findings-column">
            <section className="evidence-panel" aria-labelledby="evidence-title"><div className="section-heading"><h3 id="evidence-title">证据</h3><span className="section-caption">{run?.evidence.length ? `${run.evidence.length} 项 · 展开查看原文` : '原始事实与采集边界'}</span></div>
              {run?.evidence.length ? <div className="evidence-list">{run.evidence.map((item, index) => <EvidenceItem key={`${run.id}-${index}`} item={item} index={index} runId={run.id} />)}</div> : <div className="empty-evidence"><div className="document-icon" aria-hidden="true"><span /><span /><span /></div><div><h4>{run?.status === 'running' ? '正在等待第一份证据' : run ? '本次调查未返回证据' : '让判断有据可查'}</h4><p>{run ? '未采集到证据不等于目标正常。检查左侧过程与错误提示。' : '容器状态、HTTP 响应与其他检查结果会出现在这里。每份证据保留采集时间、视角和数据限制。'}</p></div></div>}
            </section>
            <section className="report-panel" aria-labelledby="report-title"><div className="section-heading"><h3 id="report-title">诊断结论</h3><span className="section-caption">区分事实、假设与未知</span></div>
              {run?.error && <div className="alert" role="alert"><strong>调查未能完整完成</strong><p>{run.error}</p><p>请检查本地配置与目标可达性后重试。下面的已有证据仍可查看。</p></div>}
              {run?.report ? <div className="report-content">
                <p className="report-summary">{run.report.summary}</p>
                {run.mode === 'demo' && <p className="report-disclaimer">这是合成场景的演示结论，不是对真实主机的诊断。</p>}
                {run.status !== 'completed' && <p className="inline-warning">调查尚未完整结束，以下结果可能不完整。</p>}
                <div className="finding-list">{run.report.findings.map((finding, index) => <article className="finding" key={index}><div className="finding-title"><h4>{finding.title}</h4><span className={`tag ${finding.confidence === 'supported' ? 'tag-blue' : 'tag-warning'}`}>{finding.confidence === 'supported' ? '有证据支持' : '待验证'}</span></div><p>{finding.explanation}</p><div className="citations"><span>依据</span>{finding.evidenceIds.map((id, citationIndex) => { const evidenceIndex = run.evidence.findIndex(item => item.id === id); return evidenceIndex >= 0 ? <a key={`${id}-${citationIndex}`} href={`#${evidenceAnchor(run.id, evidenceIndex)}`} onClick={event => openEvidence(event, evidenceAnchor(run.id, evidenceIndex))} aria-label={`展开证据 ${id}`}>{id}<span aria-hidden="true"> ↗</span></a> : <span className="missing-evidence" key={`${id}-${citationIndex}`}>{id}（证据不可用）</span>; })}</div></article>)}</div>
                <div className="unknowns"><h4>仍然不知道什么</h4><ul>{run.report.unknowns.map((item, index) => <li key={index}>{item}</li>)}</ul></div>
                {run.report.nextSteps.length > 0 && <div className="next-steps"><h4>建议下一步</h4><p className="section-caption">以下仅为建议，不会自动执行。</p><ol>{run.report.nextSteps.map((item, index) => <li key={index}>{item}</li>)}</ol></div>}
              </div> : <div className="report-empty"><p>{!run ? '结论将在证据之后出现。' : run.status === 'running' ? '调查尚未结束，暂不下结论。' : run.status === 'cancelled' ? '调查已停止，未生成完整结论。' : run.status === 'failed' ? '本次调查失败，未生成完整结论。' : '本次调查未返回诊断结论。'}</p><span>有证据支持的判断会链接到对应证据；未验证的解释会明确标为“待验证”。</span></div>}
            </section>
          </div>
        </div>
      </section>
      <footer className="page-footer"><p>Host Evidence <span>本地调查工作台</span></p><p>v0.1 功能仍在完善；真实环境兼容性未全面验证。诊断可能不完整，请人工核验后再采取行动。</p></footer>
    </main>
  </>;
}
