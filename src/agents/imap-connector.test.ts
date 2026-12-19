import { describe, expect, it, vi } from 'vitest';
import { simpleParser } from 'mailparser';
import { ImapEmailConnector } from './imap-connector.js';

describe('ImapEmailConnector.getEmails', () => {
  function setup(status: false | { messages: number }) {
    const release = vi.fn();
    const client = {
      getMailboxLock: vi.fn().mockResolvedValue({ release }),
      status: vi.fn().mockResolvedValue(status),
      fetch: vi.fn().mockReturnValue((async function* () { yield* []; })()),
    };
    const connector = new ImapEmailConnector();
    Object.assign(connector, { client });
    return { connector, client, release };
  }

  it('rejects unavailable mailbox status without fetching and releases the lock', async () => {
    const { connector, client, release } = setup(false);

    await expect(connector.getEmails('inbox')).rejects.toThrow('Unable to read mailbox status');

    expect(client.fetch).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('fetches the requested recent range when mailbox status succeeds', async () => {
    const { connector, client, release } = setup({ messages: 12 });

    await expect(connector.getEmails('inbox', 10)).resolves.toEqual([]);

    expect(client.status).toHaveBeenCalledWith('INBOX', { messages: true });
    expect(client.fetch).toHaveBeenCalledWith('3:*', {
      envelope: true,
      flags: true,
      bodyStructure: true,
    });
    expect(release).toHaveBeenCalledOnce();
  });

  it('keeps search and message reads read-only and releases their locks', async () => {
    const release = vi.fn();
    const message = { uid: 7, flags: new Set(['\\Seen']), envelope: {
      from: [{ name: 'Synthetic Sender', address: 'sender@example.test' }],
      to: [{ address: 'recipient@example.test' }], cc: [], subject: 'Fixture subject',
      date: new Date('2026-01-01T00:00:00Z'),
    }, source: Buffer.from('Synthetic body') };
    const client = {
      getMailboxLock: vi.fn().mockResolvedValue({ release }),
      search: vi.fn().mockResolvedValue([7]),
      fetch: vi.fn().mockImplementation(async function* () { yield message; }),
    };
    const connector = new ImapEmailConnector();
    Object.assign(connector, { client });
    const results = await connector.search({ folder: 'Sent', query: 'Fixture', from: 'sender@example.test',
      to: 'recipient@example.test', subject: 'Fixture subject', isRead: true,
      after: new Date('2025-01-01'), before: new Date('2027-01-01') });
    expect(results.map(r => r.email.id)).toEqual(['7']);
    expect(results[0].email).toMatchObject({ subject: 'Fixture subject', isRead: true, isStarred: false });
    expect(await connector.getEmail('7')).toMatchObject({ id: '7', from: { email: 'sender@example.test' } });
    expect(client.getMailboxLock.mock.calls).toEqual([
      ['Sent', { readOnly: true }], ['INBOX', { readOnly: true }],
    ]);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('denies every mailbox mutation before calling an IMAP or SMTP method', async () => {
    const connector = new ImapEmailConnector();
    const draft = { to: [{ email: 'synthetic@example.test' }], subject: 'Synthetic', body: 'Fixture' };
    const mutations = [
      () => connector.applyLabel(['7'], 'Test'), () => connector.removeLabel(['7'], 'Test'),
      () => connector.createLabel('Test'), () => connector.deleteLabel('Test'),
      () => connector.createDraft(draft), () => connector.updateDraft('7', draft),
      () => connector.deleteDraft('7'), () => connector.send(draft),
      () => connector.markAsRead(['7']), () => connector.markAsUnread(['7']),
      () => connector.star(['7']), () => connector.unstar(['7']),
      () => connector.trash(['7']), () => connector.archive(['7']),
    ];
    for (const mutation of mutations) await expect(mutation()).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });
});

describe('writable Gmail IMAP draft fixture', () => {
  it('appends multipart MIME, returns the real UID and preserves the original if replacement is unconfirmed', async () => {
    const connector = new ImapEmailConnector();
    const append = vi.fn().mockResolvedValueOnce({ uid: 17 }).mockResolvedValueOnce({});
    const messageDelete = vi.fn().mockResolvedValue(true);
    Object.assign(connector, { client: { append, messageDelete, getMailboxLock: async () => ({ release: vi.fn() }) }, config: { preset: 'gmail', readOnly: false },
      userEmail: 'owner@example.invalid' });
    const draft = { to: [{ email: 'recipient@example.invalid' }], bcc: [{ email: 'blind@example.invalid' }],
      subject: 'Résumé 東京', body: 'Résumé =41', bodyHtml: '<p>東京</p>', replyToMessageId: '<parent@example.invalid>',
      attachments: [{ filename: 'part.txt', id: 'cid', mimeType: 'text/plain', size: 3, content: 'YWJj' }] };
    await expect(connector.createDraft(draft)).resolves.toBe('17');
    const [folder, raw, flags] = append.mock.calls[0];
    expect([folder, flags]).toEqual(['[Gmail]/Drafts', ['\\Draft']]);
    const parsed = await simpleParser(raw);
    expect(parsed).toMatchObject({ subject: draft.subject, text: draft.body, html: draft.bodyHtml,
      inReplyTo: draft.replyToMessageId, bcc: { value: [{ address: 'blind@example.invalid' }] } });
    expect(parsed.attachments[0].content.toString()).toBe('abc');
    await expect(connector.updateDraft('17', draft)).rejects.toThrow('confirmed provider UID');
    expect(messageDelete).not.toHaveBeenCalled();
    append.mockResolvedValueOnce({ uid: 18 });
    await expect(connector.updateDraft('17', draft)).resolves.toBe('18');
    expect(messageDelete).toHaveBeenCalledWith('17', { uid: true });
    append.mockResolvedValueOnce({ uid: 19 });
    messageDelete.mockResolvedValueOnce(false);
    await expect(connector.updateDraft('18', draft)).rejects.toMatchObject({
      code: 'DRAFT_REPLACEMENT_UNRECONCILED', originalUid: '18', replacementUid: '19',
    });
  });
});
