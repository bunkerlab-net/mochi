import dotenv from "dotenv";
import "reflect-metadata";
import path from "node:path";
import { ActivityType, type PresenceStatusData } from "discord.js";
import { injectable } from "inversify";
import type { ConditionalKeys } from "type-fest";
import xbytes from "xbytes";
import logger from "../utils/logger.js";

const envPath = process.env["ENV_FILE"] ?? path.resolve(process.cwd(), ".env");

// `quiet: true` suppresses dotenv's own startup banner ("injected env ...") so
// every line of output flows through the logger instead.
dotenv.config({ path: envPath, quiet: true });

logger.debug("config", `loaded environment from ${envPath}`);

export const DATA_DIR = path.resolve(
  process.env["DATA_DIR"] ? process.env["DATA_DIR"] : "./data",
);

const firstNonEmpty = (...values: Array<string | undefined>) =>
  values
    .map((value) => value?.trim())
    .find((value): value is string => Boolean(value));

const CONFIG_MAP = {
  DISCORD_TOKEN: process.env["DISCORD_TOKEN"],
  YOUTUBE_API_KEY: process.env["YOUTUBE_API_KEY"],
  SPOTIFY_CLIENT_ID: process.env["SPOTIFY_CLIENT_ID"] ?? "",
  SPOTIFY_CLIENT_SECRET: process.env["SPOTIFY_CLIENT_SECRET"] ?? "",
  LASTFM_API_KEY: process.env["LASTFM_API_KEY"] ?? "",
  REGISTER_COMMANDS_ON_BOT: process.env["REGISTER_COMMANDS_ON_BOT"] === "true",
  DATA_DIR,
  CACHE_DIR: path.join(DATA_DIR, "cache"),
  PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS: Number(
    process.env["PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS"] ?? 5,
  ),
  CACHE_LIMIT_IN_BYTES: xbytes.parseSize(process.env["CACHE_LIMIT"] ?? "2GB"),
  BOT_DEAFEN: process.env["BOT_DEAFEN"] === "true",
  SESSION_RECAP: process.env["SESSION_RECAP"] === "true",
  BOT_STATUS: process.env["BOT_STATUS"] ?? "online",
  BOT_ACTIVITY_TYPE: process.env["BOT_ACTIVITY_TYPE"] ?? "LISTENING",
  BOT_ACTIVITY_URL: process.env["BOT_ACTIVITY_URL"] ?? "",
  BOT_ACTIVITY: process.env["BOT_ACTIVITY"] ?? "music",
  ENABLE_SPONSORBLOCK: process.env["ENABLE_SPONSORBLOCK"] === "true",
  SPONSORBLOCK_TIMEOUT: parseInt(
    process.env["SPONSORBLOCK_TIMEOUT"] ?? "5",
    10,
  ),
  YT_DLP_PATH:
    firstNonEmpty(
      process.env["YT_DLP_PATH"],
      process.env["MOCHI_BUNDLED_YT_DLP_PATH"],
    ) ?? "yt-dlp",
  YT_DLP_AUTO_UPDATE: process.env["YT_DLP_AUTO_UPDATE"] === "true",
} as const;

const BOT_ACTIVITY_TYPE_MAP = {
  PLAYING: ActivityType.Playing,
  LISTENING: ActivityType.Listening,
  WATCHING: ActivityType.Watching,
  STREAMING: ActivityType.Streaming,
} as const;

@injectable()
export default class Config {
  readonly DISCORD_TOKEN!: string;
  readonly YOUTUBE_API_KEY!: string;
  readonly SPOTIFY_CLIENT_ID!: string;
  readonly SPOTIFY_CLIENT_SECRET!: string;
  readonly LASTFM_API_KEY!: string;
  readonly REGISTER_COMMANDS_ON_BOT!: boolean;
  readonly DATA_DIR!: string;
  readonly CACHE_DIR!: string;
  readonly PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS!: number;
  readonly CACHE_LIMIT_IN_BYTES!: number;
  readonly BOT_DEAFEN!: boolean;
  readonly SESSION_RECAP!: boolean;
  readonly BOT_STATUS!: PresenceStatusData;
  readonly BOT_ACTIVITY_TYPE!: Exclude<ActivityType, ActivityType.Custom>;
  readonly BOT_ACTIVITY_URL!: string;
  readonly BOT_ACTIVITY!: string;
  readonly ENABLE_SPONSORBLOCK!: boolean;
  readonly SPONSORBLOCK_TIMEOUT!: number;
  readonly YT_DLP_PATH!: string;
  readonly YT_DLP_AUTO_UPDATE!: boolean;

  constructor() {
    for (const [key, value] of Object.entries(CONFIG_MAP)) {
      if (typeof value === "undefined") {
        logger.error("config", `missing environment variable for ${key}`);
        process.exit(1);
      }

      if (key === "BOT_ACTIVITY_TYPE") {
        this[key] =
          BOT_ACTIVITY_TYPE_MAP[
            (
              value as string
            ).toUpperCase() as keyof typeof BOT_ACTIVITY_TYPE_MAP
          ];
        continue;
      }

      if (typeof value === "number") {
        if (
          !Number.isFinite(value) ||
          (key === "PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS" &&
            (!Number.isInteger(value) || value <= 0))
        ) {
          throw new Error(`Invalid numeric value for ${key}`);
        }

        this[key as ConditionalKeys<typeof CONFIG_MAP, number>] = value;
      } else if (typeof value === "string") {
        (this as unknown as Record<string, unknown>)[key] = value.trim();
      } else if (typeof value === "boolean") {
        this[key as ConditionalKeys<typeof CONFIG_MAP, boolean>] = value;
      } else {
        throw new Error(`Unsupported type for ${key}`);
      }
    }
  }
}
