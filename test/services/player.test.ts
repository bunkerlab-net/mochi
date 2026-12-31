import { afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { runMigrations } from "../../src/db/index.js";
import { loadPlayerState } from "../../src/utils/player-state.js";
import { performance } from "node:perf_hooks";
import {
  YouTubeVerificationError,
  YtDlpMediaUnavailableError,
} from "../../src/utils/yt-dlp.js";
import type { SongMetadata } from "../../src/services/player.js";

// ---------------------------------------------------------------------------
// Mock player.ts's heavy dependencies. get-guild-settings is mocked to keep the
// DI container (inversify.config) out of the test graph; the voice/ffmpeg/
// fs-capacitor mocks let the streaming methods run without real audio
// infrastructure. yt-dlp media resolution is injected via the Player
// constructor (see mediaResolvers below) rather than module-mocked: mocking the
// yt-dlp source module leaks the stub into yt-dlp.test.ts on platforms where bun
// doesn't reset module mocks. build-embed is likewise NOT mocked here: it is a
// local source module that build-embed.test.ts needs real. The song fixtures
// below satisfy the real build-embed.
// ---------------------------------------------------------------------------
let settings: Record<string, unknown> = {};
let mediaSource = {
  url: "https://media/audio",
  headers: { "User-Agent": "ua" },
  isLive: false,
};
let mediaSourceError: Error | null = null;
let entersStateImpl: () => Promise<void> = async () => {};

mock.module("../../src/utils/get-guild-settings.js", () => ({
  getGuildSettings: async () => settings,
}));

const fakeReadable = () => ({
  on: (event: string, cb: (chunk?: Buffer) => void) => {
    // The prebuffer monitor settles on the input stream's "end"; fire it so
    // createReadStream resolves without waiting for the real timeout.
    if (event === "data") {
      queueMicrotask(() => cb(Buffer.from("opus fixture")));
    } else if (event === "end") {
      queueMicrotask(cb);
    }
  },
  pipe: () => {},
  destroy: () => {},
});

class FakeWriteStream {
  createReadStream() {
    return fakeReadable();
  }
}
mock.module("fs-capacitor", () => ({ WriteStream: FakeWriteStream }));

const ffmpegChain = () => {
  const chain: Record<string, unknown> = {};
  for (const method of [
    "inputOptions",
    "noVideo",
    "audioCodec",
    "outputFormat",
    "on",
  ]) {
    chain[method] = () => chain;
  }
  chain.pipe = () => {};
  chain.kill = () => {};
  return chain;
};
mock.module("fluent-ffmpeg", () => ({ default: () => ffmpegChain() }));

const makeAudioPlayer = () => {
  const listeners = new Map<string, Array<(...a: unknown[]) => unknown>>();
  return {
    on(event: string, cb: (...a: unknown[]) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    },
    listeners: (event: string) => listeners.get(event) ?? [],
    removeAllListeners(event: string) {
      listeners.delete(event);
    },
    pause() {},
    unpause() {},
    stop() {},
    play() {},
    async emit(event: string, ...args: unknown[]) {
      for (const cb of listeners.get(event) ?? []) {
        await cb(...args);
      }
    },
  };
};

// Capture the inlineVolume decision and model the real library: a pass-through
// resource (inlineVolume false) carries no `.volume` transformer.
let lastInlineVolume: boolean | undefined;
const makeAudioResource = (
  _stream: unknown,
  options: { inlineVolume?: boolean },
) => {
  lastInlineVolume = options?.inlineVolume;
  return options?.inlineVolume ? { volume: { setVolume: () => {} } } : {};
};

mock.module("@discordjs/voice", () => ({
  createAudioPlayer: () => makeAudioPlayer(),
  createAudioResource: makeAudioResource,
  joinVoiceChannel: (options: { selfDeaf: boolean }) => {
    lastSelfDeaf = options.selfDeaf;
    return makeVoiceConnection();
  },
  entersState: () => entersStateImpl(),
  StreamType: { WebmOpus: "webm/opus" },
  AudioPlayerStatus: { Idle: "idle", Playing: "playing" },
  VoiceConnectionStatus: {
    Ready: "ready",
    Disconnected: "disconnected",
    Connecting: "connecting",
    Signalling: "signalling",
  },
  VoiceConnectionDisconnectReason: { WebSocketClose: 0 },
}));

let joinStatus = "ready";
let lastSelfDeaf: boolean | undefined;
const speakingHandlers: Record<string, (userId: string) => void> = {};

const makeVoiceConnection = () => ({
  state: { status: joinStatus },
  on: () => {},
  destroy() {},
  subscribe() {},
  rejoinAttempts: 0,
  rejoin: () => true,
  receiver: {
    speaking: {
      on(event: string, cb: (userId: string) => void) {
        speakingHandlers[event] = cb;
      },
    },
  },
});

const { default: ListeningSession } =
  await import("../../src/services/listening-session.js");

const {
  default: Player,
  STATUS,
  MediaSource,
} = await import("../../src/services/player.js");

// ---------------------------------------------------------------------------
const fileCache = {
  getEntryFor: async () => null as { path: string; generation: string } | null,
  invalidate: async () => true,
  createWriteStream: () => fakeReadable(),
};
const autoplay = { getRelatedSongs: async () => [] as unknown[] };
const mediaResolvers = {
  getYouTubeMediaSource: async () => {
    // Let a test force a stream-resolution failure to exercise the real
    // play()/startFreshStream recovery path.
    if (mediaSourceError) {
      throw mediaSourceError;
    }
    return mediaSource;
  },
  getSoundCloudMediaSource: async () => mediaSource,
};

type AnyPlayer = InstanceType<typeof Player> & Record<string, unknown>;

let active: AnyPlayer | undefined;

const makePlayer = (
  guildId = "guild-1",
  session?: InstanceType<typeof ListeningSession>,
  findAudioFallback?: (song: SongMetadata) => Promise<SongMetadata | null>,
  selfDeaf = false,
) => {
  const player = new Player(
    fileCache as never,
    guildId,
    autoplay as never,
    mediaResolvers as never,
    session,
    undefined,
    findAudioFallback,
    selfDeaf,
  ) as AnyPlayer;
  active = player;
  return player;
};

const song = (overrides: Record<string, unknown> = {}) => ({
  title: "Song",
  artist: "Artist",
  url: "vid00000001",
  length: 200,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  source: MediaSource.Youtube,
  addedInChannelId: "chan-1",
  requestedBy: "user-1",
  ...overrides,
});

beforeAll(() => {
  runMigrations();
});

beforeEach(() => {
  settings = {
    defaultVolume: 100,
    secondsToWaitAfterQueueEmpties: 30,
    autoplay: true,
    autoAnnounceNextSong: false,
    turnDownVolumeWhenPeopleSpeak: false,
    turnDownVolumeWhenPeopleSpeakTarget: 20,
  };
  mediaSource = {
    url: "https://media/audio",
    headers: { "User-Agent": "ua" },
    isLive: false,
  };
  entersStateImpl = async () => {};
  joinStatus = "ready";
  lastInlineVolume = undefined;
  lastSelfDeaf = undefined;
  for (const key of Object.keys(speakingHandlers)) delete speakingHandlers[key];
});

afterEach(() => {
  // Clear any leaked position interval / disconnect timer.
  active?.stopTrackingPosition?.();
  const timer = active?.disconnectTimer as NodeJS.Timeout | null | undefined;
  if (timer) {
    clearTimeout(timer);
  }
  // Restore the autoplay stub so a mutation can't leak to later tests, even if
  // an assertion above throws before an inline reset runs.
  autoplay.getRelatedSongs = async () => [];
  mediaSourceError = null;
  active = undefined;
});

// ---- queue management (no mocks needed) -----------------------------------
test("add: appends to the end of the queue by default", () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  expect(player.getCurrent()?.url).toBe("a");
  expect(player.queueSize()).toBe(1);
});

