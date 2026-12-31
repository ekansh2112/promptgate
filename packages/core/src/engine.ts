import fs from 'fs/promises';
import path from 'path';
import { execFileSync } from 'child_process';
import YAML from 'yaml';
import type {
  PromptGateConfig,
  PromptConfig,
  TestCase,
  TestSet,
} from './config.js';
import { PromptGateConfigSchema, TestSetSchema } from './config.js';
import type {
  Provider,
  EvalReport,
  PromptResult,
  CaseResult,
  LLMResponse,
} from './types.js';
import { ResponseCache } from './cache.js';
import { checkAssertion } from './assertions.js';
import {
  computeContextFreeScore,
  runBidirectionalJudge,
} from './scoring.js';
import { loadCalibrationLabels, calculateJudgeAgreement } from './calibration.js';

export interface EngineOptions {
  configPath: string;
  provider: Provider;
  baseRef: string;
  headRef: string;
  changedFiles?: string[];
  modelOverride?: string;
  judgeModel?: string;
  /** Directory that prompt, test set and git paths are relative to. Defaults to process.cwd(). */
  cwd?: string;
}

export class PromptGateEngine {
  private config!: PromptGateConfig;
  private provider: Provider;
  private cache: ResponseCache;
  private options: EngineOptions;
  private cwd: string;

  constructor(options: EngineOptions) {
    this.options = options;
    this.cwd = options.cwd ?? process.cwd();
    this.provider = options.provider;
    this.cache = new ResponseCache();
  }

  async loadConfig(): Promise<void> {
    const configPath = this.resolvePath(this.options.configPath);
    const configContent = await fs.readFile(configPath, 'utf-8');
    const rawConfig = YAML.parse(configContent);
    this.config = PromptGateConfigSchema.parse(rawConfig);

    if (this.options.modelOverride) {
      this.config.prompts = this.config.prompts.map((p) => ({
        ...p,
        model: this.options.modelOverride as string,
      }));
    }

    if (this.options.judgeModel) {
      this.config.scoring.judgeModel = this.options.judgeModel;
    }

    if (this.config.scoring.enableCache !== undefined) {
      this.cache = new ResponseCache(this.config.scoring.enableCache);
    }
  }

  async run(): Promise<EvalReport> {
    await this.loadConfig();

    const promptsToTest = this.getPromptsToTest();
    const results: PromptResult[] = [];

    for (const promptConfig of promptsToTest) {
      const result = await this.evalPrompt(promptConfig);
      if (result !== null) {
        results.push(result);
      }
    }

    const totalCost = results.reduce(
      (sum, r) => sum + r.totalCostBase + r.totalCostHead,
      0
    );

    const { passRateThreshold, judgeRegressionThreshold } = this.config.scoring;
    const passed = results.every(
      (r) =>
        r.criticalFailures === 0 &&
        r.passRateDelta >= -passRateThreshold &&
        judgeRegressionRate(r) <= judgeRegressionThreshold
    );

    let calibrationAgreement: number | undefined;
    let calibrationSampleSize: number | undefined;
    let calibrationInconclusive: number | undefined;

    try {
      const labelsPath = path.join(
        path.dirname(this.resolvePath(this.options.configPath)),
        'calibration-labels.yaml'
      );
      const labels = await loadCalibrationLabels(labelsPath);

      if (labels.length > 0) {
        const judgedCases = results.flatMap((promptResult) =>
          promptResult.caseResults
            .filter((c) => c.judgeResult && !c.judgeResult.error)
            .map((c) => ({
              promptName: promptResult.promptName,
              caseName: c.caseName || '',
              baseOutput: c.baseOutput,
              headOutput: c.headOutput,
              judgePreferred: c.judgeResult!.preferredVersion,
            }))
        );

        const agreement = calculateJudgeAgreement(labels, judgedCases);
        if (agreement.totalCases > 0) {
          calibrationAgreement = agreement.agreementPercentage;
          calibrationSampleSize = agreement.totalCases;
        }
        if (agreement.inconclusive > 0) {
          calibrationInconclusive = agreement.inconclusive;
        }
      }
    } catch {
      // Calibration labels optional
    }

    const evaluationError = collectEvaluationError(results);

    return {
      timestamp: new Date().toISOString(),
      baseRef: this.options.baseRef,
      headRef: this.options.headRef,
      prompts: results,
      passed: evaluationError ? false : passed,
      totalCost,
      calibrationAgreement,
      calibrationSampleSize,
      calibrationInconclusive,
      evaluationError,
    };
  }

