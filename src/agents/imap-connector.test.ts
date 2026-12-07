import { describe, expect, it, vi } from 'vitest';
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
});
