import { SlashCommandBuilder } from "@discordjs/builders";
import type { ChatInputCommandInteraction } from "discord.js";
import { inject, injectable } from "inversify";
import type PlayerManager from "../managers/player.js";
import { TYPES } from "../types.js";
import { buildPlayingMessageEmbed } from "../utils/build-embed.js";
import { getGuildId } from "../utils/interaction.js";
import type Command from "./index.js";

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName("unskip")
    .setDescription("go back in the queue by one song");

  public requiresVC = true;

  private readonly playerManager: PlayerManager;

  constructor(@inject(TYPES.Managers.Player) playerManager: PlayerManager) {
    this.playerManager = playerManager;
  }

  public async execute(
    interaction: ChatInputCommandInteraction,
  ): Promise<void> {
    const player = this.playerManager.get(getGuildId(interaction));

    try {
      // Defer up front: going back re-resolves the previous track's media URL,
      // which can take longer than Discord's 3s interaction ack window.
      await Promise.all([player.back(), interaction.deferReply()]);
    } catch (error: unknown) {
      throw new Error("no song to go back to", { cause: error });
    }

    await interaction.editReply({
      content: "back 'er up'",
      embeds: player.getCurrent() ? [buildPlayingMessageEmbed(player)] : [],
    });
  }
}
