import { describe, expect, it, vi } from 'vitest';
import { GmailClient } from './client.js';
import { GmailOAuth } from './oauth.js';

function client() {
  const oauth = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://localhost/cb' });
  oauth.setCredentials({ accessToken: 'synthetic', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' });
  return new GmailClient(oauth);
}

describe('Gmail provider draft operations', () => {
  it('uses drafts create, update and delete endpoints and never submits mail', async () => {
    const gmail = client();
    const api = (gmail as unknown as { gmail: { users: { drafts: { create: (...args: unknown[]) => unknown; update: (...args: unknown[]) => unknown; delete: (...args: unknown[]) => unknown }; messages: { send: (...args: unknown[]) => unknown } } } }).gmail;
    const create = vi.spyOn(api.users.drafts, 'create').mockResolvedValue({ data: { id: 'draft-1' } } as never);
    const update = vi.spyOn(api.users.drafts, 'update').mockResolvedValue({ data: { id: 'draft-1' } } as never);
    const remove = vi.spyOn(api.users.drafts, 'delete').mockResolvedValue({ data: {} } as never);
    const send = vi.spyOn(api.users.messages, 'send');
    expect(await gmail.createDraftMessage('c3ludGhldGlj')).toBe('draft-1');
    await gmail.updateDraftMessage('draft-1', 'dXBkYXRlZA');
    await gmail.deleteDraftMessage('draft-1');
    expect(create).toHaveBeenCalledWith({ userId: 'me', requestBody: { message: { raw: 'c3ludGhldGlj' } } });
    expect(update).toHaveBeenCalledWith({ userId: 'me', id: 'draft-1', requestBody: { message: { raw: 'dXBkYXRlZA' } } });
    expect(remove).toHaveBeenCalledWith({ userId: 'me', id: 'draft-1' });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a replaced draft message before update or deletion', async () => {
    const gmail = client();
    const api = (gmail as unknown as { gmail: { users: { drafts: {
      get: (...args: unknown[]) => unknown; update: (...args: unknown[]) => unknown; delete: (...args: unknown[]) => unknown;
    } } } }).gmail.users.drafts;
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce({ data: { id: 'd', message: { id: 'original' } } })
      .mockResolvedValue({ data: { id: 'd', message: { id: 'replacement' } } });
    const update = vi.spyOn(api, 'update');
    const remove = vi.spyOn(api, 'delete');
    const reviewed = await gmail.getDraftRevision('d');
    await expect(gmail.updateDraftMessage('d', 'synthetic', reviewed)).rejects.toThrow('revision changed');
    await expect(gmail.deleteDraftMessage('d', reviewed)).rejects.toThrow('revision changed');
    expect(get).toHaveBeenCalledWith({ userId: 'me', id: 'd', format: 'minimal', fields: 'id,message/id' });
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('rejects malformed draft IDs without issuing update or delete calls', async () => {
    const gmail = client();
    const api = (gmail as unknown as { gmail: { users: { drafts: { update: (...args: unknown[]) => unknown; delete: (...args: unknown[]) => unknown } } } }).gmail;
    const update = vi.spyOn(api.users.drafts, 'update');
    const remove = vi.spyOn(api.users.drafts, 'delete');
    await expect(gmail.updateDraftMessage('', 'synthetic')).rejects.toThrow('Invalid draft ID');
    await expect(gmail.deleteDraftMessage('x'.repeat(2049))).rejects.toThrow('Invalid draft ID');
    expect(update).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  });
});
