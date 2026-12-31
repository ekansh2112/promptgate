import { describe, it, expect, vi } from 'vitest';
import {
  buildJudgePrompt,
  computeContextFreeScore,
  parseJudgeResponse,
  runBidirectionalJudge,
} from '../scoring.js';
import type { LLMResponse, Provider } from '../types.js';

describe('computeContextFreeScore', () => {
  it('should detect valid JSON', () => {
    const response: LLMResponse = {
      content: JSON.stringify({ key: 'value' }),
      latencyMs: 100,
      cost: 0.001,
    };

    const score = computeContextFreeScore(response);
    expect(score.validJson).toBe(true);
    expect(score.error).toBe(false);
    expect(score.refusal).toBe(false);
  });

  it('should detect invalid JSON', () => {
    const response: LLMResponse = {
      content: 'not json',
      latencyMs: 100,
      cost: 0.001,
    };

    const score = computeContextFreeScore(response);
    expect(score.validJson).toBe(false);
  });

  it('should detect errors', () => {
    const response: LLMResponse = {
      content: '',
      latencyMs: 0,
      cost: 0,
      error: 'API error',
    };

    const score = computeContextFreeScore(response);
    expect(score.error).toBe(true);
  });

  it('should detect refusals', () => {
    const response: LLMResponse = {
      content: '',
      latencyMs: 100,
      cost: 0,
      refusal: true,
    };

    const score = computeContextFreeScore(response);
    expect(score.refusal).toBe(true);
  });

  it('should measure length and latency', () => {
    const response: LLMResponse = {
      content: 'hello world',
      latencyMs: 250,
      cost: 0.002,
    };

    const score = computeContextFreeScore(response);
    expect(score.length).toBe(11);
    expect(score.latencyMs).toBe(250);
    expect(score.cost).toBe(0.002);
  });
});

describe('runBidirectionalJudge', () => {
  it('should agree when both judges pick the same', async () => {
    let callCount = 0;
    const mockProvider: Provider = {
      name: 'mock',
      call: vi.fn().mockImplementation(async () => {
        callCount++;
        // First call: (base, head) -> B means head
        // Second call: (head, base) -> A means head (reversed)
        return {
          content: JSON.stringify({
            preferred: callCount === 1 ? 'B' : 'A',
            reasoning: 'This is better',
            confidence: 0.8,
          }),
          latencyMs: 100,
          cost: 0.001,
        };
      }),
      estimateCost: () => 0.001,
    };

    const result = await runBidirectionalJudge(
      mockProvider,
      'Choose the better output',
      'Test prompt',
      { input: 'test' },
      'base output',
      'head output'
    );

    expect(result.preferredVersion).toBe('head');
    expect(result.confidence).toBeGreaterThan(0);
  });

  it('should tie when judges disagree', async () => {
    let callCount = 0;
    const mockProvider: Provider = {
      name: 'mock',
      call: vi.fn().mockImplementation(async () => {
        callCount++;
        return {
          content: JSON.stringify({
            preferred: callCount === 1 ? 'A' : 'A',
            reasoning: 'Reasoning',
            confidence: 0.7,
          }),
          latencyMs: 100,
          cost: 0.001,
        };
      }),
      estimateCost: () => 0.001,
    };

    const result = await runBidirectionalJudge(
      mockProvider,
      'Choose the better output',
      'Test prompt',
      { input: 'test' },
      'base output',
      'head output'
    );

    expect(result.preferredVersion).toBe('tie');
  });

  it('should handle judge failures gracefully', async () => {
    const mockProvider: Provider = {
      name: 'mock',
      call: vi.fn().mockResolvedValue({
        content: 'invalid json',
        latencyMs: 100,
        cost: 0.001,
        error: 'Parse error',
      }),
      estimateCost: () => 0.001,
    };

    const result = await runBidirectionalJudge(
      mockProvider,
      'Choose the better output',
      'Test prompt',
      { input: 'test' },
      'base output',
      'head output'
    );

    expect(result.preferredVersion).toBe('tie');
    expect(result.confidence).toBe(0);
    expect(result.reasoning).toMatch(/inconclusive \(judge error\)/);
    expect(result.reasoning).not.toMatch(/position bias detected/);
  });

  it('reports a single failed order as inconclusive, not position bias', async () => {
    let callCount = 0;
    const mockProvider: Provider = {
      name: 'mock',
      call: vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          return {
            content: JSON.stringify({
              preferred: 'B',
              reasoning: 'Head is tighter',
              confidence: 0.9,
            }),
            latencyMs: 100,
            cost: 0.001,
          };
        }
        return {
          content: '',
          latencyMs: 0,
          cost: 0,
          error: 'Gemini API error (503): UNAVAILABLE',
        };
      }),
      estimateCost: () => 0.001,
    };

    const result = await runBidirectionalJudge(
      mockProvider,
      'Choose the better output',
      'Test prompt',
      { input: 'test' },
      'base output',
      'head output'
    );

    expect(result.preferredVersion).toBe('tie');
    expect(result.reasoning).toMatch(/inconclusive \(judge error\)/);
    expect(result.reasoning).toContain('UNAVAILABLE');
    expect(result.reasoning).not.toMatch(/position bias detected/);
  });
});

