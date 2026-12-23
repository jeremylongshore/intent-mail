import { readFileSync } from 'node:fs';
import { scoreCitedAnswers, type CitedAnswerEvalResponse } from '../../src/ai/cited-answer-eval.js';

const fixturePath = new URL('./cited-summary-heldout-v1.json', import.meta.url);

function parseResponses(path: string): CitedAnswerEvalResponse[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('Response file must contain a JSON array');
  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`Response ${index} must be an object`);
    const response = item as Record<string, unknown>;
    if (Object.keys(response).some(key => !['caseId', 'retrievedEmailIds', 'abstainedFactKeys', 'claims'].includes(key)) ||
        typeof response.caseId !== 'string' ||
        !Array.isArray(response.retrievedEmailIds) || !response.retrievedEmailIds.every(Number.isSafeInteger) ||
        !Array.isArray(response.abstainedFactKeys) || !response.abstainedFactKeys.every(key => typeof key === 'string') ||
        !Array.isArray(response.claims)) throw new Error(`Response ${index} has an invalid or content-bearing shape`);
    const claims = response.claims.map((claim, claimIndex) => {
      if (!claim || typeof claim !== 'object') throw new Error(`Response ${index} claim ${claimIndex} must be an object`);
      const value = claim as Record<string, unknown>;
      if (Object.keys(value).some(key => !['key', 'value', 'citationEmailIds'].includes(key)) ||
          typeof value.key !== 'string' || typeof value.value !== 'string' ||
          !Array.isArray(value.citationEmailIds) || !value.citationEmailIds.every(Number.isSafeInteger)) {
        throw new Error(`Response ${index} claim ${claimIndex} has an invalid or content-bearing shape`);
      }
      return { key: value.key, value: value.value, citationEmailIds: value.citationEmailIds as number[] };
    });
    return {
      caseId: response.caseId,
      retrievedEmailIds: response.retrievedEmailIds as number[],
      abstainedFactKeys: response.abstainedFactKeys as string[],
      claims,
    };
  });
}

const responsePath = process.argv[2];
if (!responsePath) throw new Error('Usage: npx tsx tests/qualification/run-cited-summary-eval.ts <human-reviewed-responses.json>');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
const report = scoreCitedAnswers(fixture, parseResponses(responsePath));
console.log(JSON.stringify(report, null, 2));
