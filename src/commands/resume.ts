import { performance } from "node:perf_hooks";
import { SlashCommandBuilder } from "@discordjs/builders";
import {
  type ChatInputCommandInteraction,
  type GuildMember,
  MessageFlags,
} from "discord.js";
import { inject, injectable } from "inversify";
import type PlayerManager from "../managers/player.js";
import type SessionPlayer from "../services/session-player.js";
import { STATUS } from "../services/player.js";
import { TYPES } from "../types.js";
import {
  getMemberVoiceChannel,
  getMostPopularVoiceChannel,
} from "../utils/channels.js";
import {
  getGuild,
  getGuildId,
  getGuildTextChannel,
} from "../utils/interaction.js";
import type Command from "./index.js";

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName("resume")
    .setDescription("resume playback");

  public requiresVC = true;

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
    const requestedAt = performance.now();
    const player = this.playerManager.get(getGuildId(interaction));
    if (player.status === STATUS.PLAYING) {
      throw new Error("already playing, give me a song name");
    }

    // Must be resuming play
    if (!player.getCurrent()) {
      throw new Error("nothing to play");
    }

    // Defer before (re)connecting and starting playback, which can take longer
    // than Discord's 3s interaction ack window.
    const channel = getGuildTextChannel(interaction);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (!player.voiceConnection) {
      const [targetVoiceChannel] =
        getMemberVoiceChannel(interaction.member as GuildMember) ??
        getMostPopularVoiceChannel(getGuild(interaction));
      await player.connect(targetVoiceChannel);
    }
    await player.play({ resume: true, requestedAt });

    if (!player.getCurrent()) {
      throw new Error("no playable songs found");
    }

    const url = await this.sessionPlayer.ensureMessage(player, channel);
    await interaction.editReply({
      content: `The paper lantern glows again. [Go to player](${url})`,
      allowedMentions: { parse: [] },
    });
  }
}