  private getPromptsToTest(): PromptConfig[] {
    if (!this.options.changedFiles || this.options.changedFiles.length === 0) {
      return this.config.prompts;
    }

    return this.config.prompts.filter((p) => {
      const promptChanged = this.options.changedFiles!.includes(p.path);
      const testSetChanged = this.options.changedFiles!.includes(p.testSet);
      return promptChanged || testSetChanged;
    });
  }

  private async evalPrompt(
    promptConfig: PromptConfig
  ): Promise<PromptResult | null> {
    const testSet = await this.loadTestSet(promptConfig.testSet);
    
    // Try git show for base, fall back to file read
    let basePromptText = await this.loadPromptFromRef(
      promptConfig.path,
      this.options.baseRef
    );
    if (!basePromptText) {
      try {
        basePromptText = await this.loadPrompt(promptConfig.path);
      } catch {
        return null;
      }
    }
    
    // For head, read from workspace (current checkout)
    let headPromptText: string | null;
    try {
      headPromptText = await this.loadPrompt(promptConfig.path);
    } catch {
      // Fall back to git show for head
      headPromptText = await this.loadPromptFromRef(
        promptConfig.path,
        this.options.headRef
      );
    }
    
    if (!headPromptText) {
      return null;
    }

    const caseResults: CaseResult[] = [];

    for (const testCase of testSet) {
      const caseResult = await this.evalCase(
        promptConfig,
        testCase,
        basePromptText,
        headPromptText
      );
      caseResults.push(caseResult);
    }

    const passedCases = caseResults.filter(
      (c) =>
        !c.baseContextFree.error &&
        !c.headContextFree.error &&
        c.baseAssertions.every((a) => a.passed) &&
        c.headAssertions.every((a) => a.passed) &&
        (!c.judgeResult || c.judgeResult.preferredVersion !== 'base')
    ).length;

    // A case counts as a judge regression only when both judge orders agree
    // that base is better (ties and judge errors don't count).
    const isJudgeRegression = (c: CaseResult) =>
      !!c.judgeResult &&
      !c.judgeResult.error &&
      c.judgeResult.preferredVersion === 'base';

    const judgedCases = caseResults.filter(
      (c) => c.judgeResult && !c.judgeResult.error
    ).length;
    const judgeRegressions = caseResults.filter(isJudgeRegression).length;

    const criticalFailures = caseResults.filter(
      (c) =>
        c.critical &&
        (c.headContextFree.error ||
          c.headAssertions.some((a) => !a.passed) ||
          isJudgeRegression(c))
    ).length;

    const flakyCount = caseResults.filter((c) => c.flaky).length;

    const basePassRate =
      caseResults.filter(
        (c) =>
          !c.baseContextFree.error &&
          c.baseAssertions.every((a) => a.passed)
      ).length / caseResults.length;

    const headPassRate =
      caseResults.filter(
        (c) =>
          !c.headContextFree.error &&
          c.headAssertions.every((a) => a.passed)
      ).length / caseResults.length;

    const totalCostBase = caseResults.reduce(
      (sum, c) => sum + c.baseContextFree.cost,
      0
    );
    const totalCostHead = caseResults.reduce(
      (sum, c) => sum + c.headContextFree.cost,
      0
    );

    const avgLatencyBase =
      caseResults.reduce((sum, c) => sum + c.baseContextFree.latencyMs, 0) /
      caseResults.length;
    const avgLatencyHead =
      caseResults.reduce((sum, c) => sum + c.headContextFree.latencyMs, 0) /
      caseResults.length;

    return {
      promptName: promptConfig.name,
      promptPath: promptConfig.path,
      model: promptConfig.model,
      totalCases: caseResults.length,
      passedCases,
      failedCases: caseResults.length - passedCases,
      criticalFailures,
      flakyCount,
      judgedCases,
      judgeRegressions,
      basePassRate,
      headPassRate,
      passRateDelta: headPassRate - basePassRate,
      totalCostBase,
      totalCostHead,
      avgLatencyBase,
      avgLatencyHead,
      caseResults,
    };
  }

