import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

const root = mkdtempSync(join(tmpdir(), 'intentmail-attachment-text-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, closeDatabase, getDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createAccount } = await import('./services/account-storage.js');
const { upsertEmail } = await import('./services/email-storage.js');
const { upsertAttachmentsForEmail } = await import('./services/attachment-storage.js');
const { captureOriginal, captureArchivePart, commitSourceArchive } = await import('./services/source-archive.js');
const { runAccountSync } = await import('../sync/account-lease.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { writeContentPolicy, readContentPolicy } = await import('../security/content-policy.js');
const { issueAccessGrant, withAccessToken, withAccount } = await import('../security/access.js');
const { indexAttachmentText } = await import('./services/attachment-text-index.js');
const { searchEmails } = await import('./services/email-storage.js');
const { EmailProvider } = await import('../types/account.js');

beforeAll(async () => { await initDatabase(); runMigrations(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

function pdf(text: string): Buffer {
  const escape = text.replace(/([\\()])/g, '\\$1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(`BT /F1 12 Tf 40 700 Td (${escape}) Tj ET`)} >>\nstream\nBT /F1 12 Tf 40 700 Td (${escape}) Tj ET\nendstream`,
  ];
  let value = '%PDF-1.4\n'; const offsets = [0];
  for (let i = 0; i < objects.length; i++) { offsets.push(Buffer.byteLength(value)); value += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`; }
  const xref = Buffer.byteLength(value); value += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) value += `${String(offset).padStart(10, '0')} 00000 n \n`;
  value += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(value);
}
function zipBomb(): Buffer {
  const name = Buffer.from('synthetic.txt'); const plain = Buffer.alloc(1024 * 1024, 0x41); const compressed = deflateRawSync(plain);
  const crc32 = (bytes: Buffer): number => {
    let crc = 0xffffffff;
    for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const checksum = crc32(plain);
  const local = Buffer.alloc(30 + name.length); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8); local.writeUInt32LE(checksum, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(plain.length, 22);
  local.writeUInt16LE(name.length, 26); name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8); central.writeUInt16LE(8, 10); central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(plain.length, 24); central.writeUInt16LE(name.length, 28); name.copy(central, 46);
  const directory = Buffer.alloc(22); directory.writeUInt32LE(0x06054b50, 0); directory.writeUInt16LE(1, 8); directory.writeUInt16LE(1, 10);
  directory.writeUInt32LE(central.length, 12); directory.writeUInt32LE(local.length + compressed.length, 16);
  return Buffer.concat([local, compressed, central, directory]);
}
const encryptedPdf = Buffer.from('JVBERi0xLjQKJcfsj6IKJSVJbnZvY2F0aW9uOiBncyAtc0RFVklDRT1wZGZ3cml0ZSAtZENvbXBhdGliaWxpdHlMZXZlbD0xLjQgLWRFbmNyeXB0aW9uPTEgLXNPd25lclBhc3N3b3JkPT8gLXNVc2VyUGFzc3dvcmQ9PyAtZE5PUEFVU0UgLWRCQVRDSCAtZFFVSUVUIC1zT3V0cHV0RmlsZT0/ID8KNSAwIG9iago8PC9MZW5ndGggNiAwIFIvRmlsdGVyIC9GbGF0ZURlY29kZT4+CnN0cmVhbQo3Tb4oKyR3HtLkUE1BhWMFYhe8XKHP5jHZ9U8LnPs19EeAhRPZm7HuppU+nIluHhncTBiMornOaCbiTJ3ouwK8fe62++g/ihav+xXdh53JqUBc8+NZZvy+3wMrHGqjMmVuZHN0cmVhbQplbmRvYmoKNiAwIG9iago5NQplbmRvYmoKNCAwIG9iago8PC9UeXBlL1BhZ2UvTWVkaWFCb3ggWzAgMCA1OTUgODQyXQovUm90YXRlIDAvUGFyZW50IDMgMCBSCi9SZXNvdXJjZXM8PC9Qcm9jU2V0Wy9QREYgL1RleHRdCi9Gb250IDggMCBSCj4+Ci9Db250ZW50cyA1IDAgUgo+PgplbmRvYmoKMyAwIG9iago8PCAvVHlwZSAvUGFnZXMgL0tpZHMgWwo0IDAgUgpdIC9Db3VudCAxCj4+CmVuZG9iagoxIDAgb2JqCjw8L1R5cGUgL0NhdGFsb2cgL1BhZ2VzIDMgMCBSCi9NZXRhZGF0YSA5IDAgUgo+PgplbmRvYmoKOCAwIG9iago8PC9SNwo3IDAgUj4+CmVuZG9iago3IDAgb2JqCjw8L0Jhc2VGb250L0hlbHZldGljYS9UeXBlL0ZvbnQKL1N1YnR5cGUvVHlwZTE+PgplbmRvYmoKOSAwIG9iago8PC9UeXBlL01ldGFkYXRhCi9TdWJ0eXBlL1hNTC9MZW5ndGggMTE4Mz4+c3RyZWFtCjw/eHBhY2tldCBiZWdpbj0n77u/JyBpZD0nVzVNME1wQ2VoaUh6cmVTek5UY3prYzlkJz8+Cjw/YWRvYmUteGFwLWZpbHRlcnMgZXNjPSJDUkxGIj8+Cjx4OnhtcG1ldGEgeG1sbnM6eD0nYWRvYmU6bnM6bWV0YS8nIHg6eG1wdGs9J1hNUCB0b29sa2l0IDIuOS4xLTEzLCBmcmFtZXdvcmsgMS42Jz4KPHJkZjpSREYgeG1sbnM6cmRmPSdodHRwOi8vd3d3LnczLm9yZy8xOTk5LzAyLzIyLXJkZi1zeW50YXgtbnMjJyB4bWxuczppWD0naHR0cDovL25zLmFkb2JlLmNvbS9pWC8xLjAvJz4KPHJkZjpEZXNjcmlwdGlvbiByZGY6YWJvdXQ9IiIgeG1sbnM6cGRmPSdodHRwOi8vbnMuYWRvYmUuY29tL3BkZi8xLjMvJyBwZGY6UHJvZHVjZXI9J0dQTCBHaG9zdHNjcmlwdCAxMC4wMi4xJy8+CjxyZGY6RGVzY3JpcHRpb24gcmRmOmFib3V0PSIiIHhtbG5zOnhtcD0naHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wLyc+PHhtcDpNb2RpZnlEYXRlPjIwMjYtMTItMTJUMjI6NTU6MDAtMDY6MDA8L3htcDpNb2RpZnlEYXRlPgo8eG1wOkNyZWF0ZURhdGU+MjAyNi0xMi0xMlQyMjo1NTowMC0wNjowMDwveG1wOkNyZWF0ZURhdGU+Cjx4bXA6Q3JlYXRvclRvb2w+VW5rbm93bkFwcGxpY2F0aW9uPC94bXA6Q3JlYXRvclRvb2w+PC9yZGY6RGVzY3JpcHRpb24+CjxyZGY6RGVzY3JpcHRpb24gcmRmOmFib3V0PSIiIHhtbG5zOnhhcE1NPSdodHRwOi8vbnMuYWRvYmUuY29tL3hhcC8xLjAvbW0vJyB4YXBNTTpEb2N1bWVudElEPSd1dWlkOmU2OWQ2MmIxLTJlY2QtMTFmZC0wMDAwLTNjYTgzYjUzNDM4MicvPgo8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIiB4bWxuczpkYz0naHR0cDovL3B1cmwub3JnL2RjL2VsZW1lbnRzLzEuMS8nIGRjOmZvcm1hdD0nYXBwbGljYXRpb24vcGRmJz48ZGM6dGl0bGU+PHJkZjpBbHQ+PHJkZjpsaSB4bWw6bGFuZz0neC1kZWZhdWx0Jz5VbnRpdGxlZDwvcmRmOmxpPjwvcmRmOkFsdD48L2RjOkRlc2NyaXB0aW9uPgo8L3JkZjpSREY+CjwveDp4bXBtZXRhPgogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgCjw/eHBhY2tldCBlbmQ9J3cnPz4KZW5kc3RyZWFtCmVuZG9iagoyIDAgb2JqCjw8L1Byb2R1Y2VyKD9bXDAyNVwzNjdcMjAxKlwzNjJcMjQxVVwyMTZcMzUxXDIwNlwyMjdcMzQ3XDMzNkAuXDIxMFwyMzY1XDAyMFwyMTNcKSkKL0NyZWF0aW9uRGF0ZSg8MWtcMzQ3XDM2NHRcMjU0XDM0MFwwMjBcMzE3XDI3MFwzMDZcMzEzXDI0MlwyMzJQMlwyMTBcMjA2IlwwMjJcMjI1PykKL01vZERhdGUoPDFrXDM0N1wzNjR0XDI1NFwzNDBcMDIwXDMxN1wyNzBcMzA2XDMxM1wyNDJcMjMyUDJcMjEwXDIwNiJcMDIyXDIyNT8pPj5lbmRvYmoKMTAgMCBvYmoKPDwvRmlsdGVyIC9TdGFuZGFyZCAvViAxIC9MZW5ndGggNDAgL1IgMiAvUCAtNCAvTyAo+NG2xMghaONzxo3Tec4EQUuc66w6oaWVqvpeS1sm9IcpCi9VICitao0n/iKZFdus7PiCUeQ65T7mJyP8Fs/TUq8bphtlkCk+PgplbmRvYmoKeHJlZgowIDExCjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDU1MSAwMDAwMCBuIAowMDAwMDAxOTY3IDAwMDAwIG4gCjAwMDAwMDA0OTIgMDAwMDAgbiAKMDAwMDAwMDM1MSAwMDAwMCBuIAowMDAwMDAwMTY4IDAwMDAwIG4gCjAwMDAwMDAzMzMgMDAwMDAgbiAKMDAwMDAwMDY0NCAwMDAwMCBuIAowMDAwMDAwNjE1IDAwMDAwIG4gCjAwMDAwMDA3MDggMDAwMDAgbiAKMDAwMDAwMjIyOSAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDExIC9Sb290IDEgMCBSIC9JbmZvIDIgMCBSCi9JRCBbPENDQkMxNzI2NkJCODk5N0Y3QjQ3QTFFMDNBNTAxQzdFPjxDQ0JDMTcyNjZCQjg5OTdGN0I0N0ExRTAzQTUwMUM3RT5dCi9FbmNyeXB0IDEwIDAgUiA+PgpzdGFydHhyZWYKMjM3MAolJUVPRgo=', 'base64');

async function fixture(mimeType: string, bytes: Buffer) {
  const account = createAccount({ provider: EmailProvider.IMAP, email: `text-${Math.random()}@example.invalid` }); approveFixtureAccount(account.id);
  const token = issueAccessGrant({ label: 'synthetic attachment text fixture', accountIds: [account.id], capabilities: ['read', 'sync'] }).token;
  const enabled = { ...readContentPolicy(account.id), attachmentTextSearch: true };
  writeContentPolicy(account.id, enabled);
  const key = { accountId: account.id, folderId: 'INBOX', epoch: '1', remoteId: `remote-${account.id}` };
  let emailId = 0; let attachmentId = 0;
  await withAccessToken(token, () => withAccount(account.id, () => runAccountSync(account.id, async () => {
    const sourceId = await captureOriginal(key, [Buffer.from('synthetic original')]);
    const partId = `fixture-${account.id}`; await captureArchivePart(account.id, sourceId, partId, [bytes], { expectedSize: bytes.length, maxBytes: bytes.length + 1 });
    const email = upsertEmail({ accountId: account.id, providerMessageId: `fixture-${account.id}`, from: { address: 'sender@example.invalid' }, to: [],
      subject: 'Attachment indexing fixture', bodyText: 'ordinary message text', date: '2026-01-01T00:00:00.000Z', hasAttachments: true });
    emailId = email.id;
    getDatabase().transaction(() => commitSourceArchive(account.id, sourceId, email.id)).immediate();
    attachmentId = upsertAttachmentsForEmail(email.id, [{ filename: 'fixture', mimeType, sizeBytes: bytes.length, providerAttachmentId: partId }])[0].id;
  })));
  return { accountId: account.id, emailId, attachmentId, token };
}

describe('bounded local attachment text indexing', () => {
  it('indexes local text and PDF in isolation and search remains account-scoped', async () => {
    const textBytes = Buffer.from('Attachment contains unique-quartz-catalogue-phrase.');
    const plain = await fixture('text/plain', textBytes); const document = await fixture('application/pdf', pdf('unique-marble-ledger-phrase'));
    const run = async (accountId: number, token: string, options = { timeoutMs: 15_000 }) => withAccessToken(token, () => withAccount(accountId, () => indexAttachmentText(accountId, options)));
    const plainResult = await run(plain.accountId, plain.token); const pdfResult = await run(document.accountId, document.token);
    expect(plainResult).toMatchObject({ processed: 1, indexed: 1, errors: [] });
    expect(pdfResult).toMatchObject({ processed: 1, indexed: 1, errors: [] });
    expect(JSON.stringify([plainResult, pdfResult])).not.toContain(textBytes.toString());
    expect((await withAccessToken(plain.token, () => searchEmails({ accountId: plain.accountId, query: 'unique-quartz-catalogue-phrase' }))).items.map(e => e.id)).toEqual([plain.emailId]);
    expect((await withAccessToken(plain.token, () => searchEmails({ accountId: plain.accountId, query: 'unique-marble-ledger-phrase' }))).items).toHaveLength(0);
    expect((await withAccessToken(document.token, () => searchEmails({ accountId: document.accountId, query: 'unique-marble-ledger-phrase' }))).items.map(e => e.id)).toEqual([document.emailId]);
    const stored = getDatabase().prepare('SELECT extracted_text,text_source_sha256,text_extractor_version,text_extraction_status FROM attachments WHERE id=?').get(plain.attachmentId) as
      { extracted_text: string; text_source_sha256: string; text_extractor_version: string; text_extraction_status: string };
    expect(stored).toMatchObject({ extracted_text: textBytes.toString(), text_source_sha256: createHash('sha256').update(textBytes).digest('hex'), text_extraction_status: 'indexed' });
    expect(stored.text_extractor_version).toContain('pdfjs-6.5.438');
    writeContentPolicy(plain.accountId, { ...readContentPolicy(plain.accountId), attachmentTextSearch: false });
    expect((await withAccessToken(plain.token, () => searchEmails({ accountId: plain.accountId, query: 'unique-quartz-catalogue-phrase' }))).items).toHaveLength(0);
    writeContentPolicy(plain.accountId, { ...readContentPolicy(plain.accountId), attachmentTextSearch: true });
    expect(await run(plain.accountId, plain.token, { rebuild: true })).toMatchObject({ processed: 1, indexed: 1, errors: [] });
    expect((await withAccessToken(plain.token, () => searchEmails({ accountId: plain.accountId, query: 'unique-quartz-catalogue-phrase' }))).items.map(e => e.id)).toEqual([plain.emailId]);
  }, 30_000);

  it('rejects indexing without explicit account policy and never opens unsupported archives', async () => {
    const bomb = zipBomb(); expect(bomb.length).toBeLessThan(2048);
    const archive = await fixture('application/zip', bomb);
    writeContentPolicy(archive.accountId, { ...readContentPolicy(archive.accountId), attachmentTextSearch: false });
    await expect(withAccessToken(archive.token, () => withAccount(archive.accountId, () => indexAttachmentText(archive.accountId)))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    writeContentPolicy(archive.accountId, { ...readContentPolicy(archive.accountId), attachmentTextSearch: true });
    expect(await withAccessToken(archive.token, () => withAccount(archive.accountId, () => indexAttachmentText(archive.accountId)))).toMatchObject({ processed: 1, indexed: 0, unsupported: 1, errors: [] });
  });

  it('kills an over-budget worker and reports a timeout without exposing parser content', async () => {
    const item = await fixture('application/pdf', pdf('timeout fixture only'));
    expect(await withAccessToken(item.token, () => withAccount(item.accountId, () => indexAttachmentText(item.accountId, { timeoutMs: 1 })))).toMatchObject({
      processed: 1, errors: [{ attachmentId: item.attachmentId, code: 'PARSER_TIMEOUT' }],
    });
    expect(getDatabase().prepare('SELECT text_extraction_status,extracted_text FROM attachments WHERE id=?').get(item.attachmentId)).toMatchObject({ text_extraction_status: 'timeout', extracted_text: null });
    const malformed = await fixture('application/pdf', Buffer.from('not a valid PDF'));
    const failure = await withAccessToken(malformed.token, () => withAccount(malformed.accountId, () => indexAttachmentText(malformed.accountId, { timeoutMs: 15_000 })));
    expect(failure.errors).toEqual([{ attachmentId: malformed.attachmentId, code: 'PDF_PARSE_FAILED' }]);
    expect(await withAccessToken(malformed.token, () => withAccount(malformed.accountId, () => runAccountSync(malformed.accountId, async () => 'sync-alive')))).toBe('sync-alive');
  }, 30_000);

  it('recognizes encrypted PDF without extracting it', async () => {
    const item = await fixture('application/pdf', encryptedPdf);
    const result = await withAccessToken(item.token, () => withAccount(item.accountId, () => indexAttachmentText(item.accountId, { timeoutMs: 15_000 })));
    expect(result).toMatchObject({ processed: 1, indexed: 0, errors: [{ attachmentId: item.attachmentId, code: 'PDF_ENCRYPTED' }] });
    expect(getDatabase().prepare('SELECT text_extraction_status,extracted_text FROM attachments WHERE id=?').get(item.attachmentId)).toMatchObject({ text_extraction_status: 'encrypted', extracted_text: null });
  }, 45_000);
});
