import { withDiscordInteraction } from '../access.js';
/**
 * /read Slash Command
 *
 * Displays a specific email or thread with actions.
 *
 * E2.S2.4: Read Command (/read)
 */

import {
  SlashCommandBuilder,
  EmbedBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { EmailConnector } from '../../agents/email-connector.js';

export const readCommand = new SlashCommandBuilder()
  .setName('read')
  .setDescription('Read an email or thread')
  .addStringOption(option =>
    option
      .setName('id')
      .setDescription('Email or thread ID')
      .setRequired(true)
  )
  .addBooleanOption(option =>
    option
      .setName('thread')
      .setDescription('View as thread (show all emails in conversation)')
      .setRequired(false)
  );

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function truncateBody(body: string, maxLength: number = 1800): string {
  if (body.length <= maxLength) return body;
  return body.slice(0, maxLength - 50) + '\n\n*... (message truncated)*';
}

async function executeReadCommandInternal(
  interaction: ChatInputCommandInteraction,
  emailConnector: EmailConnector
): Promise<void> {
  const emailId = interaction.options.getString('id', true);
  const viewAsThread = interaction.options.getBoolean('thread') ?? false;

  await interaction.deferReply();

  try {
    if (viewAsThread) {
      const thread = await emailConnector.getThread(emailId);

      if (!thread) {
        const notFoundEmbed = new EmbedBuilder()
          .setTitle('❌ Thread Not Found')
          .setDescription(`Could not find thread with ID: ${emailId}`)
          .setColor(0xed4245);

        await interaction.editReply({ embeds: [notFoundEmbed] });
        return;
      }

      const threadList = thread.messages.map((email, index) => {
        const sender = email.from.name || email.from.email;
        const time = email.date.toLocaleDateString();
        return `**${index + 1}.** ${sender} - ${time}\n${email.snippet}`;
      }).join('\n\n');

      const embed = new EmbedBuilder()
        .setTitle(`🧵 ${thread.subject}`)
        .setDescription(threadList)
        .setColor(0x5865f2)
        .setFooter({ text: `Thread ID: ${thread.id} | ${thread.messages.length} messages` });

      await interaction.editReply({ embeds: [embed] });
    } else {
      const email = await emailConnector.getEmail(emailId);

      if (!email) {
        const notFoundEmbed = new EmbedBuilder()
          .setTitle('❌ Email Not Found')
          .setDescription(`Could not find email with ID: ${emailId}`)
          .setColor(0xed4245);

        await interaction.editReply({ embeds: [notFoundEmbed] });
        return;
      }

      // Reading archived mail never implicitly changes provider read state.

      const body = truncateBody(email.body || '(no content)');
      const fromField = email.from.name ? `${email.from.name} <${email.from.email}>` : email.from.email;
      const toField = email.to.map(addr => addr.name ? `${addr.name} <${addr.email}>` : addr.email).join(', ');

      const embed = new EmbedBuilder()
        .setTitle(email.subject || '(no subject)')
        .setDescription(body)
        .setColor(email.isRead ? 0x99aab5 : 0x5865f2)
        .addFields(
          { name: 'From', value: fromField, inline: true },
          { name: 'To', value: toField, inline: true },
          { name: 'Date', value: email.date.toLocaleString(), inline: true },
        )
        .setTimestamp(email.date)
        .setFooter({ text: `ID: ${email.id} · Reply draft: /compose reply email_id:${email.id}` });

      if (email.cc && email.cc.length > 0) {
        const ccField = email.cc.map(addr => addr.email).join(', ');
        embed.addFields({ name: 'Cc', value: ccField, inline: true });
      }

      if (email.attachments.length > 0) {
        const attachmentList = email.attachments.map(a => `${a.filename} (${formatSize(a.size)})`).join('\n');
        embed.addFields({ name: `📎 Attachments (${email.attachments.length})`, value: attachmentList, inline: false });
      }

      embed.addFields({ name: 'Actions', value: 'Use `/compose reply` to prepare a local reply draft. Discord send, archive, star, and delete controls are unavailable.' });
      await interaction.editReply({ embeds: [embed] });
    }
  } catch {
    const errorMessage = 'Request failed. Check account access and required permissions.';
    const errorEmbed = new EmbedBuilder()
      .setTitle('❌ Error')
      .setDescription(errorMessage)
      .setColor(0xed4245);

    await interaction.editReply({ embeds: [errorEmbed] });
  }
}

/** Account identity comes from the authenticated Discord user, never an injected connector. */
export async function executeReadCommand(interaction: ChatInputCommandInteraction, _legacyConnector?: EmailConnector): Promise<void> {
  await withDiscordInteraction(interaction, [], executeReadCommandInternal);
}