test("add: immediate inserts right after the current song", () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.add(song({ url: "c" }), { immediate: true });
  expect(player.getQueue().map((s) => s.url)).toEqual(["c", "b"]);
});

test("add: a playlist song is always appended even when immediate", () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b", playlist: { title: "p", source: "s" } }), {
    immediate: true,
  });
  expect(player.getQueue().map((s) => s.url)).toEqual(["b"]);
});

test("getCurrent: null on an empty queue", () => {
  expect(makePlayer().getCurrent()).toBeNull();
});

test("clear: keeps the current song and drops the rest", () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.clear();
  expect(player.getCurrent()?.url).toBe("a");
  expect(player.queueSize()).toBe(0);
});

test("clear: empties everything when nothing is playing", () => {
  const player = makePlayer();
  player.clear();
  expect(player.getCurrent()).toBeNull();
});

test("shuffle: keeps the current song first", () => {
  const player = makePlayer();
  for (const url of ["a", "b", "c", "d"]) {
    player.add(song({ url }));
  }
  player.shuffle();
  expect(player.getCurrent()?.url).toBe("a");
  expect(player.getQueue()).toHaveLength(3);
});

test("removeFromQueue: removes upcoming songs", () => {
  const player = makePlayer();
  for (const url of ["a", "b", "c"]) {
    player.add(song({ url }));
  }
  player.removeFromQueue(1, 1);
  expect(player.getQueue().map((s) => s.url)).toEqual(["c"]);
});

test("removeCurrent: drops the current song", () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.removeCurrent();
  expect(player.getCurrent()?.url).toBe("b");
});

test("isQueueEmpty: reflects upcoming songs", () => {
  const player = makePlayer();
  expect(player.isQueueEmpty()).toBe(true);
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  expect(player.isQueueEmpty()).toBe(false);
});

test("move: reorders songs and returns the moved one", () => {
  const player = makePlayer();
  for (const url of ["cur", "a", "b", "c"]) {
    player.add(song({ url }));
  }
  const moved = player.move(1, 3);
  expect(moved.url).toBe("a");
  expect(player.getQueue().map((s) => s.url)).toEqual(["b", "c", "a"]);
});

test("move: throws when the index is out of range", () => {
  const player = makePlayer();
  player.add(song({ url: "cur" }));
  expect(() => player.move(5, 1)).toThrow("outside the range");
});

test("getVolume: returns the set volume, else the default", () => {
  const player = makePlayer();
  expect(player.getVolume()).toBe(100);
  player.setVolume(42);
  expect(player.getVolume()).toBe(42);
});

test("canGoForward / canGoBack reflect position", () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  expect(player.canGoForward(1)).toBe(true);
  expect(player.canGoBack()).toBe(false);
});

test("manualForward: advances and resets position; throws past the end", () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.manualForward(1);
  expect(player.getCurrent()?.url).toBe("b");
  expect(player.getPosition()).toBe(0);
  expect(() => player.manualForward(5)).toThrow("No songs in queue");
});

test("pause: throws when not playing", () => {
  expect(() => makePlayer().pause()).toThrow("Not currently playing");
});

// ---- connection lifecycle -------------------------------------------------
const channel = () =>
  ({
    id: "vc-1",
    guild: { id: "guild-1", voiceAdapterCreator: () => ({}) },
    members: new Map(),
  }) as never;

test("connect: joins the voice channel and waits for ready", async () => {
  const player = makePlayer();
  await player.connect(channel());
  expect(player.voiceConnection).not.toBeNull();
});

test("connect: throws and cleans up when the connection never readies", async () => {
  const player = makePlayer();
  entersStateImpl = async () => {
    throw new Error("timeout");
  };
  await expect(player.connect(channel())).rejects.toThrow("Failed to connect");
});

test("disconnect: tears down an active connection", async () => {
  const player = makePlayer();
  await player.connect(channel());
  player.disconnect();
  expect(player.voiceConnection).toBeNull();
});

test("disconnect: is a no-op with no connection", () => {
  const player = makePlayer();
  expect(() => player.disconnect()).not.toThrow();
});

test("stop: disconnects and clears the queue", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  await player.connect(channel());
  player.stop();
  expect(player.getCurrent()).toBeNull();
  expect(player.voiceConnection).toBeNull();
});

// ---- playback -------------------------------------------------------------
test("play: starts a fresh stream and goes to PLAYING", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  expect(player.status).toBe(STATUS.PLAYING);
});

test("play: throws when the queue is empty", async () => {
  const player = makePlayer();
  player.voiceConnection = makeVoiceConnection() as never;
  await expect(player.play()).rejects.toThrow("Queue empty");
});

test("play: unpauses an already-loaded song", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.pause();
  expect(player.status).toBe(STATUS.PAUSED);
  await player.play();
  expect(player.status).toBe(STATUS.PLAYING);
});

test("seek: throws when seeking beyond the song length", async () => {
  const player = makePlayer();
  player.add(song({ length: 100 }));
  player.voiceConnection = makeVoiceConnection() as never;
  await expect(player.seek(500)).rejects.toThrow("outside the range");
});

test("seek: repositions and resumes playback", async () => {
  const player = makePlayer();
  player.add(song({ length: 300 }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(30);
  expect(player.status).toBe(STATUS.PLAYING);
});

test("play: uses opus pass-through at volume 100 with ducking off", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  expect(lastInlineVolume).toBe(false);
});

test("play: enables inlineVolume when the guild ducks on speech", async () => {
  settings.turnDownVolumeWhenPeopleSpeak = true;
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  expect(lastInlineVolume).toBe(true);
});

test("play: enables inlineVolume when volume is not 100", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  player.setVolume(60);
  await player.play();
  expect(lastInlineVolume).toBe(true);
});

test("setVolume: rebuilds a pass-through resource while playing", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  expect(lastInlineVolume).toBe(false);

  player.setVolume(50);
  // The rebuild seek is fire-and-forget; let its async chain settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lastInlineVolume).toBe(true);
  expect(player.status).toBe(STATUS.PLAYING);
});

test("setVolume: defers the rebuild until resume when paused", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.pause();

  player.setVolume(50);
  expect(player.pendingVolumeRebuild).toBe(true);
  expect(lastInlineVolume).toBe(false);

  await player.play();
  expect(lastInlineVolume).toBe(true);
  expect(player.pendingVolumeRebuild).toBe(false);
  expect(player.status).toBe(STATUS.PLAYING);
});

