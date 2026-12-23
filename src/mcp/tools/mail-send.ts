import { createTransport } from 'nodemailer';
import { getImapProfile } from '../../storage/services/imap-profile.js';
import { resolveImapSecret } from '../../connectors/imap-config.js';
import { isAccountDisconnected } from '../../storage/retention-state.js';
import { currentSubmissionReview, prepareSubmission, sendDigest, beginSubmission, acceptSubmission, submissionReceipt, recordSentCopy, findArchivedSentCopy } from '../../storage/services/send-outbox.js';
import { getProviderClientForAccount } from '../../connectors/provider-client.js';
import { diagnosticError, safeDiagnostic } from '../../security/diagnostics.js';
import { secureTool } from '../../security/tool-policy.js';
/**
 * Mail Send Tool
 *
 * Send emails via Gmail with threading and HTML/text support.
 */

import { z } from 'zod';
import { EmailProvider } from '../../types/account.js';
import { getAccountById } from '../../storage/services/account-storage.js';
import { AttachmentInputSchema } from '../../types/email.js';

/**
 * Email address schema for recipients
 */
const EmailAddressInputSchema = z.object({
  address: z.string().email().describe('Email address'),
  name: z.string().regex(/^[^\r\n\0]*$/).optional().describe('Display name'),
});

/**
 * Input schema for mail_send
 */
export const MailSendInputSchema = z.object({
  providerReviewId: z.string().uuid().optional(),
  from: z.string().email().optional(),
  draftId: z.string().uuid().optional(),
  approvalId: z.string().uuid().optional(),
  accountId: z.number().int().positive().describe('Account ID to send from'),
  to: z
    .array(EmailAddressInputSchema)
    .min(1)
    .describe('Recipient email addresses (at least one required)'),
  cc: z.array(EmailAddressInputSchema).optional().describe('CC recipients'),
  bcc: z.array(EmailAddressInputSchema).optional().describe('BCC recipients'),
  subject: z.string().min(1).regex(/^[^\r\n\0]+$/).describe('Email subject'),
  bodyText: z.string().optional().describe('Plain text body'),
  bodyHtml: z.string().optional().describe('HTML body'),
  inReplyTo: z.string().regex(/^[^\r\n\0]+$/).optional().describe('Message ID this is replying to'),
  references: z.string().regex(/^[^\r\n\0]+$/).optional().describe('References header for threading'),
  threadId: z.string().optional().describe('Gmail thread ID to add message to'),
  attachments: z.array(AttachmentInputSchema.extend({
    filename:z.string().min(1).regex(/^[^\r\n\0]+$/),
    mimeType:z.string().regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/),
    content:z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
    contentId:z.string().regex(/^[^<>\r\n\0]+$/).optional(),
  })).optional().describe('File attachments'),
}).refine(
  (data) => data.bodyText || data.bodyHtml,
  {
    message: 'Either bodyText or bodyHtml must be provided',
  }
);

/**
 * Output schema for mail_send
 */
const MailSendOutputSchema = z.object({
  success: z.boolean(),
  accountId: z.number().int().positive(),
  email: z.string(),
  provider: z.nativeEnum(EmailProvider),
  messageId: z.string().optional(),
  threadId: z.string().optional(),
  sentAt: z.string().optional(),
  approvalId: z.string().optional(),
  expiresAt: z.number().optional(),
  state: z.enum(['review','unknown','accepted','sent_copy']).optional(),
  message: z.string(),
});

/**
 * Format email address for headers
 */
function formatEmailAddress(addr: { address: string; name?: string }): string {
  if (addr.name) {
    return '"' + addr.name.replaceAll('\\','\\\\').replaceAll('"','\\"') + '" <' + addr.address + '>';
  }
  return addr.address;
}

/**
 * Compose RFC 2822 email message with optional attachments
 */
