import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { PromptGateEngine } from '../engine.js';
import type { ModelCall, Provider } from '../types.js';

const BASE_PROMPT = 'BASE PROMPT: summarize {{text}}';
const HEAD_PROMPT = 'HEAD PROMPT: summarize {{text}}';

type JudgeChoice = 'base' | 'head' | 'tie';

/**
 * Fake provider. Target calls return "base answer" or "head answer"
 * depending on which prompt was sent. Judge calls (judge model) answer A/B so
 * that the judge prefers `judgePrefers`, whatever order the outputs come in.
 */
function fakeProvider(options: {
  judgePrefers?: JudgeChoice;
  varyTargetOutputs?: boolean;
}) {
  const calls: ModelCall[] = [];
  let targetCalls = 0;
  const provider: Provider = {
    name: 'fake',
    estimateCost: () => 0,
    async call(params) {
      calls.push(params);
      if (params.model === 'judge-model') {
        const prefers = options.judgePrefers ?? 'tie';
        const aIsBase = /VERSION A OUTPUT:\nbase answer/.test(params.prompt);
        let preferred = 'tie';
        if (prefers === 'base') preferred = aIsBase ? 'A' : 'B';
        if (prefers === 'head') preferred = aIsBase ? 'B' : 'A';
        return {
          content: JSON.stringify({ preferred, reasoning: 'fake', confidence: 0.9 }),
          latencyMs: 1,
          cost: 0,
        };
      }
      targetCalls++;
      const side = params.prompt.startsWith('BASE') ? 'base' : 'head';
      const suffix = options.varyTargetOutputs ? ` #${targetCalls}` : '';
      return { content: `${side} answer${suffix}`, latencyMs: 1, cost: 0 };
    },
  };
  return { provider, calls };
}

let dir: string;

async function setupRepo(options: { runs?: number; critical?: boolean; extra?: string } = {}) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });

  await fs.mkdir(path.join(dir, 'prompts'));
  await fs.writeFile(path.join(dir, 'prompts/summary.txt'), BASE_PROMPT);
  await fs.writeFile(
    path.join(dir, 'tests.yaml'),
    [
      '- name: "Case one"',
      `  critical: ${options.critical ?? false}`,
      '  inputs:',
      '    text: "hello"',
      '  assertions:',
      '    - type: contains',
      '      value: "answer"',
    ].join('\n')
  );
  await fs.writeFile(
    path.join(dir, 'promptgate.yaml'),
    [
      'prompts:',
      '  - name: "Summary"',
      '    path: "prompts/summary.txt"',
      '    model: "target-model"',
      '    testSet: "tests.yaml"',
      '    rubric: "Be accurate."',
      'scoring:',
      `  runs: ${options.runs ?? 1}`,
      '  enableCache: true',
      '  judgeModel: "judge-model"',
      options.extra ?? '',
    ].join('\n')
  );

  git('init', '-q');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', '.');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');

  // The working tree holds the head version of the prompt.
  await fs.writeFile(path.join(dir, 'prompts/summary.txt'), HEAD_PROMPT);
}

