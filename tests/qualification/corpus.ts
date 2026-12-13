/** Deterministic provider-independent changes. No production storage/collector imports. */
import { createHash } from 'node:crypto';
export type Provider = 'imap' | 'gmail' | 'graph';
export type Phase = 0 | 1 | 2;
export type Change = { kind: 'arrive'; id: number; folder: string } | { kind: 'flag' | 'move' | 'delete'; id: number };
export const folders = ['INBOX', 'Sent', 'Projects/Deep', 'Archive'];
export const date = '2026-12-08T00:00:00.000Z';
export const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export function changes(count: number): Change[] {
  if (!Number.isSafeInteger(count) || count < 100 || count > 100000 || count % 100) throw new Error('Changes must be a multiple of 100, from 100 to 100000');
  const arrivals = Array.from({ length: count * .8 }, (_, id): Change => ({ kind: 'arrive', id, folder: folders[id % 3]! }));
  return [...arrivals.slice(0, count * .6), ...arrivals.slice(count * .6),
    ...Array.from({ length: count * .1 }, (_, id): Change => ({ kind: 'flag', id })),
    ...Array.from({ length: count * .05 }, (_, i): Change => ({ kind: 'move', id: count * .1 + i })),
    ...Array.from({ length: count * .05 }, (_, i): Change => ({ kind: 'delete', id: count * .15 + i }))];
}
export const messageId = (id: number) => `synthetic-${id}`;
export const part = (id: number) => id % 20 === 0 ? Buffer.from([id % 256, 0, 255, 128, 13, 10]) : null;
export const body = (id: number) => `Deterministic café body ${id}.`;
export function original(id: number): Buffer {
  const headers = `From: Synthetic <sender@example.invalid>\r\nTo: owner@example.invalid\r\nSubject: Synthetic ${id}\r\nDate: Tue, 08 Dec 2026 00:00:00 +0000\r\nMessage-ID: <${messageId(id)}@example.invalid>\r\nMIME-Version: 1.0\r\n`;
  const attachment = part(id);
  return Buffer.from(headers + (attachment ? `Content-Type: multipart/mixed; boundary=fixture\r\n\r\n--fixture\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body(id)}\r\n--fixture\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="fixture.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${attachment.toString('base64')}\r\n--fixture--\r\n` : `Content-Type: text/plain; charset=utf-8\r\n\r\n${body(id)}\r\n`));
}
export interface Message { id: number; folder: string; uid: number; seen: boolean; present: boolean }
/** Provider-side fixture state, driven only by the corpus events. */
export function world(count: number, phase: Phase) {
  const messages = new Map<number, Message>(); const next = new Map(folders.map(folder => [folder, 1]));
  const events = changes(count).slice(0, phase === 0 ? count * .6 : count);
  for (const event of events) {
    const old = messages.get(event.id);
    if (event.kind === 'arrive') {
      const uid = next.get(event.folder)!; next.set(event.folder, uid + 1);
      messages.set(event.id, { id: event.id, folder: event.folder, uid, seen: false, present: true });
    } else if (!old) throw new Error('Invalid corpus');
    else if (event.kind === 'flag') old.seen = true;
    else if (event.kind === 'delete') old.present = false;
    else { old.folder = 'Archive'; old.uid = next.get('Archive')!; next.set('Archive', old.uid + 1); }
  }
  return { messages, next, epoch: (folder: string) => phase === 2 && folder === 'Archive' ? '101' : '1' };
}
export const gmailFolder = (folder: string) => ({ INBOX: 'INBOX', Sent: 'SENT', 'Projects/Deep': 'Label_project', Archive: 'Label_archive' })[folder]!;
export const gmailLabels = (message: Message) => [gmailFolder(message.folder), ...message.seen ? [] : ['UNREAD']];
export const sourceKey = (folder: string, epoch: string, remote: string) => JSON.stringify([folder, epoch, remote]);

/** Independent event-history projection; never reads collector cursors or fixture responses. */
export function oracle(provider: Provider, count: number, phase: Phase) {
  const sources = new Map<string, { id: number; hash: string; providerId: string }>();
  const memberships = new Set<string>(); const normalized = new Set<string>();
  const all = phase === 0 ? count * .6 : count * .8;
  const moved = (id: number) => phase > 0 && id >= count * .1 && id < count * .15;
  const deleted = (id: number) => phase > 0 && id >= count * .15 && id < count * .2;
  const add = (id: number, folder: string, epoch: string, uid: number) => {
    const remote = provider === 'imap' ? String(uid) : messageId(id);
    const providerId = provider === 'imap' ? 'imap:' + sha(JSON.stringify([folder, epoch, uid])) : remote;
    sources.set(sourceKey(folder, epoch, remote), { id, hash: sha(original(id)), providerId }); normalized.add(providerId);
  };
  for (let id = 0; id < all; id++) {
    const folder = folders[id % 3]!; const uid = Math.floor(id / 3) + 1;
    if (provider === 'gmail') {
      add(id, 'gmail:mailbox', '', uid);
      const label = moved(id) ? 'Label_archive' : ['INBOX', 'SENT', 'Label_project'][id % 3]!;
      if (!deleted(id)) for (const folderId of ['gmail:mailbox', label, ...(phase > 0 && id < count * .1 ? [] : ['UNREAD'])]) memberships.add(sourceKey(folderId, '', messageId(id)));
    } else {
      const epoch = provider === 'imap' ? '1' : 'immutable'; add(id, folder, epoch, uid);
      if (moved(id)) {
        const targetUid = id - count * .1 + 1; add(id, 'Archive', epoch, targetUid);
        if (provider === 'imap' && phase === 2) add(id, 'Archive', '101', targetUid);
        memberships.add(sourceKey('Archive', provider === 'imap' && phase === 2 ? '101' : epoch, provider === 'imap' ? String(targetUid) : messageId(id)));
      } else if (!deleted(id)) memberships.add(sourceKey(folder, epoch, provider === 'imap' ? String(uid) : messageId(id)));
    }
  }
  return { sources, memberships, normalized };
}