  private async evalCase(
    promptConfig: PromptConfig,
    testCase: TestCase,
    basePromptText: string,
    headPromptText: string
  ): Promise<CaseResult> {
    const runs = this.config.scoring.runs;
    const baseOutputs: string[] = [];
    const headOutputs: string[] = [];
    const basePrompt = this.fillPrompt(basePromptText, testCase.inputs);
    const headPrompt = this.fillPrompt(headPromptText, testCase.inputs);
    let baseResponse!: LLMResponse;
    let headResponse!: LLMResponse;

    for (let i = 0; i < runs; i++) {
      // Repeat runs must reach the model: a cached answer would make every
      // run identical and hide flakiness.
      const skipCache = i > 0;
      const baseRun = await this.callLLM(promptConfig, basePrompt, skipCache);
      const headRun = await this.callLLM(promptConfig, headPrompt, skipCache);

      // Score the first run; later runs only feed flakiness detection.
      if (i === 0) {
        baseResponse = baseRun;
        headResponse = headRun;
      }

      if (!baseRun.error) baseOutputs.push(baseRun.content);
      if (!headRun.error) headOutputs.push(headRun.content);
    }

    const flaky =
      new Set(baseOutputs).size > 1 || new Set(headOutputs).size > 1;

    const baseContextFree = computeContextFreeScore(baseResponse);
    const headContextFree = computeContextFreeScore(headResponse);

    const baseAssertions =
      testCase.assertions?.map((a) =>
        checkAssertion(a as any, baseResponse.content)
      ) || [];
    const headAssertions =
      testCase.assertions?.map((a) =>
        checkAssertion(a as any, headResponse.content)
      ) || [];

    let judgeResult;
    if (
      promptConfig.rubric &&
      !baseResponse.error &&
      !headResponse.error &&
      baseResponse.content &&
      headResponse.content
    ) {
      judgeResult = await runBidirectionalJudge(
        this.provider,
        promptConfig.rubric,
        { base: basePromptText, head: headPromptText },
        testCase.inputs,
        baseResponse.content,
        headResponse.content,
        this.options.judgeModel || this.config.scoring.judgeModel
      );
    }

    return {
      caseName: testCase.name,
      inputs: testCase.inputs,
      critical: testCase.critical,
      baseOutput: baseResponse.content,
      headOutput: headResponse.content,
      baseContextFree,
      headContextFree,
      baseAssertions,
      headAssertions,
      judgeResult,
      flaky,
      runs,
      providerError: baseResponse.error || headResponse.error,
    };
  }

  private async callLLM(
    config: PromptConfig,
    prompt: string,
    skipCache = false
  ): Promise<LLMResponse> {
    const hash = this.cache.hash(
      prompt,
      config.model,
      config.systemPrompt,
      config.temperature,
      config.maxTokens
    );

    if (!skipCache) {
      const cached = this.cache.get(hash);
      if (cached) {
        return cached;
      }
    }

    const response = await this.provider.call({
      model: config.model,
      prompt,
      systemPrompt: config.systemPrompt,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      skipCache: skipCache || undefined,
    });

    if (response.error) {
      console.error(`LLM error (${config.model}): ${response.error}`);
      return response;
    }

    if (!skipCache) {
      this.cache.set(hash, response);
    }
    return response;
  }

  private fillPrompt(
    template: string,
    inputs: Record<string, any>
  ): string {
    let result = template;
    for (const [key, value] of Object.entries(inputs)) {
      const placeholder = new RegExp(`\\{\\{${key}\\}\\}`, 'g');
      result = result.replace(placeholder, String(value));
    }
    return result;
  }

  private resolvePath(filePath: string): string {
    return path.resolve(this.cwd, filePath);
  }

  private async loadPrompt(filePath: string): Promise<string> {
    return fs.readFile(this.resolvePath(filePath), 'utf-8');
  }

  private async loadPromptFromRef(promptPath: string, ref: string): Promise<string | null> {
    try {
      // execFileSync passes ref and path as arguments, so neither is parsed by a shell.
      return execFileSync('git', ['show', `${ref}:${promptPath}`], {
        cwd: this.cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  }

  private async loadTestSet(filePath: string): Promise<TestSet> {
    const content = await fs.readFile(this.resolvePath(filePath), 'utf-8');
    const parsed = YAML.parse(content);
    return TestSetSchema.parse(parsed);
  }
}

export function collectEvaluationError(
  results: PromptResult[]
): string | undefined {
  if (results.length === 0) {
    return undefined;
  }

  const cases = results.flatMap((r) => r.caseResults);
  if (cases.length === 0) {
    return undefined;
  }

  const allErrored = cases.every(
    (c) => c.baseContextFree.error && c.headContextFree.error
  );
  if (!allErrored) {
    return undefined;
  }

  return (
    cases.find((c) => c.providerError)?.providerError ||
    'All test cases failed with LLM errors'
  );
}

/** Share of judged cases where both judge orders preferred base. */
export function judgeRegressionRate(result: PromptResult): number {
  if (!result.judgedCases) return 0;
  return result.judgeRegressions / result.judgedCases;
}
