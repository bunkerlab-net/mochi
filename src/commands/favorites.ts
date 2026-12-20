import { SlashCommandBuilder } from "@discordjs/builders";
import type {
  APIEmbedField,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
} from "discord.js";
import { and, eq } from "drizzle-orm";
import { inject, injectable } from "inversify";
import { Pagination } from "pagination.djs";
import { db } from "../db/index.js";
import { favoriteQuery } from "../db/schema.js";
import type AddQueryToQueue from "../services/add-query-to-queue.js";
import { TYPES } from "../types.js";
import { getGuild, getGuildId, getMemberUserId } from "../utils/interaction.js";
import { truncate } from "../utils/string.js";
import type Command from "./index.js";

const MAX_NAME_LENGTH = 100;

@injectable()
export default class implements Command {
  public readonly slashCommand = new SlashCommandBuilder()
    .setName("favorites")
    .setDescription("save and reuse named searches or URLs for this server")
    .addSubcommand((subcommand) =>
      subcommand
        .setName("use")
        .setDescription("play a saved search or URL")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("name of favorite")
            .setRequired(true)
            .setAutocomplete(true),
        )
        .addBooleanOption((option) =>
          option
            .setName("immediate")
            .setDescription("add track to the front of the queue"),
        )
        .addBooleanOption((option) =>
          option
            .setName("shuffle")
            .setDescription(
              "shuffle the input if you're adding multiple tracks",
            ),
        )
        .addBooleanOption((option) =>
          option
            .setName("split")
            .setDescription("if a track has chapters, split it"),
        )
        .addBooleanOption((option) =>
          option
            .setName("skip")
            .setDescription("skip the currently playing track"),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand.setName("list").setDescription("list all favorites"),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("create")
        .setDescription("save a named search or URL for this server")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("you'll type this when using this favorite")
            .setMinLength(1)
            .setMaxLength(MAX_NAME_LENGTH)
            .setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName("query")
            .setDescription("any input you'd normally give to the play command")
            .setMinLength(1)
            .setRequired(true),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("remove")
        .setDescription("remove a favorite")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("name of favorite")
            .setAutocomplete(true)
            .setRequired(true),
        ),
    );

  constructor(
    @inject(TYPES.Services.AddQueryToQueue)
    private readonly addQueryToQueue: AddQueryToQueue,
  ) {}

  requiresVC = (interaction: ChatInputCommandInteraction) =>
    interaction.options.getSubcommand() === "use";

  async execute(interaction: ChatInputCommandInteraction) {
    switch (interaction.options.getSubcommand()) {
      case "use":
        await this.use(interaction);
        break;
      case "list":
        await this.list(interaction);
        break;
      case "create":
        await this.create(interaction);
        break;
      case "remove":
        await this.remove(interaction);
        break;
      default:
        throw new Error("unknown subcommand");
    }
  }

  async handleAutocompleteInteraction(interaction: AutocompleteInteraction) {
    const subcommand = interaction.options.getSubcommand();
    const query = interaction.options.getString("name", true).trim();

    const favorites = db
      .select()
      .from(favoriteQuery)
      .where(eq(favoriteQuery.guildId, getGuildId(interaction)))
      .all();

    const prefix = query.toLowerCase();
    // Legacy names outside the choice limits remain available by exact name.
    let results = favorites.filter(
      (favorite) =>
        favorite.name.length > 0 &&
        favorite.name.length <= MAX_NAME_LENGTH &&
        favorite.name.toLowerCase().startsWith(prefix),
    );

    if (subcommand === "remove") {
      // Only show favorites that user is allowed to remove
      results =
        interaction.member?.user.id === interaction.guild?.ownerId
          ? results
          : results.filter((r) => r.authorId === getMemberUserId(interaction));
    }

    // Limit results to 25 maximum per Discord limits
    const trimmed = results.length > 25 ? results.slice(0, 25) : results;
    await interaction.respond(
      trimmed.map((r) => ({
        name: r.name,
        value: r.name,
      })),
    );
  }

  private async use(interaction: ChatInputCommandInteraction) {
    const name = interaction.options.getString("name", true).trim();

    const favorite = db
      .select()
      .from(favoriteQuery)
      .where(
        and(
          eq(favoriteQuery.name, name),
          eq(favoriteQuery.guildId, getGuildId(interaction)),
        ),
      )
      .get();

    if (!favorite) {
      throw new Error("no favorite with that name exists");
    }

    await this.addQueryToQueue.addToQueue({
      interaction,
      query: favorite.query,
      shuffleAdditions: interaction.options.getBoolean("shuffle") ?? false,
      addToFrontOfQueue: interaction.options.getBoolean("immediate") ?? false,
      shouldSplitChapters: interaction.options.getBoolean("split") ?? false,
      skipCurrentTrack: interaction.options.getBoolean("skip") ?? false,
      // /favorites use exposes no mix or autoplay options, so it stays on the
      // guild autoplay setting and queues the query as-is.
      queueMix: false,
      sessionAutoplay: null,
    });
  }

  private async list(interaction: ChatInputCommandInteraction) {
    const favorites = db
      .select()
      .from(favoriteQuery)
      .where(eq(favoriteQuery.guildId, getGuildId(interaction)))
      .all();

    if (favorites.length === 0) {
      await interaction.reply("there aren't any favorites yet");
      return;
    }

    const fields: APIEmbedField[] = favorites.map((favorite) => {
      const attribution = ` (<@${favorite.authorId}>)`;
      return {
        inline: false,
        name: truncate(favorite.name || "(unnamed favorite)", 256),
        value: `${truncate(favorite.query, 1024 - attribution.length)}${attribution}`,
      };
    });
    // Discord also limits the combined text of every embed on a page.
    const footerLength = `Pages: ${favorites.length}/${favorites.length}`
      .length;
    const largestField = fields.reduce(
      (largest, { name, value }) =>
        Math.max(largest, name.length + value.length),
      1,
    );
    const limit = Math.min(
      25,
      Math.floor((6000 - footerLength) / largestField),
    );

    await new Pagination(interaction as ChatInputCommandInteraction<"cached">, {
      ephemeral: true,
      limit,
    })
      .setFields(fields)
      .paginateFields(true)
      .render();
  }

  private async create(interaction: ChatInputCommandInteraction) {
    const name = interaction.options.getString("name", true).trim();
    const query = interaction.options.getString("query", true).trim();

    if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
      throw new Error(
        `favorite name must be between 1 and ${MAX_NAME_LENGTH} characters`,
      );
    }
    if (query.length === 0) {
      throw new Error("favorite query must not be empty");
    }

    const existingFavorite = db
      .select()
      .from(favoriteQuery)
      .where(
        and(
          eq(favoriteQuery.guildId, getGuildId(interaction)),
          eq(favoriteQuery.name, name),
        ),
      )
      .get();

    if (existingFavorite) {
      throw new Error("a favorite with that name already exists");
    }

    db.insert(favoriteQuery)
      .values({
        authorId: getMemberUserId(interaction),
        guildId: getGuildId(interaction),
        name,
        query,
      })
      .run();

    await interaction.reply("👍 favorite created");
  }

  private async remove(interaction: ChatInputCommandInteraction) {
    const name = interaction.options.getString("name", true).trim();

    const favorite = db
      .select()
      .from(favoriteQuery)
      .where(
        and(
          eq(favoriteQuery.name, name),
          eq(favoriteQuery.guildId, getGuildId(interaction)),
        ),
      )
      .get();

    if (!favorite) {
      throw new Error("no favorite with that name exists");
    }

    const isUserGuildOwner =
      getMemberUserId(interaction) === getGuild(interaction).ownerId;

    if (
      favorite.authorId !== getMemberUserId(interaction) &&
      !isUserGuildOwner
    ) {
      throw new Error("you can only remove your own favorites");
    }

    db.delete(favoriteQuery).where(eq(favoriteQuery.id, favorite.id)).run();

    await interaction.reply("👍 favorite removed");
  }
}
