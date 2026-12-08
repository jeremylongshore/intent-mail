/**
 * Discord Notification System
 *
 * Sends email notifications via Discord DMs.
 *
 * E2.S2.7: Notification System
 */

import { Client, EmbedBuilder, type DMChannel } from 'discord.js';
import { withDiscordUser, requireDiscordAccess, requireDiscordNotifications } from './access.js';
import { getAccountById } from '../storage/services/account-storage.js';
import { withConnectorAccess } from '../security/connector-session.js';

export interface EmailNotification {
  id: string;
  from: { name?: string; email: string };
  subject: string;
  snippet: string;
  date: Date;
  accountEmail: string;
  priority?: 'high' | 'normal' | 'low';
}

export interface NotificationPreferences {
  enabled: boolean;
  quietHoursStart?: number;
  quietHoursEnd?: number;
  priorityOnly?: boolean;
  keywords?: string[];
  excludeSenders?: string[];
}

/** DMs are opt-in, account scoped, and read exclusively from the authorized archive. */
export class NotificationManager {
  private readonly userPreferences = new Map<string, NotificationPreferences>();
  private readonly userDMChannels = new Map<string, { key: string; channel: DMChannel }>();
  private client: Client;

  constructor(client: Client) {
    this.client = client;
  }

  /**
   * Register a user for notifications
   */
  async registerUser(
    discordUserId: string,
    preferences: NotificationPreferences = { enabled: true }
  ): Promise<void> {
    await withDiscordUser(discordUserId, [], async connector => {
      const key = requireDiscordNotifications(discordUserId);
      const user = await this.client.users.fetch(discordUserId);
      const dmChannel = await withConnectorAccess(connector, ['read'], () => {
        requireDiscordNotifications(discordUserId);
        return user.createDM();
      });
      requireDiscordNotifications(discordUserId);
      this.userPreferences.set(discordUserId, structuredClone(preferences));
      this.userDMChannels.set(discordUserId, { key, channel: dmChannel });
    });
  }

  /**
   * Unregister a user from notifications
   */
  unregisterUser(discordUserId: string): void {
    this.userPreferences.delete(discordUserId);
    this.userDMChannels.delete(discordUserId);
  }

  /**
   * Update user preferences
   */
  updatePreferences(discordUserId: string, preferences: Partial<NotificationPreferences>): void {
    requireDiscordAccess(discordUserId);
    const current = this.userPreferences.get(discordUserId) ?? { enabled: true };
    this.userPreferences.set(discordUserId, { ...current, ...structuredClone(preferences) });
  }

  /**
   * Get user preferences
   */
  getPreferences(discordUserId: string): NotificationPreferences | undefined {
    requireDiscordAccess(discordUserId);
    const prefs = this.userPreferences.get(discordUserId);
    return prefs ? structuredClone(prefs) : undefined;
  }

  /**
   * Check if notification should be sent based on preferences
   */
  shouldNotify(discordUserId: string, notification: EmailNotification): boolean {
    requireDiscordNotifications(discordUserId);
    const prefs = this.userPreferences.get(discordUserId);

    if (!prefs || !prefs.enabled) {
      return false;
    }

    // Check quiet hours
    if (prefs.quietHoursStart !== undefined && prefs.quietHoursEnd !== undefined) {
      const currentHour = new Date().getHours();
      if (prefs.quietHoursStart <= prefs.quietHoursEnd) {
        if (currentHour >= prefs.quietHoursStart && currentHour < prefs.quietHoursEnd) {
          return false;
        }
      } else {
        if (currentHour >= prefs.quietHoursStart || currentHour < prefs.quietHoursEnd) {
          return false;
        }
      }
    }

    // Check priority filter
    if (prefs.priorityOnly && notification.priority !== 'high') {
      return false;
    }

    // Check excluded senders
    if (prefs.excludeSenders?.some(sender =>
      notification.from.email.toLowerCase().includes(sender.toLowerCase())
    )) {
      return false;
    }

    // Check keyword filter
    if (prefs.keywords && prefs.keywords.length > 0) {
      const content = `${notification.subject} ${notification.snippet}`.toLowerCase();
      if (!prefs.keywords.some(keyword => content.includes(keyword.toLowerCase()))) {
        return false;
      }
    }

    return true;
  }

  /**
   * Send a notification to a user
   */
  async notify(discordUserId: string, notification: EmailNotification): Promise<boolean> {
    try {
      return await withDiscordUser(discordUserId, [], async (connector, binding) => {
        const key = requireDiscordNotifications(discordUserId);
        const registered = this.userDMChannels.get(discordUserId);
        if (!registered || registered.key !== key) return false;
        // The event supplies only an ID. Caller-provided content and account identity are untrusted.
        const email = await connector.getEmail(notification.id);
        if (!email) return false;
        const authoritative: EmailNotification = {
          id: email.id, from: email.from, subject: email.subject, snippet: email.snippet,
          date: email.date, accountEmail: getAccountById(binding.accountId)!.email,
          priority: email.isStarred ? 'high' : 'normal',
        };
        if (!this.shouldNotify(discordUserId, authoritative)) return false;
        await withConnectorAccess(connector, ['read'], () => {
          requireDiscordNotifications(discordUserId);
          return registered.channel.send({ embeds: [this.createNotificationEmbed(authoritative)], allowedMentions: { parse: [] } });
        });
        return true;
      });
    } catch {
      // No mail content, user identities, tokens or provider diagnostics in logs.
      return false;
    }
  }

  /**
   * Create notification embed
   */
  private createNotificationEmbed(notification: EmailNotification): EmbedBuilder {
    const priorityColor = notification.priority === 'high' ? 0xed4245 : 0x5865f2;

    return new EmbedBuilder()
      .setTitle('📧 New Email')
      .setColor(priorityColor)
      .addFields(
        {
          name: 'From',
          value: (notification.from.name || notification.from.email).slice(0, 1024),
          inline: true,
        },
        {
          name: 'Subject',
          value: notification.subject.slice(0, 1024) || '(no subject)',
          inline: false,
        },
        {
          name: 'Preview',
          value: notification.snippet.slice(0, 200) || '...',
          inline: false,
        }
      )
      .setFooter({ text: notification.accountEmail })
      .setTimestamp(notification.date);
  }

  /**
   * Broadcast notification to multiple users
   */
  async broadcast(
    notification: EmailNotification,
    userIds: string[]
  ): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;

    for (const userId of userIds) {
      const success = await this.notify(userId, notification);
      if (success) {
        sent++;
      } else {
        failed++;
      }
    }

    return { sent, failed };
  }
}

/**
 * Create a notification manager instance
 */
export function createNotificationManager(client: Client): NotificationManager {
  return new NotificationManager(client);
}
