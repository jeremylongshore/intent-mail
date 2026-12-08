/** Query oracle tests execute real SQLite/FTS5, rather than comparing SQL spellings. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAbsoluteDate, parseQuery, parseRelativeDate, parseSize } from './query-parser.js';
import { astToSql, queryToSql } from './query-to-sql.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-query-oracle-')); const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'archive.db');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { searchEmails, searchEmailsWithGmailQuery } = await import('../storage/services/email-storage.js');
const { withAccessToken, issueAccessGrant } = await import('../security/access.js');
let token: string;
beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts(id,provider,backend,email) VALUES (1,'imap','imap','reader@example.invalid'),(2,'imap','imap','other@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,from_address,from_name,to_addresses,cc_addresses,bcc_addresses,subject,body_text,date,flags,labels,has_attachments,size_bytes) VALUES
    (11,1,'one','alice@example.invalid',NULL,'[{"address":"team@example.invalid"}]',NULL,NULL,'alpha','red apple weekly report','2026-01-02T01:00:00Z','','["INBOX"]',1,2048),
    (12,1,'two','bob@example.invalid','Alice','[{"address":"bob@example.invalid","name":"team@example.invalid"}]','[{"address":"review@example.invalid"}]','[{"address":"hidden@example.invalid"}]','beta','blue pear','2026-01-01T21:00:00-04:00','SEEN,FLAGGED','["INBOX-sub"]',1,4096),
    (13,1,'three','not-alice@example.invalid','Carol','[]',NULL,NULL,'gamma Café 日本語','red pear café 日本語','2026-01-02T02:00:00Z','','["INBOX","IMPORTANT"]',0,0),
    (14,1,'four','carol@example.invalid',NULL,'[]',NULL,NULL,'delta','blue apple youtube.com','2026-01-01T20:00:00Z','SEEN','["INBOX","MUTED"]',0,NULL),
    (15,1,'five','ALICE@example.invalid',NULL,'[]',NULL,NULL,'100%_budget',NULL,'2026-02-28T12:00:00Z','','["Archive"]',0,100),
    (21,2,'foreign','alice@example.invalid',NULL,'[{"address":"team@example.invalid"}]',NULL,NULL,'foreign','red apple weekly report','2026-03-01T00:00:00Z','','["INBOX"]',1,2048);
    INSERT INTO attachments(email_id,filename,mime_type,size_bytes) VALUES
    (11,'report.pdf','application/pdf',2048),(12,'report.docx','application/msword',4096);
    INSERT INTO mail_folders(account_id,folder_id,display_name,role) VALUES (1,'inbox','INBOX','inbox'),(1,'work','工作','archive'),(2,'inbox','INBOX','inbox');
    INSERT INTO message_sources(account_id,folder_id,epoch,remote_id,email_id,present) VALUES (1,'inbox','1','1',11,1),(1,'work','1','2',13,1),(1,'inbox','1','3',13,0),(2,'inbox','1','1',21,1);`);
  token = issueAccessGrant({ label: 'query oracle', accountIds: [1] }).token;
});
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
const cases: [string, number[]][] = [
  ['', [11,12,13,14,15]], ['red', [11,13]], ['"weekly report"', [11]], ['café', [13]], ['日本語', [13]],
  ['red OR blue', [11,12,13,14]], ['red apple', [11]], ['red OR blue from:bob@example.invalid', [11,12,13]],
  ['(red OR blue) from:bob@example.invalid', [12]], ['red AND (apple OR pear)', [11,13]],
  ['-(red OR blue)', [15]], ['-red -blue', [15]], ['NOT NOT red', [11,13]],
  ['from:alice@example.invalid', [11,15]], ['-from:alice@example.invalid', [12,13,14]],
  ['to:team@example.invalid', [11]], ['-to:team@example.invalid', [12,13,14,15]],
  ['cc:review@example.invalid', [12]], ['-cc:review@example.invalid', [11,13,14,15]], ['bcc:hidden@example.invalid', [12]],
  ['subject:alpha OR red', [11,13]], ['subject:"100%_budget"', [15]], ['subject:100_', []],
  ['label:INBOX', [11,13,14]], ['-label:INBOX', [12,15]], ['in:inbox', [11,14]], ['folder:"工作"', [13]],
  ['in:anywhere', [11,12,13,14,15]], ['-in:anywhere', []], ['-folder:inbox', [12,13,15]],
  ['has:attachment', [11,12]], ['-has:attachment', [13,14,15]], ['filename:report.pdf', [11]], ['-filename:report.pdf', [12,13,14,15]],
  ['has:document', [12]], ['has:drive', []], ['has:spreadsheet', []], ['has:presentation', []],
  ['has:youtube', [14]], ['-has:youtube', [11,12,13,15]],
  ['is:read', [12,14]], ['is:unread', [11,13,15]], ['-is:unread', [12,14]], ['is:starred', [12]], ['is:important', [13]], ['is:muted', [14]], ['is:snoozed', []],
  ['larger:2K', [12]], ['-larger:2K', [11,13,14,15]], ['smaller:1K', [13,14,15]],
  ['before:2026-01-02', [14]], ['after:2026-01-02T01:00:00Z', [13,15]], ['after:2026-01-01T21:00:00-04:00', [13,15]],
  ['-before:2026-01-02', [11,12,13,15]], ['"red OR blue"', []], ['"say \\"hello\\""', []], ['"* {x}: [red]"', []],
];
describe('independent query result oracle', () => {
  it.each(cases)('%s returns exactly the expected authorized IDs', async (query, expected) => {
    await withAccessToken(token, () => {
      const direct = searchEmails({ query, limit: 100, offset: 0 });
      expect(direct.items.map(e => e.id).sort((a,b) => a-b)).toEqual(expected); expect(direct.total).toBe(expected.length);
      expect(searchEmailsWithGmailQuery({ gmailQuery: query, limit: 100, offset: 0 })).toEqual(direct);
    });
  });
  it('combines exact structured filters with the Boolean query and sorts equal instants by local ID', async () => {
    await withAccessToken(token, () => {
      expect(searchEmails({ query: 'red OR blue', from: 'alice@example.invalid', folder: 'inbox', limit: 10, offset: 0 }).items.map(e => e.id)).toEqual([11]);
      expect(searchEmails({ to: 'team@example.invalid', limit: 10, offset: 0 }).items.map(e => e.id)).toEqual([11]);
      expect(searchEmails({ cc: 'review@example.invalid', bcc: 'hidden@example.invalid', limit: 10, offset: 0 }).items.map(e => e.id)).toEqual([12]);
      expect(searchEmails({ excludeLabels: ['INBOX'], limit: 10, offset: 0 }).items.map(e => e.id)).toEqual([15,12]);
      expect(searchEmails({ dateFrom: '2026-01-01T21:00:00-04:00', dateTo: '2026-01-02T01:00:00Z', limit: 10, offset: 0 }).items.map(e => e.id)).toEqual([12,11]);
      expect(() => searchEmails({ accountId: 2, limit: 10, offset: 0 })).toThrow('Access denied');
    });
  });
  it.each(['"unterminated', 'from:', 'has:invalid', 'unknown:x', 'red OR', 'OR red', 'red AND', '()', ')', '((red)', '(OR)', '-(OR)', 'after:2026-02-30', 'before:2026-01-01T12:00:00', 'larger:999999999999999999999G', 'x'.repeat(8193), '('.repeat(17)+'x'+')'.repeat(17), Array(257).fill('x').join(' '), '\u0000'])('rejects invalid/budgeted input without fallback: %s', async query => {
    expect(parseQuery(query).success).toBe(false);
    await withAccessToken(token, () => expect(() => searchEmailsWithGmailQuery({ gmailQuery: query, limit: 10, offset: 0 })).toThrow());
  });
  it('rejects invalid ASTs, limits and impossible dates without interpolation or calendar rollover', async () => {
    expect(() => astToSql({ conditions: [{ type: 'bad' } as never], rawQuery: '' })).toThrow();
    expect(await queryToSql('unknown:value')).toBeNull(); expect((await queryToSql('"hello"'))?.useFts).toBe(true);
    expect(parseSize('9999999999999999999999')).toBeNull();
    for (const date of ['2026-02-29', '02/30/2026', 'Feb 30 2026', 'Januaryy 1 2026', '2026-13-01', '2026-01-01T24:00:00Z']) expect(parseAbsoluteDate(date)).toBeNull();
    expect(parseRelativeDate('1m', new Date('2024-03-31T12:00:00Z'))).toBe('2024-02-29');
    expect(parseRelativeDate('1y', new Date('2024-02-29T12:00:00Z'))).toBe('2023-02-28');
    expect(parseRelativeDate('999999999999y')).toBeNull();
    for (const filter of [{ limit: 10001, offset: 0 }, { limit: 10, offset: -1 }, { dateFrom: 'yesterday', limit: 10, offset: 0 }]) {
      await withAccessToken(token, () => expect(() => searchEmails(filter)).toThrow());
    }
  });
});