export function composeMessage(
  from: string,
  input: z.infer<typeof MailSendInputSchema>,
  submissionId?: string
): string {
  const lines: string[] = [];
  const hasAttachments = input.attachments && input.attachments.length > 0;

  // From header
  lines.push(`From: ${from}`);
  if (submissionId) lines.push(`Message-ID: <${submissionId}@intentmail.invalid>`);

  // To header
  lines.push(`To: ${input.to.map(formatEmailAddress).join(', ')}`);

  // CC header
  if (input.cc && input.cc.length > 0) {
    lines.push(`Cc: ${input.cc.map(formatEmailAddress).join(', ')}`);
  }

  // BCC header
  if (input.bcc && input.bcc.length > 0) {
    lines.push(`Bcc: ${input.bcc.map(formatEmailAddress).join(', ')}`);
  }

  // Subject header
  lines.push(`Subject: ${input.subject}`);

  // Threading headers
  if (input.inReplyTo) {
    lines.push(`In-Reply-To: ${input.inReplyTo}`);
  }

  if (input.references) {
    lines.push(`References: ${input.references}`);
  }

  // Date header
  lines.push(`Date: ${new Date().toUTCString()}`);

  lines.push(`MIME-Version: 1.0`);

  function appendTextPart(type: 'plain' | 'html', text: string): void {
    lines.push(`Content-Type: text/${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '');
    const encoded = Buffer.from(text, 'utf8').toString('base64');
    lines.push(encoded.match(/.{1,76}/g)?.join('\r\n') ?? '');
  }

  function appendBody(): void {
    if (input.bodyHtml && input.bodyText) {
      const boundary = `----=_Alt_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, '', `--${boundary}`);
      appendTextPart('plain', input.bodyText);
      lines.push('', `--${boundary}`);
      appendTextPart('html', input.bodyHtml);
      lines.push('', `--${boundary}--`);
    } else if (input.bodyHtml) {
      appendTextPart('html', input.bodyHtml);
    } else {
      appendTextPart('plain', input.bodyText ?? '');
    }
  }

  if (hasAttachments) {
    const mixedBoundary = `----=_Mixed_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`, '', `--${mixedBoundary}`);
    appendBody();
    lines.push('');

    // Attachment parts
    for (const attachment of input.attachments!) {
      const filename = attachment.filename.replaceAll('\\','\\\\').replaceAll('"','\\"');
      lines.push(`--${mixedBoundary}`);
      lines.push(`Content-Type: ${attachment.mimeType}; name="${filename}"`);
      lines.push('Content-Transfer-Encoding: base64');
      lines.push(`Content-Disposition: attachment; filename="${filename}"`);
      if (attachment.contentId) {
        lines.push(`Content-ID: <${attachment.contentId}>`);
      }
      lines.push('');
      // Split base64 into 76-character lines (RFC 2045)
      const base64Lines = attachment.content.match(/.{1,76}/g) || [];
      lines.push(...base64Lines);
      lines.push('');
    }

    lines.push(`--${mixedBoundary}--`);
  } else {
    appendBody();
  }

  return lines.join('\r\n');
}

/**
 * Mail send tool definition and handler
 */
