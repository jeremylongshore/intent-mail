import { createHash } from 'node:crypto';
import { generateMessages } from '../../src/benchmarks/corpus.js';

const sites = ['Ashford', 'Bellgrove', 'Cedarbank', 'Dunwick', 'Eastport', 'Fernhill', 'Goldmere', 'Hartwell', 'Ivydale', 'Juniper'];
// Each record describes a distinct event at one named site. Each question asks for that record.
const scenarios = [
  ['Boiler service', 'The heating technician replaced the pressure valve.', 'Who fixed the heater at'],
  ['Freight delay', 'The pallet missed the overnight truck and will arrive on Thursday.', 'Why is the delivery late at'],
  ['Invoice correction', 'Accounts payable removed the duplicate charge and issued a credit.', 'Which bill was adjusted at'],
  ['Lift inspection', 'The elevator passed its annual safety examination.', 'Did the passenger hoist pass its check at'],
  ['Access badge return', 'The contractor handed the key card back to reception.', 'Where was the building pass turned in at'],
  ['Room reservation', 'The auditorium is booked for the staff briefing next Wednesday.', 'Which space was set aside for the team meeting at'],
  ['Water shutoff', 'Plumbing repairs require the main supply to be closed overnight.', 'Why will the taps run dry at'],
  ['Roof leak', 'Rain entered through damaged flashing above the attic.', 'What caused the wet ceiling at'],
  ['Catering order', 'Lunch for the training group includes vegetarian sandwiches.', 'What food was arranged for the class at'],
  ['Network outage', 'A broken fiber link interrupted the internet connection.', 'Why did broadband go down at'],
] as const;

export const lookupQuestions = sites.flatMap(site => scenarios.map(([subject, text, question]) => ({
  site, subject, text, question, query: question + ' ' + site + '?',
}))).map((item, index) => ({ ...item, index, target: 'event-' + index }));

export function populateLookups(count: number, insert: (id: string, subject: string, text: string) => void) {
  const fingerprint = createHash('sha256');
  for (const message of generateMessages('lookup-distractors-v1', count - 100)) {
    insert(message.id, message.subject, message.text);
    fingerprint.update(message.mimeSha256);
  }
  for (const { site, subject, text, question, target } of lookupQuestions) {
    insert(target, site + ' ' + subject, text);
    fingerprint.update(JSON.stringify([target, site, subject, text, question]));
  }
  return { fingerprint: fingerprint.digest('hex'), judgments: lookupQuestions };
}
