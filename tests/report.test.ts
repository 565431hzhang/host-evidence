import { describe, expect, it } from 'vitest';
import { runDemo, DEMO_CASES } from '../src/server/demo.js';
import { parseReport, validateReport } from '../src/server/report.js';
import type { Evidence, Scenario } from '../src/shared/schema.js';

describe('evidence and clearly synthetic demo', () => {
  it.each(Object.keys(DEMO_CASES) as Scenario[])('validates citations for %s', async scenario => {
    const evidence: Evidence[] = [];
    const report = await runDemo(scenario, new AbortController().signal, e => evidence.push(e), () => {}, 0);
    expect(report.unknowns.length).toBeGreaterThan(0);
    expect(evidence.every(e => e.vantage.includes('合成'))).toBe(true);
    expect(() => validateReport(report, evidence)).not.toThrow();
  });
  it('redacts parsed text without corrupting JSON or evidence IDs', () => {
    const report = parseReport(JSON.stringify({ summary: 'Authorization: Basic private-value', findings: [], nextSteps: ['token=secret'], unknowns: ['not checked'] }), []);
    expect(report.summary).not.toContain('private-value');
    expect(report.nextSteps[0]).not.toContain('secret');
  });
  it('refuses invented evidence IDs', () => {
    expect(() => validateReport(DEMO_CASES.upstream.report, [])).toThrow();
  });
  it('cancels without emitting evidence', async () => {
    const abort = new AbortController(); abort.abort();
    const evidence: Evidence[] = [];
    await expect(runDemo('healthy', abort.signal, e => evidence.push(e), () => {}, 0)).rejects.toThrow();
    expect(evidence).toHaveLength(0);
  });
});
