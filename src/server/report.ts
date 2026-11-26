import { ReportSchema, type Evidence, type Report } from '../shared/schema.js';
import { redact } from './redact.js';

export function validateReport(input: unknown, evidence: Evidence[]): Report {
  const report = ReportSchema.parse(input);
  const ids = new Set(evidence.map(e => e.id));
  for (const finding of report.findings) {
    if (finding.evidenceIds.some(id => !ids.has(id))) throw new Error('诊断引用了不存在的证据，结果未被接受。');
    if (finding.confidence === 'supported' && finding.evidenceIds.every(id => evidence.find(e => e.id === id)?.status !== 'ok')) {
      throw new Error('诊断把失败检查当成确认依据，结果未被接受。');
    }
  }
  return report;
}

export function parseReport(text: string, evidence: Evidence[]): Report {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const report = validateReport(JSON.parse(trimmed), evidence);
  return {
    summary: redact(report.summary).text,
    findings: report.findings.map(f => ({ ...f, title: redact(f.title).text, explanation: redact(f.explanation).text })),
    nextSteps: report.nextSteps.map(s => redact(s).text),
    unknowns: report.unknowns.map(s => redact(s).text),
  };
}
