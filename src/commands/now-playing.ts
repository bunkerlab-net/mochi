import { SlashCommandBuilder } from "@discordjs/builders";
import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { inject, injectable } from "inversify";
import type PlayerManager from "../managers/player.js";
import type SessionPlayer from "../services/session-player.js";
import { TYPES } from "../types.js";
import { getGuildId, getGuildTextChannel } from "../utils/interaction.js";
import type Command from "./index.js";

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName("now-playing")
    .setDescription("shows the currently played song");

  private readonly playerManager: PlayerManager;

  constructor(
    @inject(TYPES.Managers.Player) playerManager: PlayerManager,
    @inject(TYPES.Services.SessionPlayer)
    private readonly sessionPlayer: SessionPlayer,
  ) {
    this.playerManager = playerManager;
  }

  public async execute(
    interaction: ChatInputCommandInteraction,
  ): Promise<void> {
    const player = this.playerManager.get(getGuildId(interaction));

    if (!player.listeningSession?.snapshot()) {
      throw new Error("nothing is currently playing");
    }

    const channel = getGuildTextChannel(interaction);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const url = await this.sessionPlayer.ensureMessage(player, channel);
    await interaction.editReply({
      content: `[Go to player](${url})`,
      allowedMentions: { parse: [] },
    });
  }
}
