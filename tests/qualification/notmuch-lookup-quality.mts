/** Run the identical known-item corpus and unmodified questions against notmuch. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { populateLookups } from './lookup-fixture.mts';

const count = Number(process.argv[2] ?? 1000);
assert.ok(count === 1000 || count === 100000);
process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), 'intentmail-notmuch-lookup-'));
const mail = join(root, 'mail');
const config = join(root, 'notmuch.conf');
const run = (...args: string[]) => execFileSync('notmuch', ['--config=' + config, ...args], { encoding: 'utf8' }).trim();
try {
  mkdirSync(mail);
  writeFileSync(config, '[database]\npath=' + mail + '\n[user]\nname=Synthetic\nprimary_email=synthetic@example.invalid\n');
  const { judgments, fingerprint } = populateLookups(count, (id, subject, text) => {
    assert.match(id, /^[\w.-]+$/);
    assert.doesNotMatch(subject, /[\r\n]/);
    writeFileSync(join(mail, id), [
      'From: fixture@example.invalid', 'To: synthetic@example.invalid', 'Date: Thu, 01 Jan 2026 12:00:00 +0000',
      'Message-ID: <' + id + '@example.invalid>', 'Subject: ' + subject, 'Content-Type: text/plain; charset=UTF-8', '', text,
    ].join('\r\n'), { flag: 'wx' });
  });
  const started = performance.now();
  run('new', '--quiet');
  const indexMs = performance.now() - started;
  assert.equal(Number(run('count', '*')), count);
  const search = (query: string): string[] =>
    JSON.parse(run('search', '--output=messages', '--format=json', '--limit=10', '--', query));
  const ranks = judgments.map(({ index, target, query }) => {
    const expected = target + '@example.invalid';
    assert.deepEqual(search('id:' + expected), [expected]);
    const rank = (expression: string) => {
      const position = search(expression).indexOf(expected);
      return position < 0 ? null : position + 1;
    };
    const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
    return { index, verbatim: rank(query), disjunction: rank(words.map(word => '"' + word + '"').join(' OR ')) };
  });
  function score(mode: 'verbatim' | 'disjunction') {
    const positions = ranks.map(row => row[mode]).filter((n): n is number => n !== null);
    return { recallAt10: positions.length / ranks.length,
      ndcgAt10: positions.reduce((sum, n) => sum + 1 / Math.log2(n + 1), 0) / ranks.length };
  }
  console.log(JSON.stringify({ version: run('--version'), count, fingerprint, questions: ranks.length, indexMs,
    queryMode: 'verbatim and token disjunction; default notmuch search ordering; identical message dates',
    idControlsPassed: ranks.length, verbatim: score('verbatim'), disjunction: score('disjunction'), ranks }, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
