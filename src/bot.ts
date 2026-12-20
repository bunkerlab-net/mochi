import { REST } from "@discordjs/rest";
import { generateDependencyReport } from "@discordjs/voice";
import {
  type Client,
  Collection,
  type Interaction,
  MessageFlags,
  type User,
} from "discord.js";
import { Routes } from "discord-api-types/v10";
import { inject, injectable } from "inversify";
import type Command from "./commands/index.js";
import handleGuildCreate from "./events/guild-create.js";
import handleVoiceStateUpdate from "./events/voice-state-update.js";
import container from "./inversify.config.js";
import type Config from "./services/config.js";
import type SessionPlayer from "./services/session-player.js";
import { TYPES } from "./types.js";
import { SESSION_BUTTON_PREFIX } from "./utils/build-session-message.js";
import { isUserInVoice } from "./utils/channels.js";
import errorMsg from "./utils/error-msg.js";
import logger from "./utils/logger.js";
import registerCommandsOnGuild from "./utils/register-commands-on-guild.js";
import restorePlayers from "./utils/restore-players.js";
import { safeErrorDetail } from "./utils/safe-error-detail.js";

@injectable()
export default class {
  private readonly client: Client;
  private readonly config: Config;
  private readonly shouldRegisterCommandsOnBot: boolean;
  private readonly commandsByName!: Collection<string, Command>;
  private readonly commandsByButtonId!: Collection<string, Command>;

  constructor(
    @inject(TYPES.Client) client: Client,
    @inject(TYPES.Config) config: Config,
    @inject(TYPES.Services.SessionPlayer)
    private readonly sessionPlayer?: SessionPlayer,
  ) {
    this.client = client;
    this.config = config;
    this.shouldRegisterCommandsOnBot = config.REGISTER_COMMANDS_ON_BOT;
    this.commandsByName = new Collection();
    this.commandsByButtonId = new Collection();
  }

  public async register(): Promise<void> {
    await this.sessionPlayer?.prepareRecovery();
    // Load in commands
    for (const command of container.getAll<Command>(TYPES.Command)) {
      // Make sure we can serialize to JSON without errors
      try {
        command.slashCommand.toJSON();
      } catch (error) {
        logger.error("bot", error);
        throw new Error(
          `Could not serialize /${command.slashCommand.name ?? ""} to JSON`,
          { cause: error },
        );
      }

      if (command.slashCommand.name) {
        this.commandsByName.set(command.slashCommand.name, command);
      }

      if (command.handledButtonIds) {
        for (const buttonId of command.handledButtonIds) {
          this.commandsByButtonId.set(buttonId, command);
        }
      }
    }

    // Register event handlers
    this.client.on("interactionCreate", async (interaction) => {
      await this.handleInteraction(interaction);
    });

    logger.info("bot", "connecting to Discord...");

    this.client.once("clientReady", async () => {
      await this.handleReady();
    });

    this.client.on("error", (error) => logger.error("discord", error));
    this.client.on("debug", (message) => logger.debug("discord", message));

    this.client.on("guildCreate", handleGuildCreate);
    this.client.on("voiceStateUpdate", handleVoiceStateUpdate);
    this.client.options.presence = this.configuredPresence();
    await this.client.login();
  }

  private async handleInteraction(interaction: Interaction): Promise<void> {
    try {
      await this.dispatchInteraction(interaction);
    } catch (error: unknown) {
      const detail = safeErrorDetail(error);
      const action = interaction.isAutocomplete()
        ? `autocomplete:/${interaction.commandName}`
        : interaction.isCommand()
          ? `/${interaction.commandName}`
          : interaction.isButton()
            ? "button"
            : "interaction";
      logger.error(
        "bot",
        `${action} failed in guild ${interaction.guildId ?? "DM"}: ${detail}`,
      );

      // This can fail if the message was deleted, and we don't want to crash the whole bot
      try {
        if (
          (interaction.isCommand() || interaction.isButton()) &&
          (interaction.replied || interaction.deferred)
        ) {
          await interaction.editReply(errorMsg(detail));
        } else if (interaction.isCommand() || interaction.isButton()) {
          await interaction.reply({
            content: errorMsg(detail),
            flags: MessageFlags.Ephemeral,
          });
        } else if (interaction.isAutocomplete() && !interaction.responded) {
          await interaction.respond([]);
        }
      } catch {
        // The interaction may have been deleted before the error reply.
      }
    }
  }

