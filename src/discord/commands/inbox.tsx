import { EmailFlag } from '../../types/email.js';
import { searchArchivePage } from '../../search/archive-search.js';
import { formatSearchResults } from '../search-results.js';
import { withDiscordInteraction } from '../access.js';
/**
 * /inbox Slash Command
 *
 * Displays the user's email inbox with pagination and actions.
 *
 * E2.S2.3: Inbox Command (/inbox)
 */

import {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { EmailConnector } from '../../agents/email-connector.js';

const EMAILS_PER_PAGE = 10;

export const inboxCommand = new SlashCommandBuilder()
  .setName('inbox')
  .setDescription('View your email inbox')
  .addStringOption(option => option.setName('cursor').setDescription('Continue the previous result page').setMaxLength(128))
  .addIntegerOption(option =>
    option
      .setName('page')
      .setDescription('Page number')
      .setMinValue(1)
      .setRequired(false)
  )
  .addStringOption(option =>
    option
      .setName('filter')
      .setDescription('Filter emails')
      .setRequired(false)
      .addChoices(
        { name: 'Unread only', value: 'unread' },
        { name: 'Starred', value: 'starred' },
        { name: 'All', value: 'all' },
      )
  );

function formatRelativeTime(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 3) + '...';
}

async function executeInboxCommandInternal(
  interaction: ChatInputCommandInteraction,
  _emailConnector: EmailConnector
): Promise<void> {
  const page = interaction.options.getInteger('page') ?? 1;
  const filter = interaction.options.getString('filter') ?? 'all';

  await interaction.deferReply();

  try {
    const cursor = interaction.options.getString('cursor');
    if (cursor && (interaction.options.getString('filter') || interaction.options.getInteger('page'))) throw new Error('A cursor pins its filters');
    const result = searchArchivePage(cursor ? { cursor } : {
      query: filter === 'unread' ? 'is:unread' : filter === 'starred' ? 'is:starred' : undefined,
      folder: 'inbox', limit: EMAILS_PER_PAGE, offset: (page - 1) * EMAILS_PER_PAGE,
    });
    const emails = result.emails;

    if (emails.length === 0) {
      const emptyEmbed = new EmbedBuilder()
        .setTitle('📥 Inbox')
        .setDescription('Your inbox is empty! 🎉')
        .setColor(0x57f287);

      await interaction.editReply({ embeds: [emptyEmbed] });
      return;
    }

    // Build email list
    const emailList = formatSearchResults(emails, (email, index) => {
      if (!email.available) return `${index + 1}. Removed from the archive — ID: ${email.id}`;
      const unreadIndicator = !email.flags?.includes(EmailFlag.SEEN) ? '**' : '';
      const starIndicator = email.flags?.includes(EmailFlag.FLAGGED) ? ' ⭐' : '';
      const sender = truncate(email.from?.name || email.from?.address || '', 20);
      const subject = truncate(email.subject || '(no subject)', 35);
      const time = formatRelativeTime(new Date(email.date!));

      return `${index + 1}. ${unreadIndicator}${sender}${unreadIndicator}${starIndicator}\n   ${subject} - ${time}\n   ID: ${email.id}`;
    });

    const embed = new EmbedBuilder()
      .setTitle('📥 Inbox')
      .setDescription(emailList)
      .setColor(0x5865f2)
      .setFooter({ text: `${result.total} matches · captured ${result.snapshotAt}` })
      .setTimestamp();

    if (result.nextCursor) embed.addFields({ name: 'Next page', value: `/inbox cursor:${result.nextCursor}` });

    // Create buttons for navigation
    const row = new ActionRowBuilder<ButtonBuilder>()
      .addComponents(
        new ButtonBuilder()
          .setCustomId('inbox_prev')
          .setLabel('◀ Prev')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page <= 1),
        new ButtonBuilder()
          .setCustomId('inbox_next')
          .setLabel('Next ▶')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(emails.length < EMAILS_PER_PAGE),
        new ButtonBuilder()
          .setCustomId('inbox_refresh')
          .setLabel('🔄 Refresh')
          .setStyle(ButtonStyle.Primary),
      );

    await interaction.editReply({ embeds: [embed], components: [row] });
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
export async function executeInboxCommand(interaction: ChatInputCommandInteraction, _legacyConnector?: EmailConnector): Promise<void> {
  await withDiscordInteraction(interaction, [], executeInboxCommandInternal);
}
