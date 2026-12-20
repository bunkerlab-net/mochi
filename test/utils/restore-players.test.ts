import { beforeAll, expect, mock, test } from "bun:test";
import { runMigrations, sqlite } from "../../src/db/index.js";
import container from "../../src/inversify.config.js";
import { STATUS } from "../../src/services/player.js";
import { TYPES } from "../../src/types.js";
import { savePlayerState } from "../../src/utils/player-state.js";
import restorePlayers from "../../src/utils/restore-players.js";

beforeAll(() => {
  runMigrations();
});

const makePlayer = () => ({
  restoreState: mock(() => {}),
  connect: mock(async (_channel: unknown) => {}),
  getCurrent: mock(() => ({ url: "test-track" })),
  play: mock(async () => {}),
});

test("restores queues, resumes active playback, and isolates voice failures", async () => {
  const voice = { name: "test voice", isVoiceBased: () => true };
  const fetch = mock(async (id: string) => {
    if (id === "failed") throw new Error("test fetch failure");
    return id === "missing" ? null : voice;
  });
  const players = {
    playing: makePlayer(),
    paused: makePlayer(),
    offline: makePlayer(),
    missing: makePlayer(),
    failed: makePlayer(),
  };

  container.snapshot();
  sqlite.run("SAVEPOINT player_restore_test");
  try {
    sqlite.run('DELETE FROM "PlayerState"');
    container.rebind(TYPES.Client).toConstantValue({ channels: { fetch } });
    container.rebind(TYPES.Managers.Player).toConstantValue({
      get: (id: keyof typeof players) => players[id],
    });

    for (const guildId of Object.keys(players)) {
      savePlayerState({
        guildId,
        voiceChannelId: guildId === "offline" ? null : guildId,
        queue: [],
        queuePosition: 0,
        positionInSeconds: 42,
        status: guildId === "paused" ? STATUS.PAUSED : STATUS.PLAYING,
        loopCurrentSong: false,
        loopCurrentQueue: false,
        volume: null,
      });
    }

    await restorePlayers();

    for (const player of Object.values(players)) {
      expect(player.restoreState).toHaveBeenCalledTimes(1);
    }
    expect(players.playing.connect).toHaveBeenCalledWith(voice);
    expect(players.playing.play).toHaveBeenCalledTimes(1);
    expect(players.paused.connect).toHaveBeenCalledWith(voice);
    expect(players.paused.play).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalledWith("offline");
    expect(players.offline.connect).not.toHaveBeenCalled();
    expect(players.missing.connect).not.toHaveBeenCalled();
    expect(players.failed.connect).not.toHaveBeenCalled();
  } finally {
    container.restore();
    sqlite.run("ROLLBACK TO player_restore_test");
    sqlite.run("RELEASE player_restore_test");
  }
});