  private async dispatchInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isCommand()) {
      const command = this.commandsByName.get(interaction.commandName);

      if (!command || !interaction.isChatInputCommand()) {
        return;
      }

      logger.info(
        "bot",
        `/${interaction.commandName} invoked by ${interaction.user.username} in "${interaction.guild?.name ?? "DM"}"`,
      );

      if (!interaction.guild) {
        await interaction.reply(errorMsg("you can't use this bot in a DM"));
        return;
      }

      const requiresVC =
        command.requiresVC instanceof Function
          ? command.requiresVC(interaction)
          : command.requiresVC;
      if (
        requiresVC &&
        interaction.member &&
        !isUserInVoice(interaction.guild, interaction.member.user as User)
      ) {
        await interaction.reply({
          content: errorMsg("gotta be in a voice channel"),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (command.execute) {
        await command.execute(interaction);
      }
    } else if (interaction.isButton()) {
      if (
        interaction.customId.startsWith(SESSION_BUTTON_PREFIX) &&
        this.sessionPlayer
      ) {
        await this.sessionPlayer.handleButton(interaction);
        return;
      }
      const command = this.commandsByButtonId.get(interaction.customId);

      if (!command) {
        return;
      }

      if (command.handleButtonInteraction) {
        await command.handleButtonInteraction(interaction);
      }
    } else if (interaction.isAutocomplete()) {
      const command = this.commandsByName.get(interaction.commandName);

      if (!command) {
        return;
      }

      if (command.handleAutocompleteInteraction) {
        await command.handleAutocompleteInteraction(interaction);
      }
    }
  }

  private configuredPresence() {
    return {
      activities: [
        {
          name: this.config.BOT_ACTIVITY,
          type: this.config.BOT_ACTIVITY_TYPE,
          ...(this.config.BOT_ACTIVITY_URL === ""
            ? {}
            : { url: this.config.BOT_ACTIVITY_URL }),
        },
      ],
      status: this.config.BOT_STATUS,
    };
  }

  private async handleReady(): Promise<void> {
    const clientUser = this.client.user;
    if (!clientUser) {
      return;
    }

    logger.debug("bot", generateDependencyReport());

    // Update commands
    const rest = new REST({ version: "10" }).setToken(
      this.config.DISCORD_TOKEN,
    );
    if (this.shouldRegisterCommandsOnBot) {
      logger.info("bot", "updating commands on bot...");
      await rest.put(Routes.applicationCommands(clientUser.id), {
        body: this.commandsByName.map((command) =>
          command.slashCommand.toJSON(),
        ),
      });
    } else {
      logger.info("bot", "updating commands in all guilds...");

      await Promise.all([
        ...this.client.guilds.cache.map(async (guild) => {
          await registerCommandsOnGuild({
            rest,
            guildId: guild.id,
            applicationId: clientUser.id,
            commands: this.commandsByName.map((c) => c.slashCommand),
          });
        }),
        // Remove commands registered on bot (if they exist)
        rest.put(Routes.applicationCommands(clientUser.id), {
          body: [],
        }),
      ]);
    }

    clientUser.setPresence(this.configuredPresence());

    logger.info(
      "bot",
      `ready! invite the bot with https://discordapp.com/oauth2/authorize?client_id=${this.client.user?.id ?? ""}&scope=bot%20applications.commands&permissions=36785152`,
    );

    try {
      await this.sessionPlayer?.recover(this.client);
    } catch (error: unknown) {
      logger.warn("bot", "failed to recover listening history", error);
    }

    try {
      await restorePlayers();
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn("bot", `failed to restore players: ${reason}`);
    }
  }

  public async shutdown(): Promise<void> {
    logger.debug("bot", "destroying Discord client");
    await this.client.destroy();
  }
}
