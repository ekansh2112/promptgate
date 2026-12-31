import { describe, it, expect } from 'vitest';
import { calculateJudgeAgreement, type JudgedCase } from '../calibration.js';

const judged = (overrides: Partial<JudgedCase> = {}): JudgedCase => ({
  promptName: 'Code Review Summary',
  caseName: 'Bug fix',
  baseOutput: 'base output',
  headOutput: 'head output',
  judgePreferred: 'head',
  ...overrides,
});

const label = (output: string, value: 'good' | 'bad') => ({
  promptName: 'Code Review Summary',
  caseName: 'Bug fix',
  output,
  label: value,
});

describe('calculateJudgeAgreement', () => {
  it('agrees when a good head label matches a head preference', () => {
    const result = calculateJudgeAgreement([label('head output', 'good')], [judged()]);
    expect(result).toEqual({ agreementPercentage: 100, totalCases: 1, inconclusive: 0 });
  });

  it('disagrees when the judge prefers the other side of a good label', () => {
    const result = calculateJudgeAgreement(
      [label('head output', 'good')],
      [judged({ judgePreferred: 'base' })]
    );
    expect(result.totalCases).toBe(1);
    expect(result.agreementPercentage).toBe(0);
  });

  it('handles labels on the base output', () => {
    const result = calculateJudgeAgreement(
      [label('base output', 'bad')],
      [judged({ judgePreferred: 'head' })]
    );
    expect(result.totalCases).toBe(1);
    expect(result.agreementPercentage).toBe(100);
  });

  it('ignores whitespace around the labeled text', () => {
    const result = calculateJudgeAgreement([label('  head output\n', 'good')], [judged()]);
    expect(result.totalCases).toBe(1);
  });

  it('does not count a tie as agreement', () => {
    const result = calculateJudgeAgreement(
      [label('head output', 'good')],
      [judged({ judgePreferred: 'tie' })]
    );
    expect(result).toEqual({ agreementPercentage: 0, totalCases: 0, inconclusive: 1 });
  });

  it('skips labels whose text matches neither output', () => {
    const result = calculateJudgeAgreement(
      [label('an older output from a previous run', 'good')],
      [judged()]
    );
    expect(result.totalCases).toBe(0);
    expect(result.inconclusive).toBe(0);
  });

  it('skips labels with an empty output', () => {
    const result = calculateJudgeAgreement([label('', 'good')], [judged()]);
    expect(result.totalCases).toBe(0);
  });

  it('returns zero when no labels match the prompt or case', () => {
    const result = calculateJudgeAgreement(
      [{ ...label('head output', 'good'), caseName: 'Missing' }],
      [judged()]
    );
    expect(result.totalCases).toBe(0);
    expect(result.agreementPercentage).toBe(0);
  });
});
