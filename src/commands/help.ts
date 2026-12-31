import { SlashCommandBuilder } from "@discordjs/builders";
import {
  type ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
} from "discord.js";
import { injectable } from "inversify";
import container from "../inversify.config.js";
import { TYPES } from "../types.js";
import type Command from "./index.js";

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName("help")
    .setDescription("list all commands and what they do");

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    // Built from the live command registry so the list never drifts from the
    // commands that are actually registered.
    const commandList = container
      .getAll<Command>(TYPES.Command)
      .map((command) => ({
        name: command.slashCommand.name,
        description: command.slashCommand.description,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, description }) => `**/${name}** — ${description}`)
      .join("\n");

    const usage = [
      "**Listening sessions**",
      "Add music with `/play` or find the shared player with `/now-playing`.",
      "Listening history stays in the local database. Public session recaps are disabled by default; the bot owner can opt in with `SESSION_RECAP=true`.",
      "",
      "**Favorites**",
      "Favorites save named searches or URLs for this server, not audio or entire queues.",
      "Try `/favorites create name:lofi query:lofi hip hop`, then `/favorites use name:lofi` or `/favorites list`.",
      "",
      "**Leaving voice**",
      "`/config set key:wait-after-queue-empties value:60` waits 60 seconds; `value:0` disables the empty-queue timeout.",
      "`/config set key:leave-if-no-listeners` controls leaving when everyone else leaves.",
    ].join("\n");

    const embed = new EmbedBuilder()
      .setTitle("Mochi commands")
      .setDescription(
        `Here's everything I can do — type \`/\` and pick a command.\n\n${commandList}\n\n${usage}`,
      );

    await interaction.reply({
      embeds: [embed],
      flags: MessageFlags.Ephemeral,
    });
  }
}
