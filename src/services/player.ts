import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type AudioPlayer,
  type AudioPlayerState,
  AudioPlayerStatus,
  type AudioResource,
  createAudioPlayer,
  createAudioResource,
  type DiscordGatewayAdapterCreator,
  entersState,
  joinVoiceChannel,
  StreamType,
  type VoiceConnection,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
} from "@discordjs/voice";
import shuffle from "array-shuffle";
import type { Snowflake, VoiceChannel } from "discord.js";
import ffmpeg from "fluent-ffmpeg";
import { WriteStream } from "fs-capacitor";
import { hashSync } from "hasha";
import type { PlayerState, Setting } from "../db/schema.js";
import { buildPlayingMessageEmbed } from "../utils/build-embed.js";
import { NoNextTrackError } from "../utils/errors.js";
import { getGuildSettings } from "../utils/get-guild-settings.js";
import logger from "../utils/logger.js";
import { safeErrorDetail } from "../utils/safe-error-detail.js";
import uniqueSongs from "../utils/unique-songs.js";
import {
  clearPlayerState,
  type PlayerStateSnapshot,
  savePlayerState,
} from "../utils/player-state.js";
import {
  getSoundCloudMediaSource,
  getYouTubeMediaSource,
  type YtDlpMediaSource,
  YouTubeVerificationError,
  YtDlpMediaUnavailableError,
} from "../utils/yt-dlp.js";
import type Autoplay from "./autoplay.js";
import { cacheTranscode } from "./cache-transcode.js";
import type FileCacheProvider from "./file-cache.js";
import type ListeningSession from "./listening-session.js";

export enum MediaSource {
  Youtube,
  HLS,
  SoundCloud,
}

export interface QueuedPlaylist {
  title: string;
  source: string;
}

export interface SongMetadata {
  title: string;
  artist: string;
  url: string; // For YT, it's the video ID (not the full URI)
  length: number;
  offset: number;
  playlist: QueuedPlaylist | null;
  isLive: boolean;
  thumbnailUrl: string | null;
  source: MediaSource;
}
export interface QueuedSong extends SongMetadata {
  addedInChannelId: Snowflake;
  requestedBy: string;
  publicFallback?: true;
}

export enum STATUS {
  PLAYING,
  PAUSED,
  IDLE,
}

export interface PlayerEvents {
  statusChange: (oldStatus: STATUS, newStatus: STATUS) => void;
}

export const DEFAULT_VOLUME = 100;

// How many similar tracks to enqueue each time autoplay refills an empty queue.
const AUTOPLAY_BATCH = 10;

// Buffer a small cushion of transcoded audio before starting playback so a
// brief source/network stall at the start of a track doesn't cause a dropout.
// Capped by PREBUFFER_MAX_WAIT_MS so a slow or dead source can't hang playback.
function isForbiddenStartup(error: unknown): boolean {
  return (
    error instanceof Error &&
    /(?:server returned|HTTP error)\s+403\b/i.test(error.message)
  );
}

const PREBUFFER_BYTES = 128 * 1024;
const PREBUFFER_MAX_WAIT_MS = 8_000;

// ffmpeg input flags that keep an HTTP(S) source alive on a flaky link:
// reconnect on drops, stalls, and transient HTTP errors, and time out a
// silently stalled socket (value in microseconds) so playback recovers instead
// of hanging until the player starves and skips the track.
const STREAM_RECONNECT_OPTIONS = [
  "-reconnect",
  "1",
  "-reconnect_streamed",
  "1",
  "-reconnect_on_network_error",
  "1",
  "-reconnect_on_http_error",
  "4xx,5xx",
  "-reconnect_delay_max",
  "5",
  "-rw_timeout",
  "30000000",
];

type FfmpegCommand = ReturnType<typeof ffmpeg>;

type MediaSourceResolvers = {
  getYouTubeMediaSource: typeof getYouTubeMediaSource;
  getSoundCloudMediaSource: typeof getSoundCloudMediaSource;
};

const PREFETCH_MAX_AGE_MS = 10 * 60_000;
type Verification = {
  challenge: YouTubeVerificationError;
  generation: number;
  receivedAt: number;
};
type PreparedMedia = YtDlpMediaSource | Verification | null;
type Preparation = {
  expiresAt: number;
  promise: Promise<PreparedMedia>;
  result?: PreparedMedia;
  fromJoin: boolean;
};
// Chapters share extractor metadata, not the chapter-specific audio cache.
// Public fallbacks must never reuse authenticated extraction results.
const preparationKey = (song: QueuedSong) =>
  `${song.source}:${song.publicFallback ? "public" : "default"}:${song.url}`;

export default class {
  public voiceConnection: VoiceConnection | null = null;
  public status = STATUS.PAUSED;
  public guildId: string;
  public loopCurrentSong = false;
  public loopCurrentQueue = false;
  // Per-session override of the guild `autoplay` setting; null follows the
  // setting. Cleared by forget(), which every real session teardown runs (stop
  // and the idle-disconnect timer), so an override never leaks into the next
  // session. leave() keeps it, because that queue is still the same session.
  public sessionAutoplay: boolean | null = null;
  private currentChannel: VoiceChannel | undefined;
  private queue: QueuedSong[] = [];
  private queuePosition = 0;
  private audioPlayer: AudioPlayer | null = null;
  private audioResource: AudioResource | null = null;
  private volume?: number;
  private defaultVolume: number = DEFAULT_VOLUME;
  private pendingVolumeRebuild = false;
  private nowPlaying: QueuedSong | null = null;
  private playPositionInterval: NodeJS.Timeout | undefined;
  private lastSongURL = "";

  private positionInSeconds = 0;
  private readonly fileCache: FileCacheProvider;
  private readonly autoplay: Autoplay | undefined;
  private readonly mediaResolvers: MediaSourceResolvers;
  private disconnectTimer: NodeJS.Timeout | null = null;

  private readonly channelToSpeakingUsers: Map<string, Set<string>> = new Map();
  private hasRegisteredVoiceActivityListener = false;
  private voiceActivityVolume: number | undefined;
  private persistenceFrozen = false;
  private playbackGeneration = 0;
  private queueEntryVersion = 0;
  private connectionGeneration = 0;
  private preparingJoin = false;
  private readonly prefetched = new Map<string, Preparation>();
  private verificationGeneration = 0;
  private verificationFailure?: {
    song: QueuedSong;
    entry: number;
    message: string;
    restartFresh: boolean;
  };
  private resumeAttempt?: {
    generation: number;
    entry: number;
    promise: Promise<void>;
  };
  private pendingConnection:
    { channelId: string; promise: Promise<void> } | undefined;
  private historyTrackId = 0;
  private historySong: QueuedSong | null = null;
  private playingMessage?: {
    updater: () => Promise<void>;
    inFlight: boolean;
    queued: boolean;
    retryOnError: boolean;
    keepAfterFinish: boolean;
    retries: number;
  };

  constructor(
    fileCache: FileCacheProvider,
    guildId: string,
    autoplay?: Autoplay,
    mediaResolvers: MediaSourceResolvers = {
      getYouTubeMediaSource,
      getSoundCloudMediaSource,
    },
    public readonly listeningSession?: ListeningSession,
    private readonly playingMessageUpdateIntervalSeconds = 5,
    private readonly findAudioFallback?: (
      song: SongMetadata,
    ) => Promise<SongMetadata | null>,
    private readonly selfDeaf = false,
  ) {
    this.fileCache = fileCache;
    this.guildId = guildId;
    this.autoplay = autoplay;
    this.mediaResolvers = mediaResolvers;
  }