function engineFor(provider: Provider) {
  return new PromptGateEngine({
    configPath: 'promptgate.yaml',
    provider,
    baseRef: 'HEAD',
    headRef: 'working-tree',
    cwd: dir,
  });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptgate-engine-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('PromptGateEngine', () => {
  it('reads the base prompt from git and the head prompt from the working tree', async () => {
    await setupRepo();
    const { provider } = fakeProvider({ judgePrefers: 'head' });
    const report = await engineFor(provider).run();

    const result = report.prompts[0].caseResults[0];
    expect(result.baseOutput).toBe('base answer');
    expect(result.headOutput).toBe('head answer');
  });

  it('gives the judge each version with its own prompt', async () => {
    await setupRepo();
    const { provider, calls } = fakeProvider({ judgePrefers: 'head' });
    await engineFor(provider).run();

    const judgeCalls = calls.filter((c) => c.model === 'judge-model');
    expect(judgeCalls).toHaveLength(2);
    expect(judgeCalls[0].prompt).toMatch(
      /VERSION A:\nBASE PROMPT[\s\S]*VERSION B:\nHEAD PROMPT/
    );
    expect(judgeCalls[1].prompt).toMatch(
      /VERSION A:\nHEAD PROMPT[\s\S]*VERSION B:\nBASE PROMPT/
    );
  });

  it('passes when the judge prefers head', async () => {
    await setupRepo();
    const { provider } = fakeProvider({ judgePrefers: 'head' });
    const report = await engineFor(provider).run();

    expect(report.prompts[0].judgeRegressions).toBe(0);
    expect(report.passed).toBe(true);
  });

  it('fails when the judge prefers base in both orders, even with passing assertions', async () => {
    await setupRepo();
    const { provider } = fakeProvider({ judgePrefers: 'base' });
    const report = await engineFor(provider).run();

    const prompt = report.prompts[0];
    expect(prompt.headPassRate).toBe(1);
    expect(prompt.passRateDelta).toBe(0);
    expect(prompt.judgedCases).toBe(1);
    expect(prompt.judgeRegressions).toBe(1);
    expect(report.passed).toBe(false);
  });

  it('allows judge regressions up to judgeRegressionThreshold', async () => {
    await setupRepo({ extra: '  judgeRegressionThreshold: 1' });
    const { provider } = fakeProvider({ judgePrefers: 'base' });
    const report = await engineFor(provider).run();

    expect(report.prompts[0].judgeRegressions).toBe(1);
    expect(report.passed).toBe(true);
  });

  it('does not count a judge tie as a regression', async () => {
    await setupRepo();
    const { provider } = fakeProvider({ judgePrefers: 'tie' });
    const report = await engineFor(provider).run();

    expect(report.prompts[0].judgeRegressions).toBe(0);
    expect(report.passed).toBe(true);
  });

  it('counts a judge regression on a critical case as a critical failure', async () => {
    await setupRepo({ critical: true, extra: '  judgeRegressionThreshold: 1' });
    const { provider } = fakeProvider({ judgePrefers: 'base' });
    const report = await engineFor(provider).run();

    expect(report.prompts[0].criticalFailures).toBe(1);
    expect(report.passed).toBe(false);
  });

  it('detects flaky outputs across runs even with the cache on', async () => {
    await setupRepo({ runs: 3 });
    const { provider, calls } = fakeProvider({ judgePrefers: 'head', varyTargetOutputs: true });
    const report = await engineFor(provider).run();

    const targetCalls = calls.filter((c) => c.model === 'target-model');
    expect(targetCalls).toHaveLength(6);
    expect(targetCalls.filter((c) => c.skipCache)).toHaveLength(4);
    expect(report.prompts[0].flakyCount).toBe(1);
    expect(report.prompts[0].caseResults[0].flaky).toBe(true);
  });

  it('does not flag stable outputs as flaky', async () => {
    await setupRepo({ runs: 3 });
    const { provider } = fakeProvider({ judgePrefers: 'head' });
    const report = await engineFor(provider).run();

    expect(report.prompts[0].flakyCount).toBe(0);
  });

  it('uses calibration labels that match this run\'s outputs', async () => {
    await setupRepo();
    await fs.writeFile(
      path.join(dir, 'calibration-labels.yaml'),
      [
        '- promptName: "Summary"',
        '  caseName: "Case one"',
        '  output: "head answer"',
        '  label: good',
        '- promptName: "Summary"',
        '  caseName: "Case one"',
        '  output: "an output from an older run"',
        '  label: bad',
      ].join('\n')
    );
    const { provider } = fakeProvider({ judgePrefers: 'head' });
    const report = await engineFor(provider).run();

    expect(report.calibrationSampleSize).toBe(1);
    expect(report.calibrationAgreement).toBe(100);
  });
});
