import { SlashCommandBuilder } from "@discordjs/builders";
import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { inject, injectable } from "inversify";
import type PlayerManager from "../managers/player.js";
import { TYPES } from "../types.js";
import { NoNextTrackError } from "../utils/errors.js";
import { getGuildId } from "../utils/interaction.js";
import type Command from "./index.js";

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName("skip")
    .setDescription("skip the next songs")
    .addIntegerOption((option) =>
      option
        .setName("number")
        .setDescription("number of songs to skip [default: 1]")
        .setRequired(false),
    );

  public requiresVC = true;

  private readonly playerManager: PlayerManager;

  constructor(@inject(TYPES.Managers.Player) playerManager: PlayerManager) {
    this.playerManager = playerManager;
  }

  public async execute(
    interaction: ChatInputCommandInteraction,
  ): Promise<void> {
    const numToSkip = interaction.options.getInteger("number") ?? 1;

    if (numToSkip < 1) {
      throw new Error("invalid number of songs to skip");
    }

    const player = this.playerManager.get(getGuildId(interaction));

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await player.forward(numToSkip);
    } catch (error: unknown) {
      if (error instanceof NoNextTrackError) {
        throw new Error("no song to skip to", { cause: error });
      }

      throw error;
    }

    await interaction.editReply(
      player.getCurrent() ? "Skipped." : "Queue complete.",
    );
  }
}
