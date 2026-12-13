import { describe, expect, it } from 'vitest';
import { SmokeArgsError, estimateTokens, parseSmokeArgs } from '../../scripts/llm-smoke-options.js';

describe('pnpm smoke:llm options (no provider is called here)', () => {
  it('defaults to Gemini only, all three operations, live', () => {
    expect(parseSmokeArgs([])).toEqual({
      providers: ['gemini'],
      operations: ['rewrite', 'answer', 'support'],
      dryRun: false,
    });
  });

  it('never selects OpenAI unless --provider names it, whatever the other options', () => {
    for (const argv of [[], ['--minimal'], ['--dry-run'], ['--provider=gemini'], ['--']]) {
      expect(parseSmokeArgs(argv).providers).toEqual(['gemini']);
    }
    expect(parseSmokeArgs(['--provider=openai']).providers).toEqual(['openai']);
    expect(parseSmokeArgs(['--provider=both']).providers).toEqual(['gemini', 'openai']);
  });

  it('--minimal is one structured-JSON answer request', () => {
    const o = parseSmokeArgs(['--', '--minimal']);
    expect(o.operations).toEqual(['answer']);
    expect(o.providers.length * o.operations.length).toBe(1);
  });

  it('--dry-run sends nothing', () => {
    expect(parseSmokeArgs(['--dry-run', '--provider=both']).dryRun).toBe(true);
  });

  it('rejects unknown options and providers', () => {
    expect(() => parseSmokeArgs(['--provider=anthropic'])).toThrow(SmokeArgsError);
    expect(() => parseSmokeArgs(['--openai'])).toThrow(SmokeArgsError);
  });

  it('estimates tokens at about four characters each', () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(4)).toBe(1);
    expect(estimateTokens(2996)).toBe(749);
  });
});
