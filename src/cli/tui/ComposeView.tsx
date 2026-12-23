import { safeDiagnostic } from '../../security/diagnostics.js';
import { Box, useApp, useInput } from 'ink';
import { SafeText as Text } from './SafeText.js';
import { terminalText } from '../../security/untrusted-content.js';
import TextInput from 'ink-text-input';
import Spinner from 'ink-spinner';
import { randomUUID } from 'node:crypto';
import { useState, type ReactElement } from 'react';
import type { Email, EmailConnector, EmailDraft } from '../../agents/email-connector.js';
import { withConnectorAccess } from '../../security/connector-session.js';
import { mailDraftTool } from '../../mcp/tools/mail-draft.js';

interface ComposeViewProps {
  useAI: boolean;
  replyTo?: Email;
  connector?: EmailConnector;
  onBack?: () => void;
}

type ComposeField = 'to' | 'subject' | 'body';

export function ComposeView({ useAI, replyTo, connector, onBack }: ComposeViewProps): ReactElement {
  const { exit } = useApp();

  // Pre-fill for replies
  const replyToAddress = replyTo?.from.email || '';
  const replySubject = replyTo?.subject?.startsWith('Re: ')
    ? replyTo.subject
    : replyTo?.subject
    ? `Re: ${replyTo.subject}`
    : '';

  const [to, setTo] = useState(terminalText(replyToAddress));
  const [subject, setSubject] = useState(terminalText(replySubject));
  const [body, setBody] = useState('');
  const [activeField, setActiveField] = useState<ComposeField>('to');
  const [draftId] = useState(() => randomUUID());
  const [approvalId,setApprovalId] = useState<string>();
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [aiGenerating, setAiGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleBack = () => {
    if (onBack) {
      onBack();
    } else {
      exit();
    }
  };

  useInput((input: string, key: { escape?: boolean; tab?: boolean; ctrl?: boolean; return?: boolean; shift?: boolean }) => {
    if (key.escape) {
      handleBack();
    }
    if (key.tab) {
      const fields: ComposeField[] = ['to', 'subject', 'body'];
      const currentIndex = fields.indexOf(activeField);
      const nextIndex = key.shift
        ? (currentIndex - 1 + fields.length) % fields.length
        : (currentIndex + 1) % fields.length;
      setActiveField(fields[nextIndex]);
    }
    if (key.ctrl && input === 's') {
      void handleSend();
    }
    if (key.ctrl && input === 'g' && useAI) {
      void handleAIGenerate();
    }
  });

  const handleSend = async (): Promise<void> => {
    if (sending || aiGenerating) return;
    if (!to || !subject) {
      setError('To and Subject are required');
      return;
    }

    setSending(true);
    setError(null);

    try {
      if (connector) {
        const draft: EmailDraft = {
          to: [{ email: to }],
          subject,
          body,
          replyToMessageId: replyTo?.id,
          threadId: replyTo?.threadId,
        };
        if (!approvalId) {
          const id = await withConnectorAccess(connector, ['read','send'], () => {
            if (!connector.reviewSend) throw new Error('Reviewed submission unavailable for this connector');
            return connector.reviewSend(draft,draftId);
          });
          setApprovalId(id);
          setSending(false);
          return;
        }
        await withConnectorAccess(connector, ['read','send'], () => connector.send(draft,approvalId,draftId));
      } else {
        throw new Error('No authorized email connector configured');
      }
      setSent(true);
      setTimeout(() => {
        handleBack();
      }, 1500);
    } catch (err) {
      setError(safeDiagnostic(err));
      setApprovalId(undefined);
      setSending(false);
    }
  };

  const handleAIGenerate = async (): Promise<void> => {
    if (sending || aiGenerating) return;
    setAiGenerating(true);
    setError(null);
    try {
      const draft = await withConnectorAccess(connector, ['read', 'draft', 'ai'], async () => {
        const args = replyTo ? { mode: 'generate', intent: 'reply', replyToEmailId: Number(replyTo.id), tone: 'professional' }
          : { mode: 'generate', intent: 'inform', to, subject: subject || undefined, tone: 'professional', context: subject ? `Write an email about: ${subject}` : undefined };
        const result = JSON.parse((await mailDraftTool.handler(args)).content[0].text);
        if (!result.success) throw new Error('Unable to generate a draft');
        return result.draft as { body: string; suggestedSubject?: string };
      });
      setApprovalId(undefined);
      setBody(terminalText(draft.body));
      if (!subject && draft.suggestedSubject) setSubject(terminalText(draft.suggestedSubject));
    } catch (err) {
      setError(safeDiagnostic(err));
    } finally {
      setAiGenerating(false);
    }
  };

  if (sent) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text bold color="green">Email sent successfully!</Text>
        <Text dimColor>Returning to inbox...</Text>
      </Box>
    );
  }

  if (sending) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text>
          <Spinner type="dots" /> Sending email...
        </Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" padding={1}>
      {/* Header */}
      <Box marginBottom={1}>
        <Text bold color="cyan">IntentMail</Text>
        <Text> - Compose</Text>
        {replyTo && <Text dimColor> (Reply)</Text>}
        {useAI && <Text color="yellow"> [AI Assist]</Text>}
      </Box>
      <Box marginBottom={1}>
        <Text dimColor>{'─'.repeat(80)}</Text>
      </Box>

      {error && (
        <Box marginBottom={1}>
          <Text color="red">Error: {error}</Text>
        </Box>
      )}

      {/* Form fields */}
      <Box marginBottom={1}>
        <Box width={10}>
          <Text color={activeField === 'to' ? 'cyan' : undefined}>To:</Text>
        </Box>
        <Box flexGrow={1}>
          <TextInput
            value={to}
            onChange={value => {setApprovalId(undefined); setTo(terminalText(value));}}
            focus={activeField === 'to'}
            placeholder="recipient@example.com"
          />
        </Box>
      </Box>

      <Box marginBottom={1}>
        <Box width={10}>
          <Text color={activeField === 'subject' ? 'cyan' : undefined}>Subject:</Text>
        </Box>
        <Box flexGrow={1}>
          <TextInput
            value={subject}
            onChange={value => {setApprovalId(undefined); setSubject(terminalText(value));}}
            focus={activeField === 'subject'}
            placeholder="Email subject"
          />
        </Box>
      </Box>

      <Box marginBottom={1} flexDirection="column">
        <Box marginBottom={1}>
          <Text dimColor>{'─'.repeat(80)}</Text>
        </Box>
        <Box>
          <Text color={activeField === 'body' ? 'cyan' : undefined}>Body:</Text>
        </Box>
        <Box marginTop={1}>
          {aiGenerating ? (
            <Text>
              <Spinner type="dots" /> AI generating draft...
            </Text>
          ) : (
            <Box flexDirection="column">
              <TextInput
                value={body}
                onChange={value => {setApprovalId(undefined); setBody(terminalText(value));}}
                focus={activeField === 'body'}
                placeholder="Write your message... (multi-line support coming soon)"
              />
              {replyTo && body.length === 0 && (
                <Box marginTop={1} flexDirection="column">
                  <Text dimColor>--- Original Message ---</Text>
                  <Text dimColor>From: {replyTo.from.name || replyTo.from.email}</Text>
                  <Text dimColor>Date: {new Date(replyTo.date).toLocaleString()}</Text>
                  <Text dimColor>{replyTo.snippet}</Text>
                </Box>
              )}
            </Box>
          )}
        </Box>
      </Box>

      {/* Footer */}
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>{'─'.repeat(80)}</Text>
        <Box marginTop={1}>
          <Text dimColor>
            [Tab] next field | [Shift+Tab] prev | [Ctrl+S] {approvalId ? 'confirm send' : 'review send'} | [Esc] cancel
            {useAI && ' | [Ctrl+G] AI generate'}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
