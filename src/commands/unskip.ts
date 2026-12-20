import { SlashCommandBuilder } from "@discordjs/builders";
import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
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

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await player.back();
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.message === "No songs in queue to go back to."
      ) {
        throw new Error("no song to go back to", { cause: error });
      }
      throw error;
    }

    // Complete the private defer before sending a public follow-up. Discord
    // treats the first follow-up after a defer as an edit with the same flags.
    await interaction.editReply("Returned to the previous track.");
    await interaction.followUp({
      content: "Back to the previous track.",
      embeds: player.getCurrent() ? [buildPlayingMessageEmbed(player)] : [],
      allowedMentions: { parse: [] },
    });
    await interaction.deleteReply().catch(() => undefined);
  }
}
