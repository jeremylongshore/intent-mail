import { AccessDeniedError } from './access.js';
import { describe, expect, it, vi } from 'vitest';
import { PassThrough, Writable } from 'node:stream';
import { createElement } from 'react';
import { render } from 'ink';
import { InboxView } from '../cli/tui/InboxView.js';
import { EmailDetailView } from '../cli/tui/EmailDetailView.js';
import { ComposeView } from '../cli/tui/ComposeView.js';
import { SearchView } from '../cli/tui/SearchView.js';
import { MockEmailConnector, type Email } from '../agents/email-connector.js';
import { HOSTILE_TERMINAL } from '../../tests/fixtures/hostile-mail.js';

const email: Email = { id: '11', threadId: 't', from: { email: 'sender@example.invalid' }, to: [{ email: 'recipient@example.invalid' }],
  subject: 'synthetic subject', body: 'synthetic body', snippet: 'synthetic preview', date: new Date('2026-01-01'),
  isRead: false, isStarred: false, labels: ['INBOX'], attachments: [] };
function screen(element: Parameters<typeof render>[0], columns = 120) {
  const input = new PassThrough(); Object.assign(input, { isTTY: true, setRawMode: () => input, ref: () => input, unref: () => input });
  const frames: string[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) { frames.push(String(chunk)); callback(); } });
  Object.assign(output, { columns, rows: 50, isTTY: true });
  const app = render(element, { stdin: input as NodeJS.ReadStream, stdout: output as NodeJS.WriteStream,
    stderr: output as NodeJS.WriteStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  return { input, last: () => frames.at(-1) ?? '', close: () => { app.unmount(); app.cleanup(); input.destroy(); output.destroy(); } };
}
describe('actual Ink keyboard actions', () => {
  it('renders hostile message controls as visible text without passing terminal commands to Ink', async () => {
    const hostile = { ...email, subject: 'hostile subject', body: 'mail control ' + HOSTILE_TERMINAL };
    const view = screen(createElement(EmailDetailView, { email: hostile, connector: new MockEmailConnector(), onBack: vi.fn(), onReply: vi.fn() }));
    try {
      await vi.waitFor(() => expect(view.last()).toContain('\\u001b'));
      expect(view.last()).not.toContain('\u001b]52;');
      expect(view.last()).not.toContain('\u001b[2J');
      expect(view.last()).not.toContain('\u009b');
      expect(view.last()).not.toContain('\u202e');
    } finally { view.close(); }
  });
  it('keeps the inbox row visible and reports a rejected archive instead of pretending success', async () => {
    const connector = new MockEmailConnector();
    vi.spyOn(connector, 'getEmails').mockResolvedValue([structuredClone(email)]);
    const archive = vi.spyOn(connector, 'archive').mockRejectedValue(new AccessDeniedError());
    const view = screen(createElement(InboxView, { connector, onSelectEmail: vi.fn(), onCompose: vi.fn(), onSearch: vi.fn() }));
    try {
      await vi.waitFor(() => expect(view.last()).toContain('synthetic subject'));
      view.input.write('e');
      await vi.waitFor(() => expect(view.last()).toContain('Access denied'));
      expect(view.last()).toContain('synthetic subject'); expect(archive).toHaveBeenCalledWith(['11']);
    } finally { view.close(); }
  });
  it('opening a message does not mark it read and failed detail actions do not navigate away', async () => {
    const connector = new MockEmailConnector(); const read = vi.spyOn(connector, 'markAsRead');
    vi.spyOn(connector, 'archive').mockRejectedValue(new Error('PROVIDER_CREDENTIAL_CANARY'));
    const back = vi.fn(); const view = screen(createElement(EmailDetailView, { email: structuredClone(email), connector, onBack: back, onReply: vi.fn() }));
    try {
      await vi.waitFor(() => expect(view.last()).toContain('synthetic body')); expect(read).not.toHaveBeenCalled();
      view.input.write('e'); await vi.waitFor(() => expect(view.last()).toContain('Operation failed'));
      expect(back).not.toHaveBeenCalled(); expect(view.last()).toContain('synthetic body'); expect(view.last()).not.toContain('PROVIDER_CREDENTIAL_CANARY');
    } finally { view.close(); }
  });
  it('never simulates a successful send when compose lacks an authorized connector', async () => {
    const connector = new MockEmailConnector(); const send = vi.spyOn(connector, 'send');
    const view = screen(createElement(ComposeView, { useAI: false, replyTo: email, connector, onBack: vi.fn() }));
    try {
      await vi.waitFor(() => expect(view.last()).toContain('Re: synthetic subject'));
      view.input.write('\u0013'); await vi.waitFor(() => expect(view.last()).toContain('Access denied'));
      expect(send).not.toHaveBeenCalled(); expect(view.last()).not.toContain('sent successfully');
    } finally { view.close(); }
  });
  it('searches and opens results with keyboard controls at an 80-column terminal width', async () => {
    const second: Email = { ...email, id: '12', subject: 'second synthetic subject' };
    const connector = new MockEmailConnector();
    vi.spyOn(connector, 'search').mockResolvedValue([{ email, score: 1 }, { email: second, score: 0.8 }]);
    const onSelectEmail = vi.fn();
    const view = screen(createElement(SearchView, { initialQuery: 'synthetic query', connector, onSelectEmail }), 80);
    try {
      await vi.waitFor(() => expect(view.last()).toContain('Search: synthetic query'));
      view.input.write('\r');
      await vi.waitFor(() => expect(view.last()).toContain('second synthetic subject'));
      await new Promise(resolve => setTimeout(resolve, 25));
      view.input.write('j');
      await new Promise(resolve => setTimeout(resolve, 25));
      view.input.write('\r');
      await vi.waitFor(() => expect(onSelectEmail).toHaveBeenCalledWith(second));
      expect(view.last()).toContain('synthetic subject');
      expect(connector.search).toHaveBeenCalledWith({ query: 'synthetic query', limit: 20 });
    } finally { view.close(); }
  });
});
