/**
 * Discord Integration Module
 *
 * Main entry point for Discord bot functionality.
 * Enables IntentMail to work as a Discord bot with slash commands.
 *
 * E2: Discord Integration (DUI)
 */

import { readDiscordBindings, withDiscordUser } from './access.js';
import { Events, MessageFlags, type ButtonInteraction, type ModalSubmitInteraction, type ChatInputCommandInteraction } from 'discord.js';
import {
  initializeBot,
  registerCommands,
  shutdownBot,
  getBotConfigFromEnv,
  type DiscordBot,
  type BotConfig,
} from './bot.js';
import { commandDefinitions, commandHandlers, isValidCommand } from './commands/index.js';
import { createNotificationManager, type NotificationManager } from './notifications.js';
import type { EmailConnector } from '../agents/email-connector.js';

export interface DiscordIntegration {
  bot: DiscordBot;
  notificationManager: NotificationManager;
  shutdown: () => Promise<void>;
}

/** Safely retire component IDs emitted by older bot versions. No component performs mail actions. */
export async function handleUnavailableDiscordControl(
  interaction: ButtonInteraction | ModalSubmitInteraction,
): Promise<void> {
  if (interaction.replied || interaction.deferred) return;
  const response = {
    content: 'This control is expired or unavailable. Use /inbox, /search, /read, or /compose instead.',
    flags: MessageFlags.Ephemeral as const,
    allowedMentions: { parse: [] as const },
  };
  try {
    await withDiscordUser(interaction.user.id, [], async () => { await interaction.reply(response); });
  } catch {
    if (!interaction.replied && !interaction.deferred) {
      try {
        await interaction.reply({
          content: 'This control is unavailable.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
      } catch { /* The interaction token may have expired. */ }
    }
  }
}

/**
 * Initialize the complete Discord integration
 */
export async function initializeDiscord(
  emailConnector: EmailConnector,
  config?: BotConfig
): Promise<DiscordIntegration> {
  const botConfig = config ?? getBotConfigFromEnv();
  if (!botConfig) {
    throw new Error(
      'Discord bot configuration missing. Set DISCORD_BOT_TOKEN and DISCORD_CLIENT_ID environment variables.'
    );
  }

  if (!Object.keys(readDiscordBindings()).length) throw new Error('Discord requires explicit private user bindings');
  console.log('[Discord] Initializing bot...');

  // Initialize bot
  const bot = await initializeBot(botConfig);

  // Create notification manager
  const notificationManager = createNotificationManager(bot.client);

  // Register slash commands
  await registerCommands(bot, commandDefinitions);

  // Set up interaction handler
  bot.client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) {
      if (interaction.isButton() || interaction.isModalSubmit()) await handleUnavailableDiscordControl(interaction);
      return;
    }

    const commandName = interaction.commandName;

    if (!isValidCommand(commandName)) {
      console.warn(`[Discord] Unknown command: ${commandName}`);
      await interaction.reply({
        content: 'Unknown command.',
        ephemeral: true,
      });
      return;
    }

    try {
      const handler = commandHandlers[commandName];
      await handler(
        interaction as ChatInputCommandInteraction,
        emailConnector
      );
    } catch {
      console.error('[Discord] Command denied or failed');

      const errorMessage = 'Request denied or failed. Check your account binding and credential.';

      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({
          content: `❌ Error: ${errorMessage}`,
          ephemeral: true,
        });
      } else {
        await interaction.reply({
          content: `❌ Error: ${errorMessage}`,
          ephemeral: true,
        });
      }
    }
  });

  console.log('[Discord] Bot ready!');

  return {
    bot,
    notificationManager,
    shutdown: async () => {
      await shutdownBot(bot);
    },
  };
}

/**
 * Check if Discord integration is available
 */
export function isDiscordConfigured(): boolean {
  try { return getBotConfigFromEnv() !== null && Object.keys(readDiscordBindings()).length > 0; }
  catch { return false; }
}

// Re-export types and utilities
export type { DiscordBot, BotConfig } from './bot.js';
export type { NotificationManager, EmailNotification, NotificationPreferences } from './notifications.js';
export { commandDefinitions, commandHandlers } from './commands/index.js';