  async connect(channel: VoiceChannel): Promise<void> {
    if (this.pendingConnection?.channelId === channel.id) {
      return this.pendingConnection.promise;
    }
    if (this.voiceConnection || this.pendingConnection) {
      this.disconnect();
    }

    const generation = ++this.connectionGeneration;
    const promise = this.connectWithRetries(channel, generation);
    this.pendingConnection = { channelId: channel.id, promise };
    try {
      await promise;
    } finally {
      if (this.pendingConnection?.promise === promise)
        this.pendingConnection = undefined;
    }
  }

  private async connectWithRetries(
    channel: VoiceChannel,
    generation: number,
  ): Promise<void> {
    const settings = await getGuildSettings(this.guildId);
    if (generation !== this.connectionGeneration) {
      throw new Error("Voice connection attempt was cancelled.");
    }
    this.defaultVolume = settings.defaultVolume ?? DEFAULT_VOLUME;

    const attempts = 2;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const voiceConnection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild.id,
        selfDeaf: this.selfDeaf,
        adapterCreator: channel.guild
          .voiceAdapterCreator as DiscordGatewayAdapterCreator,
      });

      this.voiceConnection = voiceConnection;
      this.currentChannel = channel;
      this.hasRegisteredVoiceActivityListener = false;
      voiceConnection.on("error", () => {
        logger.warn("player", "Discord voice connection emitted an error");
      });
      const stateTransitions = [voiceConnection.state.status];
      this.registerVoiceConnectionListeners(
        voiceConnection,
        settings,
        stateTransitions,
      );

      try {
        await entersState(voiceConnection, VoiceConnectionStatus.Ready, 30_000);
        if (
          generation !== this.connectionGeneration ||
          this.voiceConnection !== voiceConnection
        ) {
          throw new Error("Voice connection attempt was cancelled.");
        }
        this.save();
        return;
      } catch (error: unknown) {
        const { status } = voiceConnection.state;
        if (
          generation !== this.connectionGeneration ||
          this.voiceConnection !== voiceConnection
        ) {
          throw new Error("Voice connection attempt was cancelled.", {
            cause: error,
          });
        }
        // Retire ownership before destroying, so a late event cannot tear down the replacement.
        this.voiceConnection = null;
        this.currentChannel = undefined;
        this.hasRegisteredVoiceActivityListener = false;
        if (status !== VoiceConnectionStatus.Destroyed)
          voiceConnection.destroy();
        const canRetry =
          attempt < attempts &&
          (status === VoiceConnectionStatus.Connecting ||
            status === VoiceConnectionStatus.Signalling);
        if (!canRetry) {
          throw new Error(
            `Failed to connect to the voice channel (last state: ${status}, rejoin attempts: ${voiceConnection.rejoinAttempts}, recent states: ${stateTransitions.join(" -> ")}).`,
            { cause: error },
          );
        }
      }
    }
  }

  private registerVoiceConnectionListeners(
    voiceConnection: VoiceConnection,
    guildSettings: Setting,
    stateTransitions: VoiceConnectionStatus[],
  ): void {
    voiceConnection.on("stateChange", (oldState, newState) => {
      if (this.voiceConnection !== voiceConnection) {
        return;
      }
      stateTransitions.push(newState.status);
      if (stateTransitions.length > 10) {
        stateTransitions.shift();
      }
      logger.debug(
        "player",
        `voice connection state changed: ${oldState.status} -> ${newState.status}`,
      );

      if (
        newState.status === VoiceConnectionStatus.Ready &&
        !this.hasRegisteredVoiceActivityListener
      ) {
        this.registerVoiceActivityListener(guildSettings);
        this.hasRegisteredVoiceActivityListener = true;
      }
    });

    voiceConnection.on(VoiceConnectionStatus.Disconnected, () => {
      void this.onVoiceConnectionDisconnect(voiceConnection);
    });
  }

  // Map a position within the logical track to ffmpeg seek/to bounds, honoring a
  // chapter `offset`. Shared by fresh starts (position 0) and seeks.
  private trackBounds(
    song: QueuedSong,
    position: number,
  ): { seek: number; to: number } {
    return {
      seek: song.offset + position,
      to: song.offset + song.length,
    };
  }

  disconnect(reason: "disconnected" | "stopped" = "disconnected"): void {
    this.playbackGeneration++;
    this.connectionGeneration++;
    this.pendingConnection = undefined;
    this.preparingJoin = false;
    this.prefetched.clear();
    if (this.voiceConnection) {
      if (this.status === STATUS.PLAYING) {
        this.pause();
      }

      this.loopCurrentSong = false;
      if (this.voiceConnection.state.status !== VoiceConnectionStatus.Destroyed)
        this.voiceConnection.destroy();
      this.audioPlayer?.stop(true);

      this.voiceConnection = null;
      this.audioPlayer = null;
      this.audioResource = null;
      this.currentChannel = undefined;
      this.channelToSpeakingUsers.clear();
      this.voiceActivityVolume = undefined;
      this.hasRegisteredVoiceActivityListener = false;
    }
    this.listeningSession?.finish(reason);
    this.historySong = null;
    this.refreshPlayingMessage();
  }

  setPlayingMessageUpdater(
    updater: () => Promise<void>,
    _messageId?: string,
    { keepAfterFinish = false, retryOnError = false } = {},
  ): void {
    this.playingMessage = {
      updater,
      inFlight: false,
      queued: false,
      retryOnError,
      keepAfterFinish,
      retries: 0,
    };
  }

  refreshPlayingMessage(): void {
    const message = this.playingMessage;
    if (!message) return;
    if (message.inFlight) {
      message.queued = true;
      return;
    }
    message.inFlight = true;
    void message
      .updater()
      .then(
        () => {
          message.retries = 0;
        },
        (error: unknown) => {
          logger.warn("player", "could not update the session message", error);
          if (message.retryOnError && message.retries++ < 3) {
            setTimeout(() => {
              if (this.playingMessage === message) this.refreshPlayingMessage();
            }, 2_000).unref();
          }
        },
      )
      .finally(() => {
        message.inFlight = false;
        if (this.playingMessage === message && message.queued) {
          message.queued = false;
          this.refreshPlayingMessage();
        } else if (
          this.playingMessage === message &&
          !message.keepAfterFinish &&
          this.status === STATUS.IDLE
        ) {
          delete this.playingMessage;
        }
      });
  }

  async seek(
    positionSeconds: number,
    { preservePausedState = false } = {},
  ): Promise<void> {
    return this.seekWithGeneration(
      positionSeconds,
      preservePausedState,
      ++this.playbackGeneration,
    );
  }

  private async seekWithGeneration(
    positionSeconds: number,
    preservePausedState: boolean,
    generation: number,
    requestedAt?: number,
  ): Promise<void> {
    const entry = this.queueEntryVersion;
    const stayPaused = preservePausedState && this.status === STATUS.PAUSED;
    this.status = STATUS.PAUSED;

    const voiceConnection = await this.awaitPlaybackConnection(generation);
    if (!voiceConnection || this.queueEntryVersion !== entry) {
      return;
    }

    const currentSong = this.getCurrent();

    if (!currentSong) {
      throw new Error("No song currently playing");
    }

    if (positionSeconds > currentSong.length) {
      throw new Error("Seek position is outside the range of the song.");
    }

    const { seek, to } = this.trackBounds(currentSong, positionSeconds);
    const owns = () =>
      this.ownsPlayback(generation, voiceConnection, currentSong, entry);
    let stream: Readable | null;
    try {
      stream = await this.getStream(
        currentSong,
        { seek, to },
        owns,
        requestedAt,
      );
    } catch (error) {
      if (!owns()) return;
      if (error instanceof YouTubeVerificationError) {
        this.pauseForVerification(currentSong, error);
      } else {
        delete this.verificationFailure;
        this.refreshPlayingMessage();
      }
      throw error;
    }
    if (!stream) {
      return;
    }
    const inlineVolume = await this.shouldInlineVolume();
    if (!owns()) {
      stream.destroy();
      return;
    }
    this.audioPlayer = createAudioPlayer({
      behaviors: {
        // Needs to be somewhat high for livestreams
        maxMissedFrames: 50,
      },
    });
    voiceConnection.subscribe(this.audioPlayer);
    this.attachListeners();
    this.playAudioPlayerResource(this.createAudioStream(stream, inlineVolume));
    this.positionInSeconds = positionSeconds;
    delete this.verificationFailure;
    if (stayPaused) {
      this.audioPlayer.pause(true);
      this.stopTrackingPosition();
    } else {
      this.startTrackingPosition(positionSeconds);
    }
    this.status = stayPaused ? STATUS.PAUSED : STATUS.PLAYING;
    this.nowPlaying = currentSong;
    this.save();
    this.refreshPlayingMessage();
  }

  async replay(): Promise<void> {
    this.listeningSession?.endTrack("skipped");
    this.historySong = null;
    await this.seek(0);
  }

  async forwardSeek(positionSeconds: number): Promise<void> {
    return this.seek(this.positionInSeconds + positionSeconds);
  }

  getPosition(): number {
    return this.positionInSeconds;
  }

  get playbackNotice(): string | undefined {
    const notice = this.verificationFailure;
    return notice &&
      this.status === STATUS.PAUSED &&
      notice.entry === this.queueEntryVersion &&
      notice.song === this.getCurrent()
      ? notice.message
      : undefined;
  }

  async play({
    resume = false,
    requestedAt = performance.now(),
  } = {}): Promise<void> {
    if (resume && this.status === STATUS.PLAYING) return;
    const pending = this.resumeAttempt;
    if (
      resume &&
      pending?.generation === this.playbackGeneration &&
      pending.entry === this.queueEntryVersion
    )
      return pending.promise;
    const generation = ++this.playbackGeneration;
    const promise = this.playWithGeneration(
      generation,
      resume ? requestedAt : undefined,
    );
    if (resume)
      this.resumeAttempt = {
        generation,
        entry: this.queueEntryVersion,
        promise,
      };
    try {
      await promise;
    } finally {
      if (this.resumeAttempt?.generation === generation)
        delete this.resumeAttempt;
      if (this.playbackGeneration === generation) this.refreshPlayingMessage();
    }
  }

  private async playWithGeneration(
    generation: number,
    requestedAt?: number,
  ): Promise<void> {
    const entry = this.queueEntryVersion;
    const voiceConnection = await this.awaitPlaybackConnection(generation);
    if (!voiceConnection || this.queueEntryVersion !== entry) {
      return;
    }

    const currentSong = this.getCurrent();

    if (!currentSong) {
      throw new Error("Queue empty.");
    }

    // Cancel any pending idle disconnection
    if (this.disconnectTimer) {
      clearInterval(this.disconnectTimer);
      this.disconnectTimer = null;
    }

    // A failed fresh start still needs normal unavailability/fallback handling
    // when the listener resumes; a failed seek resumes at the saved position.
    const freshRetry =
      this.verificationFailure?.restartFresh &&
      this.playbackNotice !== undefined;
    if (
      !freshRetry &&
      this.status === STATUS.PAUSED &&
      currentSong === this.nowPlaying
    ) {
      if (this.audioPlayer && !this.pendingVolumeRebuild) {
        this.audioPlayer.unpause();
        this.status = STATUS.PLAYING;
        this.startTrackingPosition();
        this.save();
        this.refreshPlayingMessage();
        return;
      }

      // Disconnected, or volume mode changed while paused: recreate the stream
      if (!currentSong.isLive) {
        return this.seekWithGeneration(
          this.getPosition(),
          false,
          generation,
          requestedAt,
        );
      }
    }

    await this.startFreshStream(
      voiceConnection,
      currentSong,
      generation,
      true,
      requestedAt,
    );
  }

  private ownsPlayback(
    generation: number,
    connection: VoiceConnection,
    song: QueuedSong,
    entry = this.queueEntryVersion,
  ): boolean {
    return (
      generation === this.playbackGeneration &&
      entry === this.queueEntryVersion &&
      connection === this.voiceConnection &&
      song === this.getCurrent()
    );
  }

  private async startFreshStream(
    voiceConnection: VoiceConnection,
    currentSong: QueuedSong,
    generation: number,
    recover = true,
    requestedAt?: number,
  ): Promise<void> {
    const entry = this.queueEntryVersion;
    const owns = () =>
      this.ownsPlayback(generation, voiceConnection, currentSong, entry);
    try {
      const { seek, to } = this.trackBounds(currentSong, 0);
      const stream = await this.getStream(
        currentSong,
        { seek, to },
        owns,
        requestedAt,
      );
      if (!stream) {
        return;
      }
      const inlineVolume = await this.shouldInlineVolume();
      if (!owns()) {
        stream.destroy();
        return;
      }
      this.audioPlayer = createAudioPlayer({
        behaviors: {
          // Needs to be somewhat high for livestreams
          maxMissedFrames: 50,
        },
      });
      voiceConnection.subscribe(this.audioPlayer);
      this.attachListeners();
      this.playAudioPlayerResource(
        this.createAudioStream(stream, inlineVolume),
      );

      this.status = STATUS.PLAYING;
      this.nowPlaying = currentSong;

      logger.info(
        "player",
        `now playing "${currentSong.title}" [${this.queuePosition + 1}/${this.queue.length}]`,
      );

      if (currentSong.url === this.lastSongURL) {
        this.startTrackingPosition();
      } else {
        // Reset position counter
        this.startTrackingPosition(0);
        this.lastSongURL = currentSong.url;
      }
      this.save();
    } catch (error: unknown) {
      if (!owns()) {
        return;
      }

      if (!recover) throw error;
      if (error instanceof YouTubeVerificationError) {
        this.pauseForVerification(currentSong, error, true);
        throw error;
      }
      delete this.verificationFailure;
      if (
        error instanceof YtDlpMediaUnavailableError &&
        error.reason === "age-restricted" &&
        !currentSong.publicFallback &&
        (await this.tryPublicAudioFallback(
          currentSong,
          voiceConnection,
          generation,
          owns,
          requestedAt,
        ))
      ) {
        return;
      }
      if (!owns()) return;
      const reason = safeErrorDetail(error);

      // A single unplayable track shouldn't halt the queue or surface to the
      // caller as a command error. If a later track exists, skip to it and treat
      // the failure as recovered; otherwise stop and surface the error.
      if (this.getQueue().length === 0) {
        logger.error(
          "player",
          `"${currentSong.title}" failed to start and the queue is empty: ${reason}`,
        );
        await this.finishQueue();
        throw error;
      }

      logger.warn(
        "player",
        `"${currentSong.title}" failed to start, skipping to next track: ${reason}`,
      );
      try {
        await this.forward(1, { automatic: true });
      } finally {
        this.refreshPlayingMessage();
      }
    }
  }

  private async tryPublicAudioFallback(
    original: QueuedSong,
    connection: VoiceConnection,
    generation: number,
    owns: () => boolean,
    requestedAt?: number,
  ): Promise<boolean> {
    if (
      !this.findAudioFallback ||
      original.isLive ||
      original.source !== MediaSource.Youtube
    ) {
      return false;
    }

    try {
      const alternative = await this.findAudioFallback(original);
      if (
        !owns() ||
        !alternative ||
        alternative.source !== MediaSource.Youtube ||
        alternative.isLive ||
        alternative.url === original.url
      )
        return false;

      const position = this.queuePosition;
      const replacement: QueuedSong = {
        ...alternative,
        playlist: original.playlist,
        addedInChannelId: original.addedInChannelId,
        requestedBy: original.requestedBy,
        publicFallback: true,
      };
      this.queue[position] = replacement;
      try {
        // The original media is still restricted. Fetch only the separate
        // public recording, without account cookies or local yt-dlp config.
        await this.startFreshStream(
          connection,
          replacement,
          generation,
          false,
          requestedAt,
        );
        return true;
      } catch (error) {
        if (this.ownsPlayback(generation, connection, replacement)) {
          this.queue[position] = original;
          if (error instanceof YouTubeVerificationError) {
            this.pauseForVerification(original, error, true);
            throw error;
          }
        }
        return false;
      }
    } catch (error) {
      if (error instanceof YouTubeVerificationError) throw error;
      return false;
    }
  }

  private pauseForVerification(
    song: QueuedSong,
    error: YouTubeVerificationError,
    restartFresh = false,
  ): void {
    this.verificationFailure = {
      song,
      entry: this.queueEntryVersion,
      message: error.message,
      restartFresh,
    };
    if (restartFresh) this.positionInSeconds = 0;
    this.status = STATUS.PAUSED;
    this.stopTrackingPosition();
    this.audioPlayer?.removeAllListeners(AudioPlayerStatus.Idle);
    this.audioPlayer?.stop(true);
    this.audioPlayer = null;
    this.audioResource = null;
    this.nowPlaying = song;
    const voiceChannelId =
      this.voiceConnection?.joinConfig?.channelId ?? this.currentChannel?.id;
    if (voiceChannelId)
      this.listeningSession?.prepare(voiceChannelId, song.addedInChannelId);
    this.save();
    this.refreshPlayingMessage();
  }

  pause(): void {
    if (this.status !== STATUS.PLAYING) {
      throw new Error("Not currently playing.");
    }

    this.status = STATUS.PAUSED;

    if (this.audioPlayer) {
      this.audioPlayer.pause();
    }

    this.stopTrackingPosition();
    this.save();
    this.refreshPlayingMessage();
  }

  async forward(skip: number, { automatic = false } = {}): Promise<void> {
    const previousPosition = this.queuePosition;
    const previousPositionInSeconds = this.positionInSeconds;
    const previousStatus = this.status;
    const previousSong = this.getCurrent();
    const previousEntry = this.queueEntryVersion;
    this.manualForward(skip);
    const destinationEntry = this.queueEntryVersion;

    // Advancing to a queued track (or an autoplay refill) always resumes
    // playback, so /skip and the add-and-skip path start the next song even
    // from a paused player instead of staying paused.
    if (this.getCurrent() || (await this.tryAutoplay())) {
      try {
        await this.play();
      } catch (error: unknown) {
        // Starting the new track failed. If play()'s own recovery finalized the
        // queue during this attempt (a non-IDLE player became IDLE, e.g. an
        // unplayable last track), keep that end state. Otherwise the previous
        // track is still current — the connection wasn't ready, so its audio
        // never stopped — so restore the pre-skip position and playback state.
        const finalizedDuringAttempt =
          previousStatus !== STATUS.IDLE && this.status === STATUS.IDLE;
        const challenged = error instanceof YouTubeVerificationError;
        // A natural completion or failed-track skip has no old stream to
        // restore. Keep the challenged destination paused at its beginning.
        if (
          !finalizedDuringAttempt &&
          this.queueEntryVersion === destinationEntry &&
          !(automatic && challenged)
        ) {
          this.queuePosition = previousPosition;
          this.queueEntryVersion = previousEntry;
          this.status = challenged ? STATUS.PAUSED : previousStatus;
          if (challenged) {
            this.nowPlaying = previousSong;
            this.positionInSeconds = previousPositionInSeconds;
          } else if (previousStatus === STATUS.PLAYING) {
            this.startTrackingPosition(previousPositionInSeconds);
          } else {
            this.positionInSeconds = previousPositionInSeconds;
          }
          this.save();
        }
        this.refreshPlayingMessage();
        throw error;
      }
      return;
    }

    // Queue genuinely ran out.
    await this.finishQueue();
  }

  registerVoiceActivityListener(guildSettings: Setting) {
    const {
      turnDownVolumeWhenPeopleSpeak,
      turnDownVolumeWhenPeopleSpeakTarget,
    } = guildSettings;
    const { voiceConnection, currentChannel } = this;
    if (
      this.selfDeaf ||
      !turnDownVolumeWhenPeopleSpeak ||
      !voiceConnection ||
      !currentChannel
    ) {
      return;
    }

    const ownsVoiceActivity = () =>
      this.voiceConnection === voiceConnection &&
      this.currentChannel === currentChannel;
    voiceConnection.receiver.speaking.on("start", (userId: string) => {
      if (!ownsVoiceActivity()) {
        return;
      }

      const member = currentChannel.members.get(userId);
      const channelId = currentChannel.id;

      if (member) {
        if (!this.channelToSpeakingUsers.has(channelId)) {
          this.channelToSpeakingUsers.set(channelId, new Set());
        }

        this.channelToSpeakingUsers.get(channelId)?.add(member.id);
      }

      this.suppressVoiceWhenPeopleAreSpeaking(
        turnDownVolumeWhenPeopleSpeakTarget,
      );
    });

    voiceConnection.receiver.speaking.on("end", (userId: string) => {
      if (!ownsVoiceActivity()) return;
      this.channelToSpeakingUsers.get(currentChannel.id)?.delete(userId);

      this.suppressVoiceWhenPeopleAreSpeaking(
        turnDownVolumeWhenPeopleSpeakTarget,
      );
    });
  }

  suppressVoiceWhenPeopleAreSpeaking(
    turnDownVolumeWhenPeopleSpeakTarget: number,
  ): void {
    if (!this.currentChannel) {
      return;
    }

    const speakingUsers = this.channelToSpeakingUsers.get(
      this.currentChannel.id,
    );
    this.voiceActivityVolume = speakingUsers?.size
      ? turnDownVolumeWhenPeopleSpeakTarget
      : undefined;
    this.setAudioPlayerVolume();
  }

  canGoForward(skip: number) {
    return this.queuePosition + skip - 1 < this.queue.length;
  }

  manualForward(skip: number): void {
    if (this.canGoForward(skip)) {
      const from = this.queuePosition;
      this.queuePosition += skip;
      this.queueEntryVersion++;
      this.positionInSeconds = 0;
      this.stopTrackingPosition();
      logger.debug(
        "player",
        `queue position ${from} -> ${this.queuePosition} (forward ${skip})`,
      );
      this.save();
    } else {
      throw new NoNextTrackError();
    }
  }

  canGoBack() {
    return this.queuePosition - 1 >= 0;
  }

  async back(): Promise<void> {
    if (this.canGoBack()) {
      const from = this.queuePosition;
      this.queuePosition--;
      this.queueEntryVersion++;
      this.positionInSeconds = 0;
      this.stopTrackingPosition();
      logger.debug(
        "player",
        `queue position ${from} -> ${this.queuePosition} (back)`,
      );
      this.save();

      if (this.status !== STATUS.PAUSED) {
        await this.play();
      }
    } else {
      throw new Error("No songs in queue to go back to.");
    }
  }

  getCurrentQueueEntryId(): number | null {
    return this.getCurrent() ? this.queueEntryVersion : null;
  }

  getCurrent(): QueuedSong | null {
    return this.queue[this.queuePosition] ?? null;
  }

  /**
   * Returns queue, not including the current song.
   * @returns {QueuedSong[]}
   */
  getQueue(): QueuedSong[] {
    return this.queue.slice(this.queuePosition + 1);
  }

  add(
    song: QueuedSong,
    { immediate = false, immediatePlaylist = false } = {},
  ): void {
    const oldCurrent = this.getCurrent();
    if ((song.playlist && !immediatePlaylist) || !immediate) {
      // Add to end of queue
      this.queue.push(song);
    } else {
      // Add as the next song to be played
      const insertAt = this.queuePosition + 1;
      this.queue = [
        ...this.queue.slice(0, insertAt),
        song,
        ...this.queue.slice(insertAt),
      ];
    }
    if (this.getCurrent() !== oldCurrent) this.queueEntryVersion++;
    this.save();
    this.refreshPlayingMessage();
  }

  shuffle(): void {
    const historyAndCurrent = this.queue.slice(0, this.queuePosition + 1);
    const shuffledSongs = shuffle(
      uniqueSongs(this.getQueue(), historyAndCurrent),
    );

    this.queue = [...historyAndCurrent, ...shuffledSongs];
    this.save();
    this.refreshPlayingMessage();
  }

  clear(): void {
    const newQueue = [];

    // Don't clear curently playing song
    const current = this.getCurrent();

    if (current) {
      newQueue.push(current);
    }

    this.queuePosition = 0;
    this.queue = newQueue;
    this.save();
  }

  removeFromQueue(index: number, amount = 1): void {
    const previous = this.getCurrent();
    this.queue.splice(this.queuePosition + index, amount);
    if (this.getCurrent() !== previous) this.queueEntryVersion++;
    this.save();
    this.refreshPlayingMessage();
  }

  removeCurrent(): void {
    this.listeningSession?.endTrack("skipped");
    this.queueEntryVersion++;
    this.queue = [
      ...this.queue.slice(0, this.queuePosition),
      ...this.queue.slice(this.queuePosition + 1),
    ];
    this.save();
  }

  queueSize(): number {
    return this.getQueue().length;
  }

  isQueueEmpty(): boolean {
    return this.queueSize() === 0;
  }

  stop(): void {
    this.disconnect("stopped");
    delete this.verificationFailure;
    this.queuePosition = 0;
    this.queue = [];
    this.queueEntryVersion++;
    this.forget();
  }

  move(from: number, to: number): QueuedSong {
    if (from > this.queueSize() || to > this.queueSize()) {
      throw new Error("Move index is outside the range of the queue.");
    }

    const [song] = this.queue.splice(this.queuePosition + from, 1);
    if (!song) {
      throw new Error("Move index is outside the range of the queue.");
    }

    this.queue.splice(this.queuePosition + to, 0, song);

    this.save();
    return song;
  }

  setVolume(level: number): void {
    // Level should be a number between 0 and 100 = 0% => 100%
    this.volume = level;
    this.setAudioPlayerVolume();
    this.save();
    this.reconcileVolumeMode(this.getVolume());
  }

  getVolume(): number {
    // Only use default volume if player volume is not already set (in the event of a reconnect we shouldn't reset)
    return this.voiceActivityVolume ?? this.volume ?? this.defaultVolume;
  }

  // ffmpeg already encodes Opus; with volume at 100 and ducking off we hand the
  // packets straight to Discord (inlineVolume false) instead of paying for a
  // decode/volume/re-encode per frame. The transformer is only needed when the
  // level differs from 100 or the guild ducks volume on speech.
  private async shouldInlineVolume(): Promise<boolean> {
    const { turnDownVolumeWhenPeopleSpeak } = await getGuildSettings(
      this.guildId,
    );
    return (
      (!this.selfDeaf && turnDownVolumeWhenPeopleSpeak) ||
      this.getVolume() !== 100
    );
  }

  // A pass-through resource carries no VolumeTransformer, so a non-unity gain
  // can't apply until the resource is rebuilt with inlineVolume. Rebuild in
  // place while playing; defer to the resume path when currently paused.
  private reconcileVolumeMode(level: number): void {
    const isPassthrough =
      this.audioResource !== null && !this.audioResource.volume;
    if (level === 100 || !isPassthrough) {
      return;
    }

    if (this.status === STATUS.PLAYING) {
      void this.seek(this.getPosition()).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        logger.error("player", `failed to apply volume change: ${reason}`);
      });
    } else if (this.status === STATUS.PAUSED) {
      this.pendingVolumeRebuild = true;
    }
  }

  private getCacheKey(song: QueuedSong): string {
    // Chapter splits share one video URL but cover different segments. The cache
    // stores ffmpeg's `-to`-bounded output, so keying only by URL means the first
    // chapter's truncated audio is reused for every later chapter (which then seek
    // past its end and play nothing). Include the segment bounds in the key.
    return `${song.url}:${song.offset}:${song.length}`;
  }

  private getHashForCache(url: string): string {
    return hashSync(url, { algorithm: "sha512" });
  }

  private async getStream(
    song: QueuedSong,
    options: { seek?: number | undefined; to?: number | undefined },
    owns: () => boolean,
    requestedAt?: number,
  ): Promise<Readable | null> {
    if (this.status === STATUS.PLAYING || this.status === STATUS.PAUSED) {
      // This stop() deliberately tears down the current stream so a new one can
      // take over (skip/back/seek). The old player still has the auto-advance
      // `Idle` listener attached, and stop() emits `Idle` synchronously — unless
      // we detach it first, that handler fires an extra forward(1) and skips a
      // track. The replacement player re-attaches its own via attachListeners().
      this.audioPlayer?.removeAllListeners(AudioPlayerStatus.Idle);
      this.audioPlayer?.stop(this.status === STATUS.PAUSED);
    }

    this.preparingJoin = false;
    if (song.source === MediaSource.HLS) {
      return this.createReadStream({ url: song.url, cacheKey: song.url });
    }

    const cacheKey = this.getCacheKey(song);
    const hash = this.getHashForCache(cacheKey);
    const entry = await this.fileCache.getEntryFor(hash);
    if (!owns()) {
      return null;
    }
    if (entry) {
      try {
        return await this.createReadStream({
          url: entry.path,
          cacheKey,
          ffmpegInputOptions: [
            ...(options.seek ? ["-ss", options.seek.toString()] : []),
            ...(options.to ? ["-to", options.to.toString()] : []),
          ],
        });
      } catch {
        if (!owns()) {
          return null;
        }
        await this.fileCache.invalidate(hash, entry.generation);
        logger.warn(
          "player",
          "cached audio failed; retrying the original source",
        );
      }
    }

    return this.openRemoteAudio(song, options, cacheKey, owns, requestedAt);
  }

  private async openRemoteAudio(
    song: QueuedSong,
    bounds: { seek?: number | undefined; to?: number | undefined },
    cacheKey: string,
    owns: () => boolean,
    requestedAt?: number,
  ): Promise<Readable | null> {
    // The signed URL may expire between lookup and FFmpeg opening the stream.
    // Renew through the same provider, never loop on a persistent refusal.
    const delays = [0, 300, 900];
    for (const delay of delays) {
      if (delay > 0) await sleep(delay);
      if (!owns()) return null;
      const input = await this.resolveYtDlpInput(
        song,
        bounds,
        owns,
        requestedAt,
      );
      if (!input || !owns()) return null;
      const { ffmpegInput, ffmpegInputOptions, shouldCacheVideo, availableAt } =
        input;
      if (availableAt !== undefined) {
        const wait = availableAt * 1000 + 1000 - Date.now();
        if (wait > 60_000) throw new Error("The media is not available yet.");
        if (wait > 0 && owns()) await sleep(wait);
      }
      if (!owns()) return null;

      try {
        return await this.createReadStream({
          url: ffmpegInput,
          cacheKey,
          ffmpegInputOptions,
          cache: shouldCacheVideo,
        });
      } catch (error: unknown) {
        if (!owns()) return null;
        if (delay === delays.at(-1) || !isForbiddenStartup(error)) {
          throw error;
        }
      }
    }
    return null;
  }

  private async resolveYtDlpInput(
    song: QueuedSong,
    options: { seek?: number | undefined; to?: number | undefined },
    owns: () => boolean,
    requestedAt?: number,
  ): Promise<{
    ffmpegInput: string;
    ffmpegInputOptions: string[];
    shouldCacheVideo: boolean;
    availableAt: number | undefined;
  } | null> {
    const ffmpegInputOptions: string[] = [];
    const mediaSource = await this.takePreparedMedia(song, owns, requestedAt);
    // A stale owner cannot continue to open a stream.
    if (!mediaSource) return null;
    const ffmpegInput = mediaSource.url;
    const shouldCacheVideo =
      !mediaSource.isLive && song.length < 30 * 60 && !options.seek;

    ffmpegInputOptions.push(...STREAM_RECONNECT_OPTIONS);
    ffmpegInputOptions.push(
      ...this.buildFfmpegHeaderOptions(mediaSource.headers),
    );

    if (options.seek) {
      ffmpegInputOptions.push("-ss", options.seek.toString());
    }

    if (options.to) {
      ffmpegInputOptions.push("-to", options.to.toString());
    }

    return {
      ffmpegInput,
      ffmpegInputOptions,
      shouldCacheVideo,
      availableAt: mediaSource.availableAt,
    };
  }

  private resolveMediaSource(song: QueuedSong) {
    return song.source === MediaSource.SoundCloud
      ? this.mediaResolvers.getSoundCloudMediaSource(song.url)
      : song.publicFallback
        ? this.mediaResolvers.getYouTubeMediaSource(song.url, {
            useCookies: false,
          })
        : this.mediaResolvers.getYouTubeMediaSource(song.url);
  }

  private verificationResult(
    challenge: YouTubeVerificationError,
  ): Verification {
    return {
      challenge,
      generation: this.verificationGeneration,
      receivedAt: performance.now(),
    };
  }

  private rememberPreparation(
    song: QueuedSong,
    promise: Promise<PreparedMedia>,
    fromJoin = false,
  ): Preparation {
    const pending: Preparation = {
      expiresAt: Date.now() + PREFETCH_MAX_AGE_MS,
      promise,
      fromJoin,
    };
    this.prefetched.set(preparationKey(song), pending);
    void promise.then((result) => {
      pending.result = result;
      if (result && "challenge" in result)
        pending.expiresAt = Date.now() + PREFETCH_MAX_AGE_MS;
    });
    return pending;
  }

  private async fetchMediaSource(
    song: QueuedSong,
    owns: () => boolean,
    requestedAt?: number,
  ): Promise<YtDlpMediaSource> {
    const source = await this.resolveMediaSource(song).catch(
      (error: unknown) => {
        if (owns() && error instanceof YouTubeVerificationError) {
          this.rememberPreparation(
            song,
            Promise.resolve(this.verificationResult(error)),
          );
        } else if (owns() && error instanceof YtDlpMediaUnavailableError) {
          this.prefetched.delete(preparationKey(song));
        }
        throw error;
      },
    );
    // Only a fresh, successful explicit YouTube retry retires prior challenges.
    if (
      owns() &&
      requestedAt !== undefined &&
      song.source === MediaSource.Youtube
    )
      this.verificationGeneration++;
    return source;
  }

  private async takePreparedMedia(
    song: QueuedSong,
    owns: () => boolean,
    requestedAt?: number,
  ): Promise<YtDlpMediaSource | null> {
    const key = preparationKey(song);
    const pending = this.prefetched.get(key);
    if (!pending) return this.fetchMediaSource(song, owns, requestedAt);
    const result = await pending.promise;
    if (!owns() || this.prefetched.get(key) !== pending) return null;
    const fresh = pending.expiresAt > Date.now();
    if (
      fresh &&
      result &&
      "challenge" in result &&
      result.generation === this.verificationGeneration
    ) {
      // A button click from before the rejection cannot retry it after an
      // acknowledgement or another queued command completes.
      if (requestedAt !== undefined && result.receivedAt < requestedAt) {
        return this.fetchMediaSource(song, owns, requestedAt);
      }
      throw result.challenge;
    }
    this.prefetched.delete(key);
    return fresh && result && !("challenge" in result)
      ? result
      : this.fetchMediaSource(song, owns, requestedAt);
  }

  prepareAudio(song: QueuedSong): void {
    if (song.isLive || song.source === MediaSource.HLS || this.preparingJoin)
      return;
    this.preparingJoin = true;
    void this.prefetchAudio(song, () => true, true);
  }

  private async prefetchNextSongIfDue(): Promise<void> {
    const current = this.getCurrent();
    const next = this.getQueue()[0];
    if (
      !current ||
      !next ||
      this.loopCurrentSong ||
      current.isLive ||
      current.source === MediaSource.HLS ||
      !(current.length > 0) ||
      current.length - this.positionInSeconds > 60
    )
      return;

    for (const [key, value] of this.prefetched) {
      const obsolete =
        value.result &&
        "challenge" in value.result &&
        value.result.generation !== this.verificationGeneration;
      if (
        value.expiresAt <= Date.now() ||
        (value.fromJoin && value.result === null) ||
        obsolete
      )
        this.prefetched.delete(key);
    }

    await this.prefetchAudio(next, () => this.getQueue()[0] === next);
  }

  private async prefetchAudio(
    song: QueuedSong,
    stillRelevant: () => boolean,
    fromJoin = false,
  ): Promise<void> {
    const key = preparationKey(song);
    if (
      song.isLive ||
      song.source === MediaSource.HLS ||
      this.prefetched.has(key)
    )
      return;
    const promise: Promise<PreparedMedia> = Promise.resolve()
      .then(async (): Promise<PreparedMedia> => {
        if (
          await this.fileCache.getEntryFor(
            this.getHashForCache(this.getCacheKey(song)),
          )
        )
          return null;
        if (!stillRelevant() || this.prefetched.get(key)?.promise !== promise)
          return null;
        return this.resolveMediaSource(song);
      })
      .catch((error: unknown): PreparedMedia =>
        error instanceof YouTubeVerificationError
          ? this.verificationResult(error)
          : null,
      );
    this.rememberPreparation(song, promise, fromJoin);
    await promise;
  }

  private startTrackingPosition(initialPosition?: number): void {
    delete this.verificationFailure;
    if (initialPosition !== undefined) {
      this.positionInSeconds = initialPosition;
    }

    if (this.playPositionInterval) {
      clearInterval(this.playPositionInterval);
    }

    this.playPositionInterval = setInterval(() => {
      this.positionInSeconds++;
      if (this.positionInSeconds % 5 === 0) void this.prefetchNextSongIfDue();
      if (
        this.positionInSeconds % this.playingMessageUpdateIntervalSeconds ===
        0
      )
        this.refreshPlayingMessage();
      // Persist position periodically so a crash mid-track resumes close to
      // where it left off (a graceful shutdown flushes the exact position).
      if (this.positionInSeconds % 15 === 0) {
        this.save();
      }
    }, 1000);
  }

  private stopTrackingPosition(): void {
    if (this.playPositionInterval) {
      clearInterval(this.playPositionInterval);
    }
  }

  private attachListeners(): void {
    if (!this.voiceConnection) {
      return;
    }

    if (!this.audioPlayer) {
      return;
    }

    const { audioPlayer, voiceConnection } = this;
    const song = this.getCurrent();
    const voiceChannelId =
      this.currentChannel?.id ?? voiceConnection.joinConfig?.channelId;
    if (song && voiceChannelId && this.listeningSession) {
      this.listeningSession.prepare(voiceChannelId, song.addedInChannelId);
      audioPlayer.on(AudioPlayerStatus.Playing, (_old, next) => {
        if (
          this.audioPlayer !== audioPlayer ||
          this.voiceConnection !== voiceConnection ||
          this.getCurrent() !== song ||
          next.resource !== this.audioResource
        )
          return;

        if (this.historySong !== song) {
          this.listeningSession?.endTrack("skipped");
          this.historySong = song;
          this.historyTrackId++;
        }
        this.listeningSession?.startTrack(
          song,
          voiceChannelId,
          this.historyTrackId,
        );
        this.refreshPlayingMessage();
      });
    }
    audioPlayer.on("error", () => {
      if (
        this.audioPlayer === audioPlayer &&
        this.voiceConnection === voiceConnection
      ) {
        this.listeningSession?.endTrack("interrupted");
      }
    });
    audioPlayer.on(AudioPlayerStatus.Idle, (oldState, newState) => {
      if (
        this.audioPlayer !== audioPlayer ||
        this.voiceConnection !== voiceConnection
      )
        return;
      return this.onAudioPlayerIdle(oldState, newState).catch(
        (error: unknown) => {
          logger.warn("player", "could not advance playback", error);
        },
      );
    });
  }

  private async onVoiceConnectionDisconnect(
    connection: VoiceConnection,
  ): Promise<void> {
    const isCurrentDisconnect = () =>
      this.voiceConnection === connection &&
      connection.state.status === VoiceConnectionStatus.Disconnected;

    if (
      this.voiceConnection !== connection ||
      connection.state.status !== VoiceConnectionStatus.Disconnected
    ) {
      return;
    }

    const disconnectedState = connection.state;
    if (
      disconnectedState.reason ===
        VoiceConnectionDisconnectReason.WebSocketClose &&
      disconnectedState.closeCode === 4014
    ) {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        ]);
      } catch {
        if (isCurrentDisconnect()) {
          this.disconnect();
        }
      }
      return;
    }

    if (connection.rejoinAttempts < 5) {
      await sleep((connection.rejoinAttempts + 1) * 5_000);

      if (!isCurrentDisconnect() || connection.rejoin()) {
        return;
      }
    }

    if (isCurrentDisconnect()) {
      this.disconnect();
    }
  }

  private async awaitPlaybackConnection(
    generation: number,
  ): Promise<VoiceConnection | null> {
    try {
      const connection = await this.ensureVoiceConnectionReady();
      return generation === this.playbackGeneration ? connection : null;
    } catch (error: unknown) {
      if (generation !== this.playbackGeneration) return null;
      throw error;
    }
  }

  async ensureVoiceConnectionReady({
    disconnectOnTimeout = false,
  } = {}): Promise<VoiceConnection> {
    const connection = this.voiceConnection;
    if (connection === null) {
      throw new Error("Not connected to a voice channel.");
    }

    try {
      await this.waitForVoiceConnectionReady(connection);
    } catch (error: unknown) {
      if (disconnectOnTimeout && this.voiceConnection === connection)
        this.leave();
      throw error;
    }
    if (this.voiceConnection !== connection) {
      throw new Error(
        "Voice connection changed while waiting for it to become ready.",
      );
    }
    return connection;
  }

  private async waitForVoiceConnectionReady(
    voiceConnection: VoiceConnection,
  ): Promise<void> {
    await entersState(voiceConnection, VoiceConnectionStatus.Ready, 60_000);
  }

  private async onAudioPlayerIdle(
    _oldState: AudioPlayerState,
    newState: AudioPlayerState,
  ): Promise<void> {
    if (
      newState.status === AudioPlayerStatus.Idle &&
      this.status === STATUS.PLAYING
    ) {
      this.listeningSession?.endTrack("completed");
      this.historySong = null;
    }
    // Automatically advance queued song at end
    if (
      this.loopCurrentSong &&
      newState.status === AudioPlayerStatus.Idle &&
      this.status === STATUS.PLAYING
    ) {
      this.stopTrackingPosition();
      this.positionInSeconds = 0;
      await this.seek(0);
      return;
    }

    // Automatically re-add current song to queue
    if (
      this.loopCurrentQueue &&
      newState.status === AudioPlayerStatus.Idle &&
      this.status === STATUS.PLAYING
    ) {
      const currentSong = this.getCurrent();

      if (currentSong) {
        this.add(currentSong);
      } else {
        throw new Error("No song currently playing.");
      }
    }

    if (
      newState.status === AudioPlayerStatus.Idle &&
      this.status === STATUS.PLAYING
    ) {
      logger.debug("player", "track ended, advancing to next");
      // forward() advances to the next song, refills via autoplay, or finishes
      // the queue. Announce only when something is actually playing afterwards.
      await this.forward(1, { automatic: true });
      if (!this.getCurrent() || this.status !== STATUS.PLAYING) {
        return;
      }

      await this.announceNowPlaying();
    }
  }

  /**
   * When the queue empties, seed more music similar to the track that just
   * finished and keep playing (radio mode). Controlled per-guild by the
   * `autoplay` setting, which `sessionAutoplay` overrides for the session.
   * Returns true if playback continued, false if the caller should fall back to
   * the normal end-of-queue behavior.
   */
  private async tryAutoplay(): Promise<boolean> {
    if (!this.autoplay) {
      return false;
    }

    const enabled =
      this.sessionAutoplay ?? (await getGuildSettings(this.guildId)).autoplay;
    if (!enabled) {
      return false;
    }

    // forward() advances past the end of the queue before calling us, so the
    // seed is the track we just left (the last song in the queue).
    const seed = this.getCurrent() ?? this.queue[this.queuePosition - 1];
    if (!seed) {
      return false;
    }

    try {
      // Exclude everything already queued this session so we don't loop.
      const exclude = new Set(this.queue.map((song) => song.url));
      const related = await this.autoplay.getRelatedSongs(seed, {
        limit: AUTOPLAY_BATCH,
        exclude,
      });

      if (related.length === 0) {
        return false;
      }

      for (const song of related) {
        this.add({
          ...song,
          addedInChannelId: seed.addedInChannelId,
          requestedBy: seed.requestedBy,
        });
      }

      // The new tracks land at the current (past-the-end) position, so the
      // caller can start playback without advancing the queue further.
      logger.info(
        "player",
        `autoplay queued ${related.length} track(s) similar to "${seed.title}"`,
      );

      return true;
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn("player", `autoplay failed: ${reason}`);
      return false;
    }
  }

  /**
   * Announce the current track if the guild has `autoAnnounceNextSong` enabled.
   * Posts to the text channel where the track was requested (`/play`), falling
   * back to the voice channel's chat if that channel is gone. Shared by normal
   * queue advances and autoplay so both honor the same setting and channel.
   */
  private async announceNowPlaying(): Promise<void> {
    const settings = await getGuildSettings(this.guildId);
    if (!settings.autoAnnounceNextSong) {
      return;
    }

    const message = { embeds: [buildPlayingMessageEmbed(this)] };
    const requestedChannelId = this.getCurrent()?.addedInChannelId;
    const requestedChannel = requestedChannelId
      ? this.currentChannel?.guild.channels.cache.get(requestedChannelId)
      : undefined;

    if (requestedChannel?.isTextBased()) {
      await requestedChannel.send(message);
      return;
    }

    // Fall back to the voice channel's chat if the request channel is gone.
    await this.currentChannel?.send(message);
  }

  private async finishQueue(): Promise<void> {
    logger.info("player", "reached end of queue");
    this.playbackGeneration++;
    this.preparingJoin = false;
    this.prefetched.clear();
    this.stopTrackingPosition();
    this.listeningSession?.endTrack("completed");
    this.historySong = null;
    this.status = STATUS.IDLE;
    this.refreshPlayingMessage();
    this.audioPlayer?.stop(true);
    this.save();

    const settings = await getGuildSettings(this.guildId);

    const { secondsToWaitAfterQueueEmpties } = settings;
    if (secondsToWaitAfterQueueEmpties !== 0) {
      this.disconnectTimer = setTimeout(() => {
        // Make sure we are not accidentally playing
        // when disconnecting
        if (this.status === STATUS.IDLE) {
          this.disconnect();
          this.forget();
        }
      }, secondsToWaitAfterQueueEmpties * 1000);
    }
  }

  private buildFfmpegHeaderOptions(headers: Record<string, string>) {
    const headerLines = Object.entries(headers)
      .map(([key, value]) => `${key}: ${value}`)
      .join("\r\n");

    if (!headerLines) {
      return [];
    }

    return ["-headers", `${headerLines}\r\n`];
  }

  private async createReadStream(options: {
    url: string;
    cacheKey: string;
    ffmpegInputOptions?: string[];
    cache?: boolean;
  }): Promise<Readable> {
    const capacitor = new WriteStream();
    const stream = this.transcodeToOpus(
      options.url,
      options.ffmpegInputOptions,
    );
    if (options.cache) {
      const cacheOutput = this.fileCache.createWriteStream(
        this.getHashForCache(options.cacheKey),
      );
      cacheTranscode(capacitor.createReadStream(), cacheOutput, stream);
    }
    const ready = this.prebufferedStream(
      capacitor,
      stream,
      Boolean(options.cache),
    );
    stream.pipe(capacitor);
    return ready;
  }

  private transcodeToOpus(
    url: string,
    inputOptions: string[] | undefined,
  ): FfmpegCommand {
    return ffmpeg(url)
      .inputOptions(inputOptions ?? ["-re"])
      .noVideo()
      .audioCodec("libopus")
      .outputFormat("webm")
      .on("start", () => {
        logger.debug("player", "spawned ffmpeg");
      });
  }

  // Resolve a playable read stream once ffmpeg has buffered a cushion (see
  // monitorPrebuffer), rejecting only if ffmpeg errors before playback starts.
  private prebufferedStream(
    capacitor: WriteStream,
    stream: FfmpegCommand,
    cache: boolean,
  ): Promise<Readable> {
    const returnedStream = capacitor.createReadStream();

    return new Promise((resolve, reject) => {
      let settled = false;
      let finished = false;

      stream.on("end", () => {
        finished = true;
      });
      stream.on("error", (error) => {
        finished = true;
        if (!settled) {
          settled = true;
          reject(error);
        }
        returnedStream.destroy();
      });

      returnedStream.on("close", () => {
        if (!cache && !finished && !returnedStream.readableEnded) {
          stream.kill("SIGKILL");
        }
      });

      this.monitorPrebuffer(capacitor, (hasAudio) => {
        if (settled) return;
        settled = true;
        if (!hasAudio) {
          returnedStream.destroy();
          if (cache && !finished) stream.kill("SIGKILL");
          reject(
            new Error("FFmpeg produced no playable audio during startup."),
          );
          return;
        }
        resolve(returnedStream);
      });
    });
  }

  // Meter ffmpeg output via a throwaway read stream and call `onReady` once a
  // cushion is buffered, the input ends (short track), or the cap elapses so a
  // slow source can't stall startup.
  private monitorPrebuffer(
    capacitor: WriteStream,
    onReady: (hasAudio: boolean) => void,
  ): void {
    const monitor = capacitor.createReadStream();
    let buffered = 0;
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }

      done = true;
      clearTimeout(timer);
      monitor.destroy();
      onReady(buffered > 0);
    };
    const timer = setTimeout(finish, PREBUFFER_MAX_WAIT_MS);
    monitor.on("data", (chunk: Buffer) => {
      buffered += chunk.length;
      if (buffered >= PREBUFFER_BYTES) {
        finish();
      }
    });
    monitor.on("end", finish);
    monitor.on("error", finish);
  }

  private createAudioStream(stream: Readable, inlineVolume: boolean) {
    return createAudioResource(stream, {
      inputType: StreamType.WebmOpus,
      inlineVolume,
    });
  }

  private playAudioPlayerResource(resource: AudioResource) {
    if (this.audioPlayer !== null) {
      this.audioResource = resource;
      this.pendingVolumeRebuild = false;
      this.setAudioPlayerVolume();
      this.audioPlayer.play(this.audioResource);
    }
  }

  private setAudioPlayerVolume(level?: number) {
    // Audio resource expects a float between 0 and 1 to represent level percentage
    this.audioResource?.volume?.setVolume((level ?? this.getVolume()) / 100);
  }

  serialize(): PlayerStateSnapshot {
    return {
      guildId: this.guildId,
      voiceChannelId: this.currentChannel?.id ?? null,
      queue: this.queue,
      queuePosition: this.queuePosition,
      positionInSeconds: this.positionInSeconds,
      status: this.status,
      loopCurrentSong: this.loopCurrentSong,
      loopCurrentQueue: this.loopCurrentQueue,
      volume: this.volume ?? null,
    };
  }

  // Restore queue and position from a persisted snapshot. The current song is
  // primed as PAUSED so a later play()/seek() resumes at the saved position via
  // the reconnect path; the caller decides whether to auto-resume playback.
  restoreState(state: PlayerState): void {
    this.queueEntryVersion++;
    this.queue = state.queue;
    this.queuePosition = state.queuePosition;
    this.positionInSeconds = state.positionInSeconds;
    this.loopCurrentSong = state.loopCurrentSong;
    this.loopCurrentQueue = state.loopCurrentQueue;
    if (state.volume !== null) {
      this.volume = state.volume;
    }

    const current = this.getCurrent();
    if (current && state.status !== STATUS.IDLE) {
      this.nowPlaying = current;
      this.lastSongURL = current.url;
      this.status = STATUS.PAUSED;
    } else {
      this.status = STATUS.IDLE;
    }
  }

  // Persist the current snapshot. No-op once frozen for shutdown.
  private save(): void {
    if (this.persistenceFrozen) {
      return;
    }

    savePlayerState(this.serialize());
  }

  // Snapshot the live state (current status + exact position) and then freeze
  // persistence, so the shutdown teardown (disconnect -> pause) cannot overwrite
  // it. Called for every player right before disconnecting on shutdown.
  freezeAndSave(): void {
    if (this.persistenceFrozen) {
      return;
    }

    if (this.voiceConnection || this.queue.length > 0) {
      savePlayerState(this.serialize());
    }

    this.persistenceFrozen = true;
  }

  // Drop the persisted snapshot on an intentional stop/disconnect, so the bot
  // does not rejoin or resume after the user told it to leave.
  forget(): void {
    clearPlayerState(this.guildId);
    this.sessionAutoplay = null;
  }

  // Leave the voice channel but keep the queue, persisting it without a channel
  // so a later /play resumes it and a restart restores the queue without
  // rejoining. Used by /disconnect and the empty-channel auto-leave.
  leave(): void {
    this.disconnect();
    this.save();
  }
}