export const mailSendTool = secureTool({
  definition: {
    name: 'mail_send',
    description:
      'Review a Gmail or Outlook submission. Call again with the exact same fields and approvalId to submit once.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        providerReviewId: {type:'string',description:'Immutable review ID of the saved provider draft'},
        from: {type:'string',description:'Reviewed sender identity'},
        receiptId: {type:'string',description:'Read or reconcile this outbox receipt without submitting'},
        draftId: {type:'string',description:'Optional UUID identifying a separate composition with identical contents'},
        approvalId: {type: 'string', description: 'ID from a prior review of the exact fields; omit to review without sending'},
        accountId: {
          type: 'number',
          description: 'Account ID to send from',
        },
        to: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              address: { type: 'string', description: 'Email address' },
              name: { type: 'string', description: 'Display name (optional)' },
            },
            required: ['address'],
          },
          description: 'Recipient email addresses (at least one required)',
        },
        cc: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              address: { type: 'string' },
              name: { type: 'string' },
            },
            required: ['address'],
          },
          description: 'CC recipients',
        },
        bcc: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              address: { type: 'string' },
              name: { type: 'string' },
            },
            required: ['address'],
          },
          description: 'BCC recipients',
        },
        subject: {
          type: 'string',
          description: 'Email subject',
        },
        bodyText: {
          type: 'string',
          description: 'Plain text body',
        },
        bodyHtml: {
          type: 'string',
          description: 'HTML body',
        },
        inReplyTo: {
          type: 'string',
          description: 'Message ID this is replying to (for threading)',
        },
        references: {
          type: 'string',
          description: 'References header for threading',
        },
        threadId: {
          type: 'string',
          description: 'Gmail thread ID to add message to',
        },
        attachments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string', description: 'File name with extension' },
              mimeType: { type: 'string', description: 'MIME type (e.g., application/pdf)' },
              content: { type: 'string', description: 'Base64-encoded file content' },
              contentId: { type: 'string', description: 'Content ID for inline images' },
            },
            required: ['filename', 'mimeType', 'content'],
          },
          description: 'File attachments (base64-encoded)',
        },
      },
      required: ['accountId'],
    },
  },

  handler: async (args: unknown) => {
    if (args && typeof args === 'object' && 'receiptId' in args) {
      const request = z.object({accountId:z.number().int().positive(),receiptId:z.string().uuid()}).strict().parse(args);
      const {accountId,receiptId} = request;
      const prior = submissionReceipt(accountId,receiptId);
      const provider = (await getAccountById(accountId))?.provider;
      const unresolved = prior.state === 'unknown' || prior.state === 'accepted';
      if (unresolved && provider === EmailProvider.IMAP) {
        const copy = findArchivedSentCopy(accountId,receiptId);
        if (copy) recordSentCopy(accountId,receiptId,copy);
      }
      if (unresolved && provider === EmailProvider.OUTLOOK) {
        const client = (await getProviderClientForAccount(accountId,'oauth-api')).outlook!;
        const copy = await client.findSentSubmission(receiptId);
        if (copy) recordSentCopy(accountId,receiptId,copy);
      }
      if (unresolved && provider === EmailProvider.GMAIL) {
        const client = (await getProviderClientForAccount(accountId,'oauth-api')).gmail!;
        const sent = await client.listMessages({query:'rfc822msgid:' + receiptId + '@intentmail.invalid',labelIds:['SENT'],maxResults:2});
        if (sent.messages.length === 1 && !sent.nextPageToken && sent.messages[0].id) recordSentCopy(accountId,receiptId,sent.messages[0].id);
      }
      return {content:[{type:'text' as const,text:JSON.stringify({accountId,receiptId,...submissionReceipt(accountId,receiptId)})}]};
    }
    const input = MailSendInputSchema.parse(args);

    let attempted = false;
    try {
      // Read metadata; provider credentials are loaded by the shared factory.
      console.error(`Fetching account ${input.accountId}...`);
      const account = await getAccountById(input.accountId);

      if (!account) {
        throw new Error(`Account with ID ${input.accountId} not found`);
      }

      if (!account.isActive) {
        throw new Error(`Account ${account.email} is inactive`);
      }

      const smtpProfile = account.provider === EmailProvider.IMAP ? getImapProfile(account.id)?.connection : undefined;
      if (account.provider === EmailProvider.IMAP && (!smtpProfile || smtpProfile.preset !== 'gmail' || smtpProfile.readOnly ||
          smtpProfile.user.toLowerCase() !== account.email.toLowerCase() || isAccountDisconnected(account.id))) {
        throw new Error('SMTP submission unavailable for this archive profile');
      }
      const {approvalId,providerReviewId,from:explicitFrom,draftId,...fields} = input;
      const from = explicitFrom ?? account.email;
      if (from !== account.email) {
        if (!providerReviewId || account.provider !== EmailProvider.GMAIL) throw new Error('Unreviewed sender');
        const identity = (await getProviderClientForAccount(account.id,'draft')).gmail!;
        if (await identity.verifiedDraftAlias(from) !== from) throw new Error('Unverified sender');
      }
      const binding = providerReviewId ? {provider:account.provider,reviewId:providerReviewId,
        digest:sendDigest(account.id,account.provider,from,MailSendInputSchema.parse({...fields,from}))} : undefined;
      let draftKey = draftId;
      if (binding) {
        if (draftId) throw new Error('Ambiguous draft identity');
        const stored = currentSubmissionReview(account.id,account.provider,binding.reviewId,binding.digest);
        const clients = await getProviderClientForAccount(account.id,'draft');
        const revision = await (clients.gmail ?? clients.outlook!).getDraftRevision(stored.provider_draft_id);
        if (revision !== stored.provider_revision) throw diagnosticError('SEND_REVIEW_CONFLICT');
        draftKey = JSON.stringify([account.provider,stored.provider_draft_id]);
      }
      const content = {...fields,from,providerReviewId,draftId};
      const digest = sendDigest(account.id, account.provider, account.email, content);
      if (!approvalId) {
        const receipt = prepareSubmission(account.id,digest,draftKey);
        const review = MailSendOutputSchema.parse({success:true,state:'review',approvalId:receipt.id,
          expiresAt:receipt.expires_at,accountId:account.id,email:account.email,provider:account.provider,
          message:'Review the supplied recipients and content. Confirm this exact version with the returned approvalId.'});
        return {content:[{type:'text' as const,text:JSON.stringify(review)}]};
      }
      let sentCopyId: string | undefined;

      let messageId: string | undefined;
      let threadId: string | undefined;

      if (account.provider === EmailProvider.GMAIL) {
        // Gmail sending flow

        // Compose RFC 2822 message
        const rawMessage = composeMessage(from, input, approvalId);

        // Encode as base64url (required by Gmail API)
        const encodedMessage = Buffer.from(rawMessage)
          .toString('base64')
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');

        // Create Gmail client and send
        const client = (await getProviderClientForAccount(account.id, 'send')).gmail!;
        console.error('Sending email via Gmail...');
        beginSubmission(account.id,digest,approvalId,binding);
        attempted = true;
        const sentMessage = await client.sendMessage(encodedMessage,input.threadId);
        if (sentMessage.labelIds?.includes('SENT')) sentCopyId = sentMessage.id;

        messageId = sentMessage.id!;
        threadId = sentMessage.threadId;
        console.error(`Email sent successfully. Message ID: ${messageId}`);
      } else if (account.provider === EmailProvider.OUTLOOK) {
        // Outlook sending flow

        // Build Graph API message
        const message: any = {
          subject: input.subject,
          body: {
            contentType: input.bodyHtml ? 'HTML' : 'Text',
            content: input.bodyHtml || input.bodyText!,
          },
          toRecipients: input.to.map((addr) => ({
            emailAddress: { address: addr.address, name: addr.name },
          })),
        };

        if (input.cc && input.cc.length > 0) {
          message.ccRecipients = input.cc.map((addr) => ({
            emailAddress: { address: addr.address, name: addr.name },
          }));
        }

        if (input.bcc && input.bcc.length > 0) {
          message.bccRecipients = input.bcc.map((addr) => ({
            emailAddress: { address: addr.address, name: addr.name },
          }));
        }

        // Add attachments if present
        if (input.attachments && input.attachments.length > 0) {
          message.attachments = input.attachments.map((att) => ({
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: att.filename,
            contentType: att.mimeType,
            contentBytes: att.content,
            contentId: att.contentId,
          }));
        }

        // Create Outlook client and send
        const client = (await getProviderClientForAccount(account.id, 'send')).outlook!;
        console.error('Sending email via Outlook...');
        beginSubmission(account.id,digest,approvalId,binding);
        attempted = true;
        if (input.inReplyTo || input.references || (input.bodyText && input.bodyHtml)) {
          await client.sendMime(composeMessage(from,input,approvalId));
        } else {
          await client.sendMessage(message,approvalId);
        }

        // Graph accepts the request without returning a message identifier.
        console.error('Email sent successfully via Outlook');
      } else if (smtpProfile) {
        const password = await resolveImapSecret(smtpProfile.password);
        const transport = createTransport({host:'smtp.gmail.com',port:587,secure:false,requireTLS:true,
          auth:{user:smtpProfile.user,pass:password}});
        try {
          if (isAccountDisconnected(account.id) || getImapProfile(account.id)?.connection.readOnly !== false) throw new Error('SMTP profile changed');
          beginSubmission(account.id,digest,approvalId,binding);
          attempted = true;
          const submitted = await transport.sendMail({from:account.email,to:input.to.map(a=>({name:a.name ?? '',address:a.address})),
            cc:input.cc?.map(a=>({name:a.name ?? '',address:a.address})),bcc:input.bcc?.map(a=>({name:a.name ?? '',address:a.address})),
            subject:input.subject,text:input.bodyText,html:input.bodyHtml,inReplyTo:input.inReplyTo,references:input.references,
            messageId:'<' + approvalId + '@intentmail.invalid>',
            attachments:input.attachments?.map(file=>({filename:file.filename,contentType:file.mimeType,
              content:Buffer.from(file.content,'base64'),cid:file.contentId}))});
          if (submitted.rejected?.length) throw new Error('SMTP recipients partially rejected');
          messageId = submitted.messageId;
        } finally { transport.close(); }
      } else {
        throw new Error(`Unsupported provider: ${account.provider}`);
      }

      acceptSubmission(account.id,approvalId,sentCopyId);
      const output = {
        state:sentCopyId ? 'sent_copy' : 'accepted', approvalId,
        success: true,
        accountId: account.id,
        email: account.email,
        provider: account.provider,
        messageId,
        threadId,
        sentAt: new Date().toISOString(),
        message: sentCopyId ? 'Provider confirmed the Sent copy.' : 'Provider accepted the submission.',
      };

      // Validate output
      const validated = MailSendOutputSchema.parse(output);

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(validated, null, 2),
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        safeDiagnostic(error);

      console.error(`Send failed: ${errorMessage}`);

      // Return error response
      const output = {
        success: false,
        accountId: input.accountId,
        email: 'unknown',
        provider: EmailProvider.GMAIL,
        approvalId: input.approvalId, state: attempted ? 'unknown' : undefined,
        message: `Send failed: ${errorMessage}`,
      };

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(MailSendOutputSchema.parse(output), null, 2),
          },
        ],
      };
    }
  },
});

export type MailSendInput = z.infer<typeof MailSendInputSchema>;
export type MailSendOutput = z.infer<typeof MailSendOutputSchema>;
