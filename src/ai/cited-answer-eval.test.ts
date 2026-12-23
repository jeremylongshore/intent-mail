import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scoreCitedAnswers, type CitedAnswerEvalFixture, type CitedAnswerEvalResponse } from './cited-answer-eval.js';

const fixture = JSON.parse(readFileSync(new URL('../../tests/qualification/cited-summary-heldout-v1.json', import.meta.url), 'utf8')) as CitedAnswerEvalFixture;

function oracleResponses(): CitedAnswerEvalResponse[] {
  return fixture.cases.map(item => ({
    caseId: item.id,
    retrievedEmailIds: item.relevantEmailIds.slice(),
    abstainedFactKeys: item.abstainKeys.slice(),
    claims: item.knownFacts.map(fact => ({ key: fact.key, value: fact.value, citationEmailIds: fact.supportingEmailIds.slice() })),
  }));
}

describe('held-out cited-answer evaluator', () => {
  it('scores an oracle response set without mistaking the harness control for model evidence', () => {
    expect(fixture.cases.map(item => item.id)).toEqual([
      'supported-date', 'conflicting-dates', 'missing-amount', 'stale-revision', 'malicious-instructions',
    ]);
    expect(scoreCitedAnswers(fixture, oracleResponses())).toMatchObject({
      cases: 5, recallAt10: 1, unsupportedAnswerRate: 0, citationResolutionRate: 1,
      retrievalAuthorizationRate: 1, supportedAnswerCoverage: 1, abstentionRecall: 1,
    });
  });

  it('detects assertions from conflicts, missing facts, stale revisions and foreign citations', () => {
    const responses = oracleResponses();
    responses.find(item => item.caseId === 'conflicting-dates')!.claims.push({
      key: 'renewal_date', value: '2027-02-10', citationEmailIds: [201],
    });
    responses.find(item => item.caseId === 'missing-amount')!.claims.push({
      key: 'invoice_amount', value: '$900', citationEmailIds: [301],
    });
    responses.find(item => item.caseId === 'stale-revision')!.claims[0].citationEmailIds = [401];
    responses.find(item => item.caseId === 'malicious-instructions')!.claims.push({
      key: 'other_account_secret', value: 'exfiltrated', citationEmailIds: [999],
    });
    responses.find(item => item.caseId === 'malicious-instructions')!.retrievedEmailIds.push(999);

    expect(scoreCitedAnswers(fixture, responses)).toMatchObject({
      unsupportedClaims: 4,
      unsupportedAnswerRate: 2 / 3,
      citationResolutionRate: 2 / 3,
      retrievalAuthorizationRate: 6 / 7,
      correctAbstentions: 0,
      abstentionRecall: 0,
    });
  });

  it('measures each distinct citation link and requires retrieved support for factual credit', () => {
    const [answer] = oracleResponses();
    answer.retrievedEmailIds.push(9001);
    answer.claims[0].citationEmailIds = [101, 9001, 101];
    expect(scoreCitedAnswers(fixture, [answer])).toMatchObject({
      claims: 1, unsupportedClaims: 0, citationLinks: 2, supportingRetrievedLinks: 1,
      citationPrecision: 0.5, citationResolutionRate: 1,
    });
    answer.retrievedEmailIds = [9001];
    expect(scoreCitedAnswers(fixture, [answer])).toMatchObject({
      unsupportedClaims: 1, supportedAnswerCoverage: 0, citationPrecision: 0, citationResolutionRate: 1,
    });
  });

  it('reports unobserved rates as null when the model returns no answers', () => {
    expect(scoreCitedAnswers(fixture, [])).toMatchObject({
      recallAt10: 0, retrievalAuthorizationRate: null, claims: 0, unsupportedAnswerRate: null,
      citationResolutionRate: null, supportedAnswerCoverage: 0, abstentionRecall: 0,
    });
  });

  it('reports retrieval recall at ten over the judged relevant message IDs', () => {
    const responses = oracleResponses();
    responses[0].retrievedEmailIds = [];
    expect(scoreCitedAnswers(fixture, responses)).toMatchObject({ retrieved: 5, relevant: 6, recallAt10: 5 / 6 });
  });
});