describe('judge prompts', () => {
  it('shows each output with the prompt that produced it, in both orders', async () => {
    const prompts: string[] = [];
    const mockProvider: Provider = {
      name: 'mock',
      call: vi.fn().mockImplementation(async ({ prompt }) => {
        prompts.push(prompt);
        return {
          content: JSON.stringify({ preferred: 'tie', reasoning: '', confidence: 0.5 }),
          latencyMs: 1,
          cost: 0,
        };
      }),
      estimateCost: () => 0,
    };

    await runBidirectionalJudge(
      mockProvider,
      'rubric',
      { base: 'BASE PROMPT', head: 'HEAD PROMPT' },
      {},
      'base output',
      'head output'
    );

    expect(prompts).toHaveLength(2);
    const [first, second] = prompts;
    expect(first).toMatch(/VERSION A:\nBASE PROMPT[\s\S]*VERSION B:\nHEAD PROMPT/);
    expect(first).toMatch(/VERSION A OUTPUT:\nbase output[\s\S]*VERSION B OUTPUT:\nhead output/);
    expect(second).toMatch(/VERSION A:\nHEAD PROMPT[\s\S]*VERSION B:\nBASE PROMPT/);
    expect(second).toMatch(/VERSION A OUTPUT:\nhead output[\s\S]*VERSION B OUTPUT:\nbase output/);
  });

  it('shows one prompt when both versions share it', () => {
    const prompt = buildJudgePrompt('rubric', 'SAME', 'SAME', {}, 'a', 'b');
    expect(prompt).toContain('PROMPT (same for both versions):\nSAME');
    expect(prompt).not.toContain('PROMPT USED FOR VERSION A');
  });
});

describe('parseJudgeResponse', () => {
  it('parses fenced JSON with trailing prose and a trailing comma', () => {
    const parsed = parseJudgeResponse(
      'Here you go:\n```json\n{\n  "preferred": "B",\n  "reasoning": "Clearer",\n  "confidence": 0.8,\n}\n```\nThanks.'
    );
    expect(parsed.preferred).toBe('B');
    expect(parsed.reasoning).toBe('Clearer');
    expect(parsed.confidence).toBe(0.8);
  });

  it('extracts preferred from loosely formatted text', () => {
    const parsed = parseJudgeResponse(
      'preferred: A\nreasoning: "Base is more complete"\nconfidence: 0.6'
    );
    expect(parsed.preferred).toBe('A');
    expect(parsed.reasoning).toBe('Base is more complete');
  });
});