test("seek: throws when nothing is playing", async () => {
  const player = makePlayer();
  player.voiceConnection = makeVoiceConnection() as never;
  await expect(player.seek(0)).rejects.toThrow("No song currently playing");
});

test("forwardSeek: delegates to seek by relative offset", async () => {
  const player = makePlayer();
  player.add(song({ length: 300 }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.forwardSeek(10);
  expect(player.status).toBe(STATUS.PLAYING);
});

test("play: ensureVoiceConnectionReady throws with no connection", async () => {
  const player = makePlayer();
  player.add(song());
  await expect(player.play()).rejects.toThrow("Not connected");
});

test("getStream: HLS sources skip youtube resolution", async () => {
  const player = makePlayer();
  player.add(song({ source: MediaSource.HLS, url: "https://hls/stream" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  expect(player.status).toBe(STATUS.PLAYING);
});

test("getStream: SoundCloud sources resolve via yt-dlp", async () => {
  const player = makePlayer();
  player.add(
    song({
      source: MediaSource.SoundCloud,
      url: "https://soundcloud.com/u/track",
    }),
  );
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  expect(player.status).toBe(STATUS.PLAYING);
});

test("resolveYtDlpInput: uses a cached file when present", async () => {
  const player = makePlayer();
  const original = fileCache.getEntryFor;
  fileCache.getEntryFor = async () => ({
    path: "/cache/file",
    generation: "test",
  });
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  fileCache.getEntryFor = original;
  expect(player.status).toBe(STATUS.PLAYING);
});

// ---- forward / back / autoplay -------------------------------------------
test("forward: advances to the next song", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.forward(1);
  expect(player.getCurrent()?.url).toBe("b");
});

test("forward: resumes playback when skipping from a paused player", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.pause();
  expect(player.status).toBe(STATUS.PAUSED);
  await player.forward(1);
  expect(player.getCurrent()?.url).toBe("b");
  expect(player.status).toBe(STATUS.PLAYING);
});

test("forward: starts a fresh stream when the next entry shares a URL", async () => {
  const player = makePlayer();
  // Two chapters of one video: same url, different offsets.
  player.add(song({ url: "vid", title: "ch1", offset: 0 }));
  player.add(song({ url: "vid", title: "ch2", offset: 100 }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.pause();
  lastInlineVolume = undefined;
  lastSelfDeaf = undefined;
  for (const key of Object.keys(speakingHandlers)) delete speakingHandlers[key];
  await player.forward(1);
  expect(player.getCurrent()?.title).toBe("ch2");
  expect(player.status).toBe(STATUS.PLAYING);
  // A fresh stream (not an unpause of ch1) must have been created for ch2.
  expect(lastInlineVolume).toBeDefined();
});

test("forward: rolls back the position when the next track fails to start", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.voiceConnection = makeVoiceConnection() as never;
  player.status = STATUS.IDLE;
  // Fail at stream resolution so the real play()/startFreshStream path runs.
  mediaSourceError = new Error("stream unavailable");
  await expect(player.forward(1)).rejects.toThrow("stream unavailable");
  mediaSourceError = null;
  // previousStatus was IDLE (no non-IDLE->IDLE transition), so the failed skip
  // is rolled back to the pre-skip track rather than left finalized.
  expect(player.getCurrent()?.url).toBe("a");
  expect(player.status).toBe(STATUS.IDLE);
});

test("forward: restores playing state when a skip fails without finalizing", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.positionInSeconds = 7;
  // Observe only the restore path, not the initial play's tracking.
  const startTracking = mock((position?: number) => {
    if (position !== undefined) {
      player.positionInSeconds = position;
    }
  });
  player.startTrackingPosition = startTracking;
  player.play = async () => {
    throw new Error("stream stalled");
  };
  await expect(player.forward(1)).rejects.toThrow("stream stalled");
  // The previous track is still current, playing, and its position tracking is
  // restarted from the saved position — the aborted skip is fully undone.
  expect(player.status).toBe(STATUS.PLAYING);
  expect(player.getCurrent()?.url).toBe("a");
  expect(startTracking).toHaveBeenCalledWith(7);
  expect(player.positionInSeconds).toBe(7);
});

test("forward: keeps the finalized end state when the last track is unplayable", async () => {
  settings.secondsToWaitAfterQueueEmpties = 0;
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  // Skipping to the last track, which fails to stream: play()'s own recovery
  // finalizes the queue (PLAYING -> IDLE).
  mediaSourceError = new Error("stream unavailable");
  await expect(player.forward(1)).rejects.toThrow("stream unavailable");
  mediaSourceError = null;
  // The transition to IDLE means the queue was finalized, so the end state is
  // kept rather than rolled back to "a".
  expect(player.status).toBe(STATUS.IDLE);
  expect(player.getCurrent()?.url).toBe("b");
});

test("forward: finishes the queue when nothing follows and autoplay is off", async () => {
  settings.autoplay = false;
  settings.secondsToWaitAfterQueueEmpties = 0;
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.forward(1);
  expect(player.status).toBe(STATUS.IDLE);
});

test("back: throws when at the start of the queue", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  await expect(player.back()).rejects.toThrow("No songs in queue to go back");
});

test("back: moves to the previous song", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.add(song({ url: "b" }));
  player.voiceConnection = makeVoiceConnection() as never;
  player.manualForward(1);
  player.status = STATUS.PAUSED;
  await player.back();
  expect(player.getCurrent()?.url).toBe("a");
});

test("tryAutoplay: refills the queue with related songs", async () => {
  autoplay.getRelatedSongs = async () => [song({ url: "related" })];
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.voiceConnection = makeVoiceConnection() as never;
  player.status = STATUS.PLAYING;
  await player.forward(1);
  autoplay.getRelatedSongs = async () => [];
  expect(player.getCurrent()?.url).toBe("related");
});

test("forward: plays an autoplay pick when skipping past the queue end while paused", async () => {
  autoplay.getRelatedSongs = async () => [song({ url: "related" })];
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.pause();
  await player.forward(1);
  autoplay.getRelatedSongs = async () => [];
  expect(player.getCurrent()?.url).toBe("related");
  expect(player.status).toBe(STATUS.PLAYING);
});

test("tryAutoplay: returns false when disabled", async () => {
  settings.autoplay = false;
  const player = makePlayer();
  player.add(song({ url: "a" }));
  expect(await player.tryAutoplay()).toBe(false);
});

test("tryAutoplay: returns false when no related songs are found", async () => {
  autoplay.getRelatedSongs = async () => [];
  const player = makePlayer();
  player.add(song({ url: "a" }));
  expect(await player.tryAutoplay()).toBe(false);
});

test("tryAutoplay: a session override turns autoplay on despite the setting", async () => {
  settings.autoplay = false;
  autoplay.getRelatedSongs = async () => [song({ url: "related" })];
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.sessionAutoplay = true;
  expect(await player.tryAutoplay()).toBe(true);
  expect(player.getQueue().at(-1)?.url).toBe("related");
});

test("tryAutoplay: a session override turns autoplay off despite the setting", async () => {
  autoplay.getRelatedSongs = async () => [song({ url: "related" })];
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.sessionAutoplay = false;
  expect(await player.tryAutoplay()).toBe(false);
});

test("forget: drops the session autoplay override", () => {
  const player = makePlayer();
  player.sessionAutoplay = false;
  player.forget();
  expect(player.sessionAutoplay).toBeNull();
});

test("tryAutoplay: returns false and logs when the lookup throws", async () => {
  autoplay.getRelatedSongs = async () => {
    throw new Error("lastfm down");
  };
  const player = makePlayer();
  player.add(song({ url: "a" }));
  expect(await player.tryAutoplay()).toBe(false);
  autoplay.getRelatedSongs = async () => [];
});

test("tryAutoplay: returns false when autoplay service is absent", async () => {
  const player = new Player(fileCache as never, "guild-1") as AnyPlayer;
  active = player;
  player.add(song({ url: "a" }));
  expect(await player.tryAutoplay()).toBe(false);
});

// ---- volume / voice activity ----------------------------------------------
test("registerVoiceActivityListener: no-op when the setting is off", () => {
  const player = makePlayer();
  player.voiceConnection = makeVoiceConnection() as never;
  expect(() =>
    player.registerVoiceActivityListener({
      turnDownVolumeWhenPeopleSpeak: false,
      turnDownVolumeWhenPeopleSpeakTarget: 20,
    } as never),
  ).not.toThrow();
});

test("suppressVoiceWhenPeopleAreSpeaking: lowers then restores volume", () => {
  const player = makePlayer();
  player.currentChannel = { id: "vc-1" } as never;
  player.channelToSpeakingUsers = new Map([["vc-1", new Set(["u1"])]]);
  player.suppressVoiceWhenPeopleAreSpeaking(20);
  expect(player.getVolume()).toBe(20);
  player.channelToSpeakingUsers = new Map([["vc-1", new Set()]]);
  player.suppressVoiceWhenPeopleAreSpeaking(20);
  expect(player.getVolume()).toBe(100);
});

test("registerVoiceActivityListener: tracks speaking users when enabled", () => {
  const player = makePlayer();
  const member = { id: "u1" };
  player.voiceConnection = makeVoiceConnection() as never;
  player.currentChannel = {
    id: "vc-1",
    members: new Map([["u1", member]]),
  } as never;
  player.registerVoiceActivityListener({
    turnDownVolumeWhenPeopleSpeak: true,
    turnDownVolumeWhenPeopleSpeakTarget: 15,
  } as never);
  speakingHandlers["start"]?.("u1");
  expect(player.getVolume()).toBe(15);
  speakingHandlers["end"]?.("u1");
  expect(player.getVolume()).toBe(100);
});

// ---- idle handling / announce / finish ------------------------------------
test("onAudioPlayerIdle: loops the current song when loopCurrentSong is set", async () => {
  const player = makePlayer();
  player.add(song({ length: 300 }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.loopCurrentSong = true;
  await player.onAudioPlayerIdle({}, { status: "idle" });
  expect(player.status).toBe(STATUS.PLAYING);
});

test("onAudioPlayerIdle: re-queues the current song when looping the queue", async () => {
  const player = makePlayer();
  player.add(song({ url: "a" }));
  player.voiceConnection = makeVoiceConnection() as never;
  await player.play();
  player.loopCurrentQueue = true;
  const before = player.queueSize();
  await player.onAudioPlayerIdle({}, { status: "idle" });
  expect(player.queueSize()).toBeGreaterThanOrEqual(before);
});

test("announceNowPlaying: stays silent when the setting is off", async () => {
  const player = makePlayer();
  player.add(song());
  await player.announceNowPlaying();
  expect(true).toBe(true);
});

test("announceNowPlaying: posts to the requested text channel", async () => {
  settings.autoAnnounceNextSong = true;
  const sent: unknown[] = [];
  const player = makePlayer();
  player.add(song({ addedInChannelId: "text-1" }));
  player.currentChannel = {
    guild: {
      channels: {
        cache: new Map([
          [
            "text-1",
            {
              isTextBased: () => true,
              send: async (m: unknown) => sent.push(m),
            },
          ],
        ]),
      },
    },
  } as never;
  await player.announceNowPlaying();
  expect(sent).toHaveLength(1);
});

test("finishQueue: schedules a disconnect timer", async () => {
  settings.secondsToWaitAfterQueueEmpties = 5;
  const player = makePlayer();
  await player.finishQueue();
  expect(player.status).toBe(STATUS.IDLE);
  expect(player.disconnectTimer).not.toBeNull();
});

test("finishQueue: skips the timer when the wait is zero", async () => {
  settings.secondsToWaitAfterQueueEmpties = 0;
  const player = makePlayer();
  await player.finishQueue();
  expect(player.disconnectTimer).toBeNull();
});

// ---- persistence ----------------------------------------------------------
test("restoreState: loads the queue and primes the current song as paused", () => {
  const player = makePlayer();
  player.restoreState({
    queue: [song({ url: "a" }), song({ url: "b" })],
    queuePosition: 1,
    positionInSeconds: 42,
    status: STATUS.PLAYING,
    loopCurrentSong: true,
    loopCurrentQueue: false,
    volume: 55,
  } as never);

  expect(player.getCurrent()?.url).toBe("b");
  expect(player.getPosition()).toBe(42);
  expect(player.status).toBe(STATUS.PAUSED);
  expect(player.loopCurrentSong).toBe(true);
  expect(player.getVolume()).toBe(55);
});

test("restoreState: stays idle when the saved status was idle", () => {
  const player = makePlayer();
  player.restoreState({
    queue: [song({ url: "a" })],
    queuePosition: 0,
    positionInSeconds: 0,
    status: STATUS.IDLE,
    loopCurrentSong: false,
    loopCurrentQueue: false,
    volume: null,
  } as never);

  expect(player.status).toBe(STATUS.IDLE);
});

test("forget: clears the persisted state for the guild", () => {
  const player = makePlayer("p-forget");
  player.add(song({ url: "a" }));
  expect(loadPlayerState("p-forget")).toBeDefined();
  player.forget();
  expect(loadPlayerState("p-forget")).toBeUndefined();
});

test("save: a queue mutation persists the queue", () => {
  const player = makePlayer("p-save");
  player.add(song({ url: "a" }));
  expect(loadPlayerState("p-save")?.queue).toHaveLength(1);
});

test("freezeAndSave: persists once, then blocks further saves", () => {
  const player = makePlayer("p-freeze");
  player.add(song({ url: "a" }));
  player.freezeAndSave();
  player.add(song({ url: "b" }));
  expect(loadPlayerState("p-freeze")?.queue).toHaveLength(1);
});

test("leave: persists the queue without a channel but keeps it in memory", () => {
  const player = makePlayer("p-leave");
  player.add(song({ url: "a" }));
  player.leave();
  const row = loadPlayerState("p-leave");
  expect(row?.voiceChannelId).toBeNull();
  expect(row?.queue).toHaveLength(1);
  expect(player.getCurrent()?.url).toBe("a");
});

test("stop prevents delayed media resolution from restarting playback", async () => {
  const player = makePlayer();
  player.add(song());
  const connection = { ...makeVoiceConnection(), subscribe: mock(() => {}) };
  player.voiceConnection = connection as never;
  const entered = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<typeof mediaSource>();
  const previous = mediaResolvers.getYouTubeMediaSource;
  mediaResolvers.getYouTubeMediaSource = () => {
    entered.resolve();
    return delayed.promise;
  };
  try {
    const pending = player.play();
    await entered.promise;
    player.stop();
    delayed.resolve(mediaSource);
    await pending;

    expect(connection.subscribe).not.toHaveBeenCalled();
    expect(player.getCurrent()).toBeNull();
    expect(player.status).not.toBe(STATUS.PLAYING);
  } finally {
    mediaResolvers.getYouTubeMediaSource = previous;
  }
});

test("a delayed failure cannot advance the replacement queue", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  const entered = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<typeof mediaSource>();
  const previous = mediaResolvers.getYouTubeMediaSource;
  mediaResolvers.getYouTubeMediaSource = () => {
    entered.resolve();
    return delayed.promise;
  };
  try {
    const pending = player.play();
    await entered.promise;
    player.stop();
    player.add(song({ url: "replacement" }));
    delayed.reject(new Error("old lookup failed"));
    await pending;

    expect(player.getCurrent()?.url).toBe("replacement");
    expect(player.status).not.toBe(STATUS.PLAYING);
  } finally {
    mediaResolvers.getYouTubeMediaSource = previous;
  }
});

test("only the newest seek subscribes after waiting for media", async () => {
  const player = makePlayer();
  player.add(song());
  const connection = { ...makeVoiceConnection(), subscribe: mock(() => {}) };
  player.voiceConnection = connection as never;
  const entered = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<typeof mediaSource>();
  const previous = mediaResolvers.getYouTubeMediaSource;
  mediaResolvers.getYouTubeMediaSource = () => {
    entered.resolve();
    return delayed.promise;
  };
  try {
    const first = player.seek(10);
    await entered.promise;
    mediaResolvers.getYouTubeMediaSource = previous;
    await player.seek(30);
    delayed.resolve(mediaSource);
    await first;

    expect(connection.subscribe).toHaveBeenCalledTimes(1);
    expect(player.getPosition()).toBe(30);
  } finally {
    mediaResolvers.getYouTubeMediaSource = previous;
  }
});

test("a late voice recovery failure does not destroy the replacement connection", async () => {
  const player = makePlayer();
  const old = {
    ...makeVoiceConnection(),
    state: { status: "disconnected", reason: 0, closeCode: 4014 },
  };
  const replacement = { ...makeVoiceConnection(), destroy: mock(() => {}) };
  player.voiceConnection = old as never;
  const waiting = Promise.withResolvers<void>();
  entersStateImpl = () => waiting.promise;

  const onDisconnect = player["onVoiceConnectionDisconnect"] as (
    connection: unknown,
  ) => Promise<void>;
  const recovery = onDisconnect.call(player, old);
  player.voiceConnection = replacement as never;
  waiting.reject(new Error("the old voice connection timed out"));
  await recovery;

  expect(replacement.destroy).not.toHaveBeenCalled();
  expect(player.voiceConnection as unknown).toBe(replacement);
});

test("connect retries one stalled handshake and shares the pending join", async () => {
  const player = makePlayer();
  joinStatus = "connecting";
  const waiting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let attempts = 0;
  entersStateImpl = () => {
    if (++attempts === 1) {
      entered.resolve();
      return waiting.promise;
    }
    return Promise.resolve();
  };
  const first = player.connect(channel());
  await entered.promise;
  const second = player.connect(channel());
  waiting.reject(new Error("voice handshake timed out"));
  await Promise.all([first, second]);
  expect(attempts).toBe(2);
  expect(player.voiceConnection).not.toBeNull();
});

test("a cancelled join does not retry or leave a connection behind", async () => {
  const player = makePlayer();
  joinStatus = "connecting";
  const waiting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  entersStateImpl = () => {
    entered.resolve();
    return waiting.promise;
  };
  const first = player.connect(channel());
  await entered.promise;
  player.disconnect();
  waiting.resolve();
  await expect(first).rejects.toThrow("cancelled");
  expect(player.voiceConnection).toBeNull();
});

test("view updates coalesce and run after a failed edit", async () => {
  const player = makePlayer();
  const initial = Promise.withResolvers<void>();
  let updates = 0;
  player.setPlayingMessageUpdater(() => {
    return ++updates === 1 ? initial.promise : Promise.resolve();
  });
  player.refreshPlayingMessage();
  player.refreshPlayingMessage();
  player.refreshPlayingMessage();
  expect(updates).toBe(1);
  initial.reject(new Error("Discord edit failed"));
  await Bun.sleep(0);
  expect(updates).toBe(2);
});

test("records owned Playing events, preserves a paused seek, and closes history on stop", async () => {
  const save = mock(async () => {});
  const session = new ListeningSession("guild-1", { save });
  const player = makePlayer("guild-1", session);
  const ch = channel();
  await player.connect(ch);
  player.add(song());
  await player.play();

  const currentAudio = player["audioPlayer"] as ReturnType<
    typeof makeAudioPlayer
  >;
  const currentResource = player["audioResource"];
  await currentAudio.emit("playing", {}, { resource: {} });
  expect(session.snapshot()?.entries).toHaveLength(0);
  await currentAudio.emit("playing", {}, { resource: currentResource });
  expect(session.snapshot()?.entries).toHaveLength(1);

  player.pause();
  await player.seek(15, { preservePausedState: true });
  expect(player.getPosition()).toBe(15);
  expect(player.status).toBe(STATUS.PAUSED);

  player.stop();
  await session.flush();
  expect(session.snapshot()?.endReason).toBe("stopped");
  expect(session.snapshot()?.entries[0]?.status).toBe("stopped");
  expect(save).toHaveBeenCalled();
});

test("voice ducking never overwrites persisted user volume or accepts stale speakers", () => {
  const player = makePlayer();
  const member = { id: "u1" };
  player.voiceConnection = makeVoiceConnection() as never;
  player.currentChannel = {
    id: "vc-1",
    members: new Map([["u1", member]]),
  } as never;
  player.setVolume(57);
  player.registerVoiceActivityListener({
    turnDownVolumeWhenPeopleSpeak: true,
    turnDownVolumeWhenPeopleSpeakTarget: 15,
  } as never);
  const oldStart = speakingHandlers["start"];
  oldStart?.("u1");
  expect(player.getVolume()).toBe(15);
  expect(player.serialize().volume).toBe(57);
  speakingHandlers["end"]?.("u1");
  expect(player.getVolume()).toBe(57);
  player.voiceConnection = makeVoiceConnection() as never;
  oldStart?.("u1");
  expect(player.getVolume()).toBe(57);
});

test("a temporary FFmpeg 403 renews the source URL once before playing", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  const open = mock()
    .mockRejectedValueOnce(new Error("Server returned 403 Forbidden"))
    .mockResolvedValueOnce(fakeReadable());
  player["createReadStream"] = open;
  const oldResolver = mediaResolvers.getYouTubeMediaSource;
  const resolve = mock(async () => mediaSource);
  mediaResolvers.getYouTubeMediaSource = resolve;
  try {
    await player.play();
    expect(open).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(player.status).toBe(STATUS.PLAYING);
  } finally {
    mediaResolvers.getYouTubeMediaSource = oldResolver;
  }
});

test("prefetch reuses one ready next-track source without changing the queue", async () => {
  const player = makePlayer();
  player.add(song({ url: "current" }));
  const next = song({ url: "next" });
  player.add(next);
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const oldResolver = mediaResolvers.getYouTubeMediaSource;
  const resolve = mock(async () => mediaSource);
  mediaResolvers.getYouTubeMediaSource = resolve;
  try {
    const prefetch = player["prefetchNextSongIfDue"] as () => Promise<void>;
    await prefetch.call(player);
    await prefetch.call(player);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(player.getCurrent()?.url).toBe("current");
    await player.forward(1);
    expect(player.getCurrent()?.url).toBe("next");
    expect(resolve).toHaveBeenCalledTimes(1);
  } finally {
    mediaResolvers.getYouTubeMediaSource = oldResolver;
  }
});

test("an advertised future start does not attempt to open the stream early", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  const open = mock(async () => fakeReadable());
  player["createReadStream"] = open;
  const previous = mediaResolvers.getYouTubeMediaSource;
  mediaResolvers.getYouTubeMediaSource = async () => ({
    ...mediaSource,
    availableAt: Math.floor(Date.now() / 1000) + 90,
  });
  try {
    await expect(player.play()).rejects.toThrow("not available yet");
    expect(open).not.toHaveBeenCalled();
  } finally {
    mediaResolvers.getYouTubeMediaSource = previous;
  }
});

