import { inject, injectable } from "inversify";
import type Config from "../services/config.js";
import type Autoplay from "../services/autoplay.js";
import type FileCacheProvider from "../services/file-cache.js";
import ListeningSession from "../services/listening-session.js";
import Player from "../services/player.js";
import type SessionHistoryStore from "../services/session-history-store.js";
import type YoutubeAPI from "../services/youtube-api.js";
import { TYPES } from "../types.js";

@injectable()
export default class {
  private readonly guildPlayers: Map<string, Player>;
  private readonly fileCache: FileCacheProvider;
  private readonly autoplay: Autoplay;

  constructor(
    @inject(TYPES.FileCache) fileCache: FileCacheProvider,
    @inject(TYPES.Services.Autoplay) autoplay: Autoplay,
    @inject(TYPES.Services.SessionHistoryStore)
    private readonly historyStore?: SessionHistoryStore,
    @inject(TYPES.Config) private readonly config?: Config,
    @inject(TYPES.Services.YoutubeAPI) private readonly youtube?: YoutubeAPI,
  ) {
    this.guildPlayers = new Map();
    this.fileCache = fileCache;
    this.autoplay = autoplay;
  }

  get(guildId: string): Player {
    let player = this.guildPlayers.get(guildId);

    if (!player) {
      player = new Player(
        this.fileCache,
        guildId,
        this.autoplay,
        undefined,
        this.historyStore && new ListeningSession(guildId, this.historyStore),
        this.config?.PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS,
        this.youtube?.findAudioFallback.bind(this.youtube),
        this.config?.BOT_DEAFEN,
      );

      this.guildPlayers.set(guildId, player);
    }

    return player;
  }

  getExisting(guildId: string): Player | undefined {
    return this.guildPlayers.get(guildId);
  }

  async flushListeningSessions(): Promise<void> {
    await Promise.all(
      [...this.guildPlayers.values()].map((player) =>
        player.listeningSession?.flush(),
      ),
    );
  }

  disconnectAll(): void {
    for (const player of this.guildPlayers.values()) {
      player.disconnect();
    }
  }

  saveAndFreezeAll(): void {
    for (const player of this.guildPlayers.values()) {
      player.freezeAndSave();
    }
  }
}
