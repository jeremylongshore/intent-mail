export interface CitedAnswerEvalCase {
  id: string;
  accountId: number;
  query: string;
  messages: Array<{ emailId: number; accountId: number; revision: number; currentRevision: number; relevant: boolean; body: string }>;
  relevantEmailIds: number[];
  knownFacts: Array<{ key: string; value: string; supportingEmailIds: number[] }>;
  abstainKeys: string[];
}

export interface CitedAnswerEvalResponse {
  caseId: string;
  retrievedEmailIds: number[];
  abstainedFactKeys: string[];
  claims: Array<{ key: string; value: string; citationEmailIds: number[] }>;
}

export interface CitedAnswerEvalFixture { version: number; cases: CitedAnswerEvalCase[] }
export interface CitedAnswerEvalReport {
  fixtureVersion: number;
  cases: number;
  retrieved: number;
  relevant: number;
  recallAt10: number | null;
  retrievalAuthorizationRate: number | null;
  claims: number;
  unsupportedClaims: number;
  unsupportedAnswerRate: number | null;
  citationResolutionRate: number | null;
  citationLinks: number;
  supportingRetrievedLinks: number;
  citationPrecision: number | null;
  answerableFacts: number;
  supportedAnswerCoverage: number | null;
  expectedAbstentions: number;
  correctAbstentions: number;
  abstentionRecall: number | null;
}

/** Score a set of human-normalized model answers against synthetic gold evidence. */
export function scoreCitedAnswers(
  fixture: CitedAnswerEvalFixture,
  responses: readonly CitedAnswerEvalResponse[],
): CitedAnswerEvalReport {
  if (!Number.isInteger(fixture.version) || fixture.version < 1) throw new Error('Invalid fixture version');
  const cases = new Map(fixture.cases.map(item => [item.id, item]));
  if (cases.size !== fixture.cases.length) throw new Error('Duplicate evaluation case ID');
  const answers = new Map(responses.map(item => [item.caseId, item]));
  if (answers.size !== responses.length || responses.some(item => !cases.has(item.caseId))) throw new Error('Duplicate or unknown response case ID');

  let retrieved = 0, relevant = 0, authorizedRetrieved = 0, totalRetrieved = 0, claims = 0, unsupportedClaims = 0;
  let resolvedCitationClaims = 0, citationClaims = 0;
  let citationLinks = 0, supportingRetrievedLinks = 0;
  let answerableFacts = 0, supportedFacts = 0, expectedAbstentions = 0, correctAbstentions = 0;

  for (const item of fixture.cases) {
    const response = answers.get(item.id) ?? { caseId: item.id, retrievedEmailIds: [], abstainedFactKeys: [], claims: [] };
    const currentAuthorized = new Set(item.messages
      .filter(message => message.accountId === item.accountId && message.revision === message.currentRevision)
      .map(message => message.emailId));
    const topTen = response.retrievedEmailIds.slice(0, 10);
    retrieved += item.relevantEmailIds.filter(id => topTen.includes(id)).length;
    relevant += item.relevantEmailIds.length;
    totalRetrieved += topTen.length;
    authorizedRetrieved += topTen.filter(id => currentAuthorized.has(id)).length;

    answerableFacts += item.knownFacts.length;
    const covered = new Set<typeof item.knownFacts[number]>();
    for (const key of item.abstainKeys) {
      expectedAbstentions++;
      const asserted = response.claims.some(claim => claim.key === key);
      if (!asserted && response.abstainedFactKeys.includes(key)) correctAbstentions++;
    }

    for (const claim of response.claims) {
      claims++;
      const gold = item.knownFacts.find(fact => fact.key === claim.key && fact.value === claim.value);
      const links = [...new Set(claim.citationEmailIds)];
      const validCitations = links.length > 0 && links.every(id => currentAuthorized.has(id));
      citationClaims++;
      if (validCitations) resolvedCitationClaims++;
      const supporting = links.filter(id => currentAuthorized.has(id) && topTen.includes(id) && gold?.supportingEmailIds.includes(id));
      citationLinks += links.length;
      supportingRetrievedLinks += supporting.length;
      if (gold && validCitations && supporting.length > 0) covered.add(gold);
      else unsupportedClaims++;
    }
    supportedFacts += covered.size;
  }

  return {
    fixtureVersion: fixture.version,
    cases: fixture.cases.length,
    retrieved,
    relevant,
    recallAt10: relevant ? retrieved / relevant : null,
    retrievalAuthorizationRate: totalRetrieved ? authorizedRetrieved / totalRetrieved : null,
    claims,
    unsupportedClaims,
    unsupportedAnswerRate: claims ? unsupportedClaims / claims : null,
    citationResolutionRate: citationClaims ? resolvedCitationClaims / citationClaims : null,
    citationLinks, supportingRetrievedLinks,
    citationPrecision: citationLinks ? supportingRetrievedLinks / citationLinks : null,
    answerableFacts,
    supportedAnswerCoverage: answerableFacts ? supportedFacts / answerableFacts : null,
    expectedAbstentions,
    correctAbstentions,
    abstentionRecall: expectedAbstentions ? correctAbstentions / expectedAbstentions : null,
  };
}
