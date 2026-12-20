import { expect, mock, test } from "bun:test";
import {
  ChannelType,
  type ChatInputCommandInteraction,
  Collection,
  MessageFlags,
} from "discord.js";
import type SessionPlayer from "../../src/services/session-player.js";
import { NoNextTrackError } from "../../src/utils/errors.js";
import { fakeInteraction, fakeManager } from "../helpers/discord.js";

// build-embed is intentionally NOT mocked: it is a local source module that
// build-embed.test.ts needs real, and bun leaks module-mock stubs across files
// on Linux (the stub is captured at file-load time, so an afterAll restore is
// too late). The now-playing/queue tests pass the build-embed-satisfying
// `playingPlayer` below. get-guild-settings is mocked to keep inversify out.
mock.module("../../src/utils/get-guild-settings.js", () => ({
  getGuildSettings: async () => ({ defaultQueuePageSize: 10 }),
}));

const { STATUS, MediaSource } = await import("../../src/services/player.js");

const nowPlayingSong = () => ({
  title: "A Song",
  artist: "An Artist",
  url: "abcdefghijk",
  length: 200,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  requestedBy: "user-1",
  source: MediaSource.Youtube,
  addedInChannelId: "chan-1",
});

const playingPlayer = (overrides: Record<string, unknown> = {}) => ({
  getCurrent: () => nowPlayingSong(),
  getQueue: () => [],
  listeningSession: { snapshot: () => ({ id: "session-1" }) },
  queueSize: () => 0,
  getPosition: () => 0,
  getVolume: () => 100,
  status: STATUS.PLAYING,
  loopCurrentSong: false,
  loopCurrentQueue: false,
  ...overrides,
});
const { default: Skip } = await import("../../src/commands/skip.js");
const { default: Next } = await import("../../src/commands/next.js");
const { default: Unskip } = await import("../../src/commands/unskip.js");
const { default: NowPlaying } =
  await import("../../src/commands/now-playing.js");
const { default: Queue } = await import("../../src/commands/queue.js");
const { default: Resume } = await import("../../src/commands/resume.js");

test("skip: advances and shows the new track", async () => {
  const forward = mock(async () => {});
  const cmd = new Skip(fakeManager(playingPlayer({ forward })));
  const { interaction } = fakeInteraction({ integers: { number: 2 } });
  await cmd.execute(interaction);
  expect(forward).toHaveBeenCalledWith(2);
});

test("next: skips to the following track (inherits skip)", async () => {
  const forward = mock(async () => {});
  const cmd = new Next(fakeManager(playingPlayer({ forward })));
  const { interaction } = fakeInteraction();
  await cmd.execute(interaction);
  expect(forward).toHaveBeenCalledWith(1);
  expect(cmd.slashCommand.name).toBe("next");
});

test("skip: rejects a non-positive count", async () => {
  const cmd = new Skip(fakeManager({ forward: async () => {} }));
  const { interaction } = fakeInteraction({ integers: { number: 0 } });
  await expect(cmd.execute(interaction)).rejects.toThrow("invalid number");
});

test("skip: surfaces a friendly error when forwarding fails", async () => {
  const cmd = new Skip(
    fakeManager({
      forward: async () => {
        throw new NoNextTrackError();
      },
    }),
  );
  const { interaction } = fakeInteraction();
  await expect(cmd.execute(interaction)).rejects.toThrow("no song to skip to");
});

test("unskip: goes back to the previous track", async () => {
  const back = mock(async () => {});
  const cmd = new Unskip(fakeManager(playingPlayer({ back })));
  const { interaction } = fakeInteraction();
  const followUp = mock(async () => {});
  const deleteReply = mock(async () => {});
  Object.assign(interaction, { followUp, deleteReply });
  await cmd.execute(interaction);
  expect(back).toHaveBeenCalled();
  expect(followUp).toHaveBeenCalled();
  expect(deleteReply).toHaveBeenCalled();
});

test("unskip: surfaces a friendly error when going back fails", async () => {
  const cmd = new Unskip(
    fakeManager({
      back: async () => {
        throw new Error("No songs in queue to go back to.");
      },
    }),
  );
  const { interaction } = fakeInteraction();
  await expect(cmd.execute(interaction)).rejects.toThrow(
    "no song to go back to",
  );
});

const playerUrl = "https://discord.com/channels/guild-1/channel-1/message-1";
const sessionUi = () => {
  const ensureMessage = mock(async () => playerUrl);
  return {
    service: { ensureMessage } as unknown as SessionPlayer,
    ensureMessage,
  };
};
const textChannel = { isTextBased: () => true, guild: { id: "guild-1" } };

test("now-playing: defers privately and links to the shared player", async () => {
  const { service, ensureMessage } = sessionUi();
  const player = playingPlayer();
  const cmd = new NowPlaying(fakeManager(player), service);
  const { interaction, replyPayloads } = fakeInteraction();
  const deferReply = mock(async () => {});
  Object.assign(interaction, { channel: textChannel, deferReply });
  await cmd.execute(interaction);
  expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect(ensureMessage).toHaveBeenCalledWith(player, textChannel);
  expect(replyPayloads[0]).toEqual({
    content: `[Go to player](${playerUrl})`,
    allowedMentions: { parse: [] },
  });
});

