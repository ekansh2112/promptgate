import type {
  ContextFreeScore,
  LLMResponse,
  JudgeResult,
  Provider,
} from './types.js';
import { DEFAULT_JUDGE_MODEL } from './models.js';

export function parseJudgeResponse(content: string): {
  preferred: string;
  reasoning: string;
  confidence: number;
} {
  if (!content || !content.trim()) {
    throw new Error('Empty judge response');
  }

  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  let raw = (fenced ? fenced[1] : content).trim();

  const objectMatch = raw.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    raw = objectMatch[0];
  }

  raw = raw.replace(/,\s*([}\]])/g, '$1');

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    const prefMatch = content.match(
      /preferred["'\s:=]+["']?(A|B|tie|base|head)/i
    );
    if (!prefMatch) {
      throw new Error('Judge response was not valid JSON');
    }
    const reasonMatch = content.match(
      /reasoning["'\s:=]+["']([^"']{1,500})/i
    );
    parsed = {
      preferred: prefMatch[1],
      reasoning: reasonMatch?.[1] || '',
      confidence: 0.5,
    };
  }

  const preferred = String(
    parsed.preferred ?? parsed.winner ?? parsed.choice ?? ''
  ).trim();
  if (!preferred) {
    throw new Error('Judge response missing preferred');
  }

  const confidence = Number(parsed.confidence);
  return {
    preferred,
    reasoning: String(parsed.reasoning ?? ''),
    confidence: Number.isFinite(confidence) ? confidence : 0.5,
  };
}

function mapPreferred(preferred: string): 'base' | 'head' | 'tie' {
  const p = preferred.toLowerCase();
  if (p === 'a' || p === 'base') return 'base';
  if (p === 'b' || p === 'head') return 'head';
  return 'tie';
}

function failedJudge(message: string): JudgeResult {
  return {
    preferredVersion: 'tie',
    reasoning: `Judge evaluation failed: ${message}`,
    confidence: 0,
    error: message,
  };
}

export function computeContextFreeScore(
  response: LLMResponse
): ContextFreeScore {
  let validJson = false;
  try {
    JSON.parse(response.content);
    validJson = true;
  } catch {
    validJson = false;
  }

  return {
    validJson,
    refusal: response.refusal || false,
    error: !!response.error,
    length: response.content.length,
    latencyMs: response.latencyMs,
    cost: response.cost,
  };
}

/**
 * The prompt text each version was generated from. A plain string means both
 * versions share one prompt (for example when only the test set changed).
 */
export type JudgePrompts = string | { base: string; head: string };

export function buildJudgePrompt(
  rubric: string,
  promptA: string,
  promptB: string,
  input: Record<string, any>,
  outputA: string,
  outputB: string
): string {
  const promptSection =
    promptA === promptB
      ? `PROMPT (same for both versions):
${promptA}`
      : `PROMPT USED FOR VERSION A:
${promptA}

PROMPT USED FOR VERSION B:
${promptB}

The two versions were produced by different prompts. Judge both outputs against the RUBRIC. Do not penalize an output for ignoring an instruction that appears only in the other version's prompt.`;

  return `You are evaluating two versions of an LLM prompt output. Your task is to determine which version is better or if they are equal.

RUBRIC:
${rubric}

${promptSection}

INPUT:
${JSON.stringify(input, null, 2)}

VERSION A OUTPUT:
${outputA}

VERSION B OUTPUT:
${outputB}

Compare the two outputs based on the rubric. Consider:
- Correctness and accuracy
- Completeness
- Quality and clarity
- Adherence to requirements

Respond in JSON format:
{
  "preferred": "A" | "B" | "tie",
  "reasoning": "Brief explanation of your decision",
  "confidence": 0.0-1.0
}`;
}

/**
 * One judge call. Version A is shown first, version B second.
 * `prompts.base` belongs to `baseOutput` (shown as A) and `prompts.head` to
 * `headOutput` (shown as B).
 */
export async function runPairwiseJudge(
  provider: Provider,
  rubric: string,
  prompts: JudgePrompts,
  input: Record<string, any>,
  baseOutput: string,
  headOutput: string,
  judgeModel: string = DEFAULT_JUDGE_MODEL
): Promise<JudgeResult> {
  const { base: promptA, head: promptB } = normalizePrompts(prompts);
  const judgePrompt = buildJudgePrompt(
    rubric,
    promptA,
    promptB,
    input,
    baseOutput,
    headOutput
  );

  try {
    const response = await provider.call({
      model: judgeModel,
      prompt: judgePrompt,
      temperature: 0.3,
    });

    if (response.error || response.refusal) {
      return failedJudge(response.error || 'Judge call refused');
    }

    const parsed = parseJudgeResponse(response.content);

    return {
      preferredVersion: mapPreferred(parsed.preferred),
      reasoning: parsed.reasoning || '',
      confidence: parsed.confidence || 0.5,
    };
  } catch (error: any) {
    return failedJudge(error.message || 'Judge evaluation failed');
  }
}

function normalizePrompts(prompts: JudgePrompts): { base: string; head: string } {
  return typeof prompts === 'string' ? { base: prompts, head: prompts } : prompts;
}

export async function runBidirectionalJudge(
  provider: Provider,
  rubric: string,
  prompts: JudgePrompts,
  input: Record<string, any>,
  baseOutput: string,
  headOutput: string,
  judgeModel: string = DEFAULT_JUDGE_MODEL
): Promise<JudgeResult> {
  const { base: basePrompt, head: headPrompt } = normalizePrompts(prompts);

  // Order 1: base as A, head as B. Each output keeps its own prompt.
  const judge1 = await runPairwiseJudge(
    provider,
    rubric,
    { base: basePrompt, head: headPrompt },
    input,
    baseOutput,
    headOutput,
    judgeModel
  );
  // Order 2: head as A, base as B. The prompts swap with their outputs.
  const judge2 = await runPairwiseJudge(
    provider,
    rubric,
    { base: headPrompt, head: basePrompt },
    input,
    headOutput,
    baseOutput,
    judgeModel
  );

  if (judge1.error || judge2.error) {
    return {
      preferredVersion: 'tie',
      reasoning: `inconclusive (judge error). J1: ${judge1.reasoning}. J2: ${judge2.reasoning}`,
      confidence: 0,
      error: judge1.error || judge2.error,
    };
  }

  const reverseMapping: Record<string, 'base' | 'head' | 'tie'> = {
    base: 'head',
    head: 'base',
    tie: 'tie',
  };

  const judge2Reversed = reverseMapping[judge2.preferredVersion];

  if (judge1.preferredVersion === judge2Reversed) {
    return {
      preferredVersion: judge1.preferredVersion,
      reasoning: `Both judges agree: ${judge1.reasoning}`,
      confidence: (judge1.confidence + judge2.confidence) / 2,
    };
  }

  return {
    preferredVersion: 'tie',
    reasoning: `Judges disagree (position bias detected). J1: ${judge1.reasoning}. J2: ${judge2.reasoning}`,
    confidence: 0.5,
  };
}