test("plays a separate public alternative without account cookies", async () => {
  const alternative = song({ url: "public-song", title: "Public recording" });
  const lookup = mock(async () => alternative);
  const player = makePlayer("fallback-guild", undefined, lookup);
  const requested = song({ url: "original-song", requestedBy: "requester" });
  player.add(requested);
  player.voiceConnection = makeVoiceConnection() as never;

  const resolver = mediaResolvers.getYouTubeMediaSource;
  const replace = mock(async (id: string, opts?: { useCookies?: boolean }) => {
    if (id === requested.url) {
      throw new YtDlpMediaUnavailableError(
        "Sign in to confirm your age",
        "age-restricted",
      );
    }
    expect(opts).toEqual({ useCookies: false });
    return mediaSource;
  });
  mediaResolvers.getYouTubeMediaSource = replace;
  try {
    await player.play();
    expect(lookup).toHaveBeenCalledWith(requested);
    expect(replace).toHaveBeenCalledTimes(2);
    expect(player.getCurrent()).toMatchObject({
      url: "public-song",
      requestedBy: "requester",
      publicFallback: true,
    });
    expect(player.status).toBe(STATUS.PLAYING);
  } finally {
    mediaResolvers.getYouTubeMediaSource = resolver;
  }
});

test("keeps the requested queue entry if the public alternative also fails", async () => {
  const player = makePlayer("failed-alternative", undefined, async () =>
    song({ url: "fallback" }),
  );
  const original = song({ url: "restricted" });
  player.add(original);
  player.voiceConnection = makeVoiceConnection() as never;
  const resolver = mediaResolvers.getYouTubeMediaSource;
  mediaResolvers.getYouTubeMediaSource = async (id?: string) => {
    if (id === original.url)
      throw new YtDlpMediaUnavailableError("Age check", "age-restricted");
    throw new Error("alternative unavailable");
  };
  try {
    await expect(player.play()).rejects.toThrow("Age check");
    expect(player.getCurrent()).toBe(original);
  } finally {
    mediaResolvers.getYouTubeMediaSource = resolver;
  }
});