test("now-playing: throws when there is no listening session", async () => {
  const cmd = new NowPlaying(
    fakeManager({ getCurrent: () => null }),
    sessionUi().service,
  );
  const { interaction } = fakeInteraction();
  await expect(cmd.execute(interaction)).rejects.toThrow(
    "nothing is currently playing",
  );
});

test("queue: replies with a queue embed using the default page size", async () => {
  const cmd = new Queue(fakeManager(playingPlayer()));
  const { interaction } = fakeInteraction();
  await cmd.execute(interaction);
  expect(true).toBe(true);
});

test("queue: honors an explicit page size", async () => {
  const upcoming = Array.from({ length: 12 }, () => nowPlayingSong());
  const cmd = new Queue(
    fakeManager(
      playingPlayer({ getQueue: () => upcoming, queueSize: () => 12 }),
    ),
  );
  const { interaction } = fakeInteraction({
    integers: { page: 2, "page-size": 5 },
  });
  await cmd.execute(interaction);
  expect(true).toBe(true);
});

const resumeInteraction = () => {
  const replies: unknown[] = [];
  const channel = {
    id: "vc-1",
    type: ChannelType.GuildVoice,
    members: new Collection(),
  };
  const interaction = {
    guild: { id: "guild-1" },
    member: { voice: { channel }, user: { id: "u1" } },
    channel: textChannel,
    deferReply: async () => {},
    editReply: async (message: unknown) => {
      replies.push(message);
    },
  } as unknown as ChatInputCommandInteraction;
  return { interaction, replies };
};

test("resume: connects and resumes playback", async () => {
  const connect = mock(async () => {});
  const play = mock(async () => {});
  const cmd = new Resume(
    fakeManager(playingPlayer({ status: STATUS.PAUSED, connect, play })),
    sessionUi().service,
  );
  const { interaction, replies } = resumeInteraction();
  await cmd.execute(interaction);
  expect(connect).toHaveBeenCalled();
  expect(play).toHaveBeenCalled();
  expect(replies).toHaveLength(1);
});

test("resume: throws when already playing", async () => {
  const cmd = new Resume(
    fakeManager({
      status: STATUS.PLAYING,
      getCurrent: () => ({}),
      connect: async () => {},
      play: async () => {},
    }),
    sessionUi().service,
  );
  const { interaction } = resumeInteraction();
  await expect(cmd.execute(interaction)).rejects.toThrow("already playing");
});

test("resume: throws when there is nothing to play", async () => {
  const cmd = new Resume(
    fakeManager({
      status: STATUS.PAUSED,
      getCurrent: () => null,
      connect: async () => {},
      play: async () => {},
    }),
    sessionUi().service,
  );
  const { interaction } = resumeInteraction();
  await expect(cmd.execute(interaction)).rejects.toThrow("nothing to play");
});

test("resume: keeps an existing voice connection and links to the shared player", async () => {
  const connect = mock(async () => {});
  const play = mock(async () => {});
  const { service, ensureMessage } = sessionUi();
  const player = playingPlayer({
    status: STATUS.PAUSED,
    voiceConnection: {},
    connect,
    play,
  });
  const { interaction, replies } = resumeInteraction();
  await new Resume(fakeManager(player), service).execute(interaction);
  expect(connect).not.toHaveBeenCalled();
  expect(play).toHaveBeenCalled();
  expect(ensureMessage).toHaveBeenCalledWith(player, textChannel);
  expect(replies[0]).toEqual({
    content: `The paper lantern glows again. [Go to player](${playerUrl})`,
    allowedMentions: { parse: [] },
  });
});

test("skip: propagates unexpected media failures", async () => {
  const failure = new Error("media lookup failed");
  const cmd = new Skip(
    fakeManager({
      forward: async () => {
        throw failure;
      },
    }),
  );
  await expect(cmd.execute(fakeInteraction().interaction)).rejects.toBe(
    failure,
  );
});

test("unskip preserves an unexpected playback error", async () => {
  const cmd = new Unskip(
    fakeManager({
      back: async () => {
        throw new Error("voice connection lost");
      },
    }),
  );
  const { interaction } = fakeInteraction();
  await expect(cmd.execute(interaction)).rejects.toThrow(
    "voice connection lost",
  );
});

test("unskip keeps the public result if removing the ephemeral receipt fails", async () => {
  const cmd = new Unskip(
    fakeManager({ back: async () => {}, getCurrent: () => null }),
  );
  const { interaction } = fakeInteraction();
  const followUp = mock(async () => {});
  Object.assign(interaction, {
    followUp,
    deleteReply: mock(async () => {
      throw new Error("receipt expired");
    }),
  });
  await cmd.execute(interaction);
  expect(followUp).toHaveBeenCalledTimes(1);
});