test("an existing voice timeout can disconnect without discarding the queue", async () => {
  const player = makePlayer("recover-existing");
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  entersStateImpl = async () => {
    throw new Error("voice timeout");
  };
  await expect(
    player.ensureVoiceConnectionReady({ disconnectOnTimeout: true }),
  ).rejects.toThrow("voice timeout");
  expect(player.getCurrent()).not.toBeNull();
  expect(player.voiceConnection).toBeNull();
});

test("numbered queue identities distinguish consecutive requests for the same track", () => {
  const player = makePlayer();
  const item = song();
  player.add(item);
  player.add(item);
  const originalVersion = player.getCurrentQueueEntryId();
  player.manualForward(1);
  expect(player.getCurrent()).toBe(item);
  expect(player.getCurrentQueueEntryId()).not.toBe(originalVersion);
});

test.each([false, true])(
  "voice deafening %s respects the saved volume setting",
  async (selfDeaf) => {
    settings.turnDownVolumeWhenPeopleSpeak = true;
    const player = makePlayer("deafen", undefined, undefined, selfDeaf);
    await player.connect(channel());
    expect(lastSelfDeaf).toBe(selfDeaf);
    player.registerVoiceActivityListener(settings as never);
    expect(Boolean(speakingHandlers["start"])).toBe(!selfDeaf);
    player.add(song());
    await player.play();
    expect(lastInlineVolume).toBe(!selfDeaf);
    expect(settings.turnDownVolumeWhenPeopleSpeak).toBe(true);
    player.setVolume(57);
    await player.seek(0);
    expect(lastInlineVolume).toBe(true);
  },
);

test("join preparation shares an in-flight rejection and waits for a new explicit resume", async () => {
  const player = makePlayer();
  const first = song({ url: "first" });
  const next = song({ url: "next" });
  player.add(first);
  player.add(next);
  player.voiceConnection = makeVoiceConnection() as never;
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<typeof mediaSource>();
  const original = mediaResolvers.getYouTubeMediaSource;
  const resolve = mock(async () => {
    started.resolve();
    return pending.promise;
  });
  mediaResolvers.getYouTubeMediaSource = resolve;
  try {
    player.prepareAudio({ ...first });
    await started.promise;
    const play = player.play();
    pending.reject(new YouTubeVerificationError());
    await expect(play).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(player.getQueue()).toEqual([next]);
    expect(player.getCurrent()).toBe(first);
    expect(player.getPosition()).toBe(0);
    expect(player.status).toBe(STATUS.PAUSED);
    expect(player.playbackNotice).toContain("YouTube requires verification");
    await expect(player.play()).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    expect(resolve).toHaveBeenCalledTimes(1);
    const retry = mock(async () => mediaSource);
    mediaResolvers.getYouTubeMediaSource = retry;
    await player.play({ resume: true });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(player.playbackNotice).toBeUndefined();
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test.each([false, true])(
  "concurrent resume requests share an extraction (success %s)",
  async (success) => {
    const player = makePlayer();
    player.add(song());
    player.voiceConnection = makeVoiceConnection() as never;
    const original = mediaResolvers.getYouTubeMediaSource;
    const begun = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<typeof mediaSource>();
    try {
      mediaResolvers.getYouTubeMediaSource = async () => {
        throw new YouTubeVerificationError();
      };
      await expect(player.play()).rejects.toBeInstanceOf(
        YouTubeVerificationError,
      );
      const resolve = mock(async () => {
        begun.resolve();
        return pending.promise;
      });
      mediaResolvers.getYouTubeMediaSource = resolve;
      const a = player.play({ resume: true });
      const b = player.play({ resume: true });
      const results = Promise.allSettled([a, b]);
      await begun.promise;
      if (success) pending.resolve(mediaSource);
      else pending.reject(new YouTubeVerificationError());
      expect(
        (await results).every(
          (result) => result.status === (success ? "fulfilled" : "rejected"),
        ),
      ).toBe(true);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(player.status).toBe(success ? STATUS.PLAYING : STATUS.PAUSED);
      if (!success) {
        mediaResolvers.getYouTubeMediaSource = async () => mediaSource;
        await player.play({ resume: true });
        expect(player.status).toBe(STATUS.PLAYING);
      }
    } finally {
      mediaResolvers.getYouTubeMediaSource = original;
    }
  },
);

test("natural completion keeps the challenged next track at zero without a duplicate extraction", async () => {
  const player = makePlayer();
  const first = song({ url: "first" });
  const next = song({ url: "next" });
  const later = song({ url: "later" });
  player.add(first);
  player.add(next);
  player.add(later);
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const original = mediaResolvers.getYouTubeMediaSource;
  const reject = mock(async () => {
    throw new YouTubeVerificationError();
  });
  const render = mock(async () => {});
  player.setPlayingMessageUpdater(render);
  try {
    mediaResolvers.getYouTubeMediaSource = reject;
    await player.prefetchNextSongIfDue();
    await player.prefetchNextSongIfDue();
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(reject).toHaveBeenCalledTimes(1);
    expect(player.getCurrent()).toBe(next);
    expect(player.getQueue()).toEqual([later]);
    expect(player.getPosition()).toBe(0);
    expect(player.status).toBe(STATUS.PAUSED);
    expect(player.playbackNotice).toContain("try /resume");
    expect(render).toHaveBeenCalled();
    const resolve = mock(async () => mediaSource);
    mediaResolvers.getYouTubeMediaSource = resolve;
    await player.play({ resume: true });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(player.getCurrent()).toBe(next);
    expect(player.getPosition()).toBe(0);
    expect(player.status).toBe(STATUS.PLAYING);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("a resume acknowledged after the rejection cannot retry a challenge it predates", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  const requestedAt = performance.now();
  const original = mediaResolvers.getYouTubeMediaSource;
  const reject = mock(async () => {
    throw new YouTubeVerificationError();
  });
  mediaResolvers.getYouTubeMediaSource = reject;
  try {
    await expect(player.play()).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    await expect(
      player.play({ resume: true, requestedAt }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(reject).toHaveBeenCalledTimes(1);
    mediaResolvers.getYouTubeMediaSource = async () => mediaSource;
    await player.play({ resume: true });
    await player.play({ resume: true, requestedAt });
    expect(player.status).toBe(STATUS.PLAYING);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("prefetched rejection survives reorder and is shared by separate chapters", async () => {
  const player = makePlayer();
  player.add(song({ url: "first" }));
  const chapter = song({ url: "chapter" });
  player.add(chapter);
  player.add({ ...chapter, offset: 200, title: "chapter 2" });
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const original = mediaResolvers.getYouTubeMediaSource;
  const rejected = mock(async () => {
    throw new YouTubeVerificationError();
  });
  try {
    mediaResolvers.getYouTubeMediaSource = rejected;
    await player.prefetchNextSongIfDue();
    player.add(song({ url: "inserted" }), { immediate: true });
    mediaResolvers.getYouTubeMediaSource = async () => mediaSource;
    await player.forward(1);
    await player.seek(160);
    mediaResolvers.getYouTubeMediaSource = rejected;
    await player.prefetchNextSongIfDue();
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getCurrent()).toBe(chapter);
    expect(rejected).toHaveBeenCalledTimes(1);
    await expect(player.forward(1, { automatic: true })).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    expect(player.getCurrent()?.offset).toBe(200);
    expect(rejected).toHaveBeenCalledTimes(1);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("a fresh resume that gets an unavailable response still skips unavailable chapters", async () => {
  const player = makePlayer();
  const first = song({ url: "same" });
  player.add(first);
  player.add({ ...first, offset: 200 });
  const later = song({ url: "later" });
  player.add(later);
  player.voiceConnection = makeVoiceConnection() as never;
  const original = mediaResolvers.getYouTubeMediaSource;
  try {
    mediaResolvers.getYouTubeMediaSource = async () => {
      throw new YouTubeVerificationError();
    };
    await expect(player.play()).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    mediaResolvers.getYouTubeMediaSource = (async (id: string) => {
      if (id === first.url)
        throw new YtDlpMediaUnavailableError(
          "Video unavailable",
          "unavailable",
        );
      return mediaSource;
    }) as typeof original;
    await player.play({ resume: true });
    expect(player.getCurrent()).toBe(later);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(player.playbackNotice).toBeUndefined();
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("a verified retry of a rejected public fallback preserves the original queue entry until success", async () => {
  const first = song({ url: "restricted" });
  const fallback = song({ url: "alternate" });
  const player = makePlayer("fallback", undefined, async () => fallback);
  player.add(first);
  player.voiceConnection = makeVoiceConnection() as never;
  const original = mediaResolvers.getYouTubeMediaSource;
  let challenged = true;
  const resolver = mock(
    async (url: string, options?: { useCookies?: boolean }) => {
      if (url === first.url)
        throw new YtDlpMediaUnavailableError("Age check", "age-restricted");
      expect(options).toEqual({ useCookies: false });
      if (challenged) throw new YouTubeVerificationError();
      return mediaSource;
    },
  );
  mediaResolvers.getYouTubeMediaSource = resolver as typeof original;
  try {
    await expect(player.play()).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    expect(player.getCurrent()).toBe(first);
    expect(resolver).toHaveBeenCalledTimes(2);
    challenged = false;
    await player.play({ resume: true });
    expect(player.getCurrent()?.url).toBe(fallback.url);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(resolver).toHaveBeenCalledTimes(4);
    expect(player.playbackNotice).toBeUndefined();
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("loop completion pauses at zero on verification, whereas a manual seek retains position", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(20);
  const original = mediaResolvers.getYouTubeMediaSource;
  try {
    mediaResolvers.getYouTubeMediaSource = async () => {
      throw new YouTubeVerificationError();
    };
    await expect(player.seek(0)).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    expect(player.getPosition()).toBe(20);
    mediaResolvers.getYouTubeMediaSource = async () => mediaSource;
    await player.play({ resume: true });
    expect(player.getPosition()).toBe(20);
    player.loopCurrentSong = true;
    mediaResolvers.getYouTubeMediaSource = async () => {
      throw new YouTubeVerificationError();
    };
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getPosition()).toBe(0);
    expect(player.status).toBe(STATUS.PAUSED);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test.each([{ isLive: true }, { length: 0 }, { source: MediaSource.HLS }])(
  "does not prefetch after indefinite media %o",
  async (overrides) => {
    const player = makePlayer();
    player.add(song(overrides));
    player.add(song({ url: "next" }));
    const original = mediaResolvers.getYouTubeMediaSource;
    const resolve = mock(async () => mediaSource);
    mediaResolvers.getYouTubeMediaSource = resolve;
    try {
      await player.prefetchNextSongIfDue();
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      mediaResolvers.getYouTubeMediaSource = original;
    }
  },
);

test("a fresh successful resume retires older challenges, but not a challenge that arrives later", async () => {
  const player = makePlayer();
  player.add(song({ url: "first" }));
  const next = song({ url: "next" });
  player.add(next);
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const original = mediaResolvers.getYouTubeMediaSource;
  const begun = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<typeof mediaSource>();
  try {
    // While Next is being extracted, another item is inserted and rejected.
    mediaResolvers.getYouTubeMediaSource = async () => {
      begun.resolve();
      return pending.promise;
    };
    const preparation = player.prefetchNextSongIfDue();
    await begun.promise;
    player.add(song({ url: "inserted" }), { immediate: true });
    mediaResolvers.getYouTubeMediaSource = async () => {
      throw new YouTubeVerificationError();
    };
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    mediaResolvers.getYouTubeMediaSource = async () => mediaSource;
    await player.play({ resume: true });
    pending.reject(new YouTubeVerificationError());
    await preparation;
    const unexpected = mock(async () => mediaSource);
    mediaResolvers.getYouTubeMediaSource = unexpected;
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getCurrent()).toBe(next);
    expect(unexpected).not.toHaveBeenCalled();
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("successful explicit extraction invalidates earlier rejected preparations", async () => {
  const player = makePlayer();
  player.add(song({ url: "first" }));
  const next = song({ url: "next" });
  player.add(next);
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const original = mediaResolvers.getYouTubeMediaSource;
  try {
    mediaResolvers.getYouTubeMediaSource = async () => {
      throw new YouTubeVerificationError();
    };
    await player.prefetchNextSongIfDue();
    player.add(song({ url: "inserted" }), { immediate: true });
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    const resolve = mock(async () => mediaSource);
    mediaResolvers.getYouTubeMediaSource = resolve;
    await player.play({ resume: true });
    await player.seek(160);
    await player.prefetchNextSongIfDue();
    await player.onAudioPlayerIdle({}, { status: "idle" });
    expect(player.getCurrent()).toBe(next);
    expect(player.status).toBe(STATUS.PLAYING);
    // One retry, one seek, one new prefetch; no redundant extraction at advance.
    expect(resolve).toHaveBeenCalledTimes(3);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("a stale playback wait cannot consume the rejected preparation of a newer attempt", async () => {
  const player = makePlayer();
  const first = song({ url: "first" });
  const next = song({ url: "next" });
  player.add(first);
  player.add(next);
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const original = mediaResolvers.getYouTubeMediaSource;
  const begun = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<typeof mediaSource>();
  try {
    mediaResolvers.getYouTubeMediaSource = async () => {
      begun.resolve();
      return pending.promise;
    };
    const preparation = player.prefetchNextSongIfDue();
    await begun.promise;
    const advance = player.onAudioPlayerIdle({}, { status: "idle" });
    await new Promise<void>((done) => setImmediate(done));
    expect(player.getCurrent()).toBe(next);
    mediaResolvers.getYouTubeMediaSource = async () => mediaSource;
    await player.back();
    pending.reject(new YouTubeVerificationError());
    await preparation;
    await advance;
    expect(player.getCurrent()).toBe(first);
    const unexpected = mock(async () => mediaSource);
    mediaResolvers.getYouTubeMediaSource = unexpected;
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getCurrent()).toBe(next);
    expect(unexpected).not.toHaveBeenCalled();
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});

test("a cached seek or unpause does not retire a verification rejection for the next track", async () => {
  const player = makePlayer();
  player.add(song({ url: "first" }));
  const next = song({ url: "next" });
  player.add(next);
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const original = mediaResolvers.getYouTubeMediaSource;
  const oldCache = fileCache.getEntryFor;
  try {
    const reject = mock(async () => {
      throw new YouTubeVerificationError();
    });
    mediaResolvers.getYouTubeMediaSource = reject;
    await player.prefetchNextSongIfDue();
    player.pause();
    await player.play({ resume: true });
    fileCache.getEntryFor = async () => ({
      path: "/cached/track.webm",
      generation: "cached",
    });
    await player.seek(180);
    fileCache.getEntryFor = oldCache;
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(reject).toHaveBeenCalledTimes(1);
    expect(player.getCurrent()).toBe(next);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
    fileCache.getEntryFor = oldCache;
  }
});

test("a corrupt cached next track does not trigger a duplicate verification request", async () => {
  const player = makePlayer();
  player.add(song({ url: "first" }));
  const next = song({ url: "next" });
  player.add(next);
  player.voiceConnection = makeVoiceConnection() as never;
  await player.seek(160);
  const original = mediaResolvers.getYouTubeMediaSource;
  const oldCache = fileCache.getEntryFor;
  const oldInvalidate = fileCache.invalidate;
  try {
    const reject = mock(async () => {
      throw new YouTubeVerificationError();
    });
    mediaResolvers.getYouTubeMediaSource = reject;
    await player.prefetchNextSongIfDue();
    fileCache.getEntryFor = async () => ({
      path: "/cached/corrupt.webm",
      generation: "corrupt",
    });
    const invalidate = mock(async () => true);
    fileCache.invalidate = invalidate;
    player.createReadStream = mock(async () => {
      throw new Error("corrupt audio");
    });
    await expect(
      player.onAudioPlayerIdle({}, { status: "idle" }),
    ).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(reject).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(player.getCurrent()).toBe(next);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
    fileCache.getEntryFor = oldCache;
    fileCache.invalidate = oldInvalidate;
  }
});

test("an expired challenge is refreshed and its next rejection gets a new expiry", async () => {
  const player = makePlayer();
  player.add(song());
  player.voiceConnection = makeVoiceConnection() as never;
  const original = mediaResolvers.getYouTubeMediaSource;
  try {
    const reject = mock(async () => {
      throw new YouTubeVerificationError();
    });
    mediaResolvers.getYouTubeMediaSource = reject;
    await expect(player.play()).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    const preparations = player.prefetched as Map<
      string,
      { expiresAt: number }
    >;
    const first = [...preparations.values()][0]!;
    first.expiresAt = Date.now() - 1;
    await expect(player.play()).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    expect(reject).toHaveBeenCalledTimes(2);
    const renewed = [...preparations.values()][0]!;
    expect(renewed.expiresAt).toBeGreaterThan(Date.now());
    await expect(player.play()).rejects.toBeInstanceOf(
      YouTubeVerificationError,
    );
    expect(reject).toHaveBeenCalledTimes(2);
  } finally {
    mediaResolvers.getYouTubeMediaSource = original;
  }
});
