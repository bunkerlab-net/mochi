import getYouTubeID from "get-youtube-id";
import got, { type Got } from "got";
import { inject, injectable } from "inversify";
import { parse, toSeconds } from "iso8601-duration";
import PQueue from "p-queue";
import { TYPES } from "../types.js";
import {
  ONE_HOUR_IN_SECONDS,
  ONE_MINUTE_IN_SECONDS,
} from "../utils/constants.js";
import { parseTime } from "../utils/time.js";
import {
  buildAudioFallbackQuery,
  rankAudioFallbackCandidates,
} from "../utils/youtube-audio-fallback.js";
import type Config from "./config.js";
import type KeyValueCacheProvider from "./key-value-cache.js";
import {
  MediaSource,
  type QueuedPlaylist,
  type SongMetadata,
} from "./player.js";

interface VideoDetailsResponse {
  id: string;
  contentDetails: {
    videoId: string;
    duration: string;
    contentRating?: { ytRating?: string };
    regionRestriction?: { allowed?: string[]; blocked?: string[] };
  };
  status?: {
    privacyStatus?: string;
    uploadStatus?: string;
    embeddable?: boolean;
  };
  snippet: {
    title: string;
    channelTitle: string;
    liveBroadcastContent: string;
    description: string;
    thumbnails: {
      medium: {
        url: string;
      };
    };
  };
}

interface PlaylistResponse {
  id: string;
  contentDetails: {
    itemCount: number;
  };
  snippet: {
    title: string;
  };
}

interface ChannelResponse {
  contentDetails: {
    relatedPlaylists: {
      uploads?: string;
    };
  };
}

interface PlaylistItemsResponse {
  items: PlaylistItem[];
  nextPageToken?: string;
}

interface PlaylistItem {
  id: string;
  contentDetails: {
    videoId: string;
  };
}

interface SearchResponse {
  items: SearchItem[];
}

interface SearchItem {
  id: {
    videoId: string;
  };
}

@injectable()
export default class {
  private readonly youtubeKey: string;
  private readonly cache: KeyValueCacheProvider;
  private readonly got: Got;
  private readonly videoDetailsQueue = new PQueue({ concurrency: 3 });

  constructor(
    @inject(TYPES.Config) config: Config,
    @inject(TYPES.KeyValueCache) cache: KeyValueCacheProvider,
  ) {
    this.youtubeKey = config.YOUTUBE_API_KEY;
    this.cache = cache;

    this.got = got.extend({
      prefixUrl: "https://www.googleapis.com/youtube/v3/",
      searchParams: {
        key: this.youtubeKey,
        responseType: "json",
      },
    });
  }

  async search(
    query: string,
    shouldSplitChapters: boolean,
  ): Promise<SongMetadata[]> {
    const ids = await this.searchVideoIDs(query);

    if (ids.length === 0) {
      return [];
    }

    const videos = await this.getVideosByID(ids);
    const firstVideo = ids
      .map((id) => videos.find((video) => video.id === id))
      .find(Boolean);

    return firstVideo
      ? this.getMetadataFromVideo({ video: firstVideo, shouldSplitChapters })
      : [];
  }

  async findAudioFallback(song: SongMetadata): Promise<SongMetadata | null> {
    if (song.source !== MediaSource.Youtube || song.isLive) return null;
    const query = buildAudioFallbackQuery(song);
    if (!query) return null;
    const originalId = getYouTubeID(song.url) ?? song.url;
    const ids = (await this.searchVideoIDs(query, true)).filter(
      (id) => id !== originalId,
    );
    if (!ids.length) return null;
    const videos = await this.getVideosByID(ids, true);
    const candidates = ids.flatMap((id) => {
      const video = videos.find((item) => item.id === id);
      if (
        !video ||
        video.status?.privacyStatus !== "public" ||
        video.status.uploadStatus !== "processed" ||
        video.status.embeddable !== true ||
        video.snippet.liveBroadcastContent !== "none" ||
        video.contentDetails.contentRating?.ytRating === "ytAgeRestricted" ||
        video.contentDetails.regionRestriction
      )
        return [];
      return this.getMetadataFromVideo({ video, shouldSplitChapters: false });
    });
    return rankAudioFallbackCandidates(song, candidates).at(0) ?? null;
  }

  private async searchVideoIDs(
    query: string,
    publicAudio = false,
  ): Promise<string[]> {
    const params = {
      searchParams: {
        part: "snippet",
        q: query,
        type: "video",
        maxResults: "10",
        ...(publicAudio
          ? {
              videoCategoryId: "10",
              videoEmbeddable: "true",
              safeSearch: "strict",
            }
          : {}),
      },
    };
    const { items } = await this.cache.wrap(
      () => this.got("search", params).json<SearchResponse>(),
      params,
      { expiresIn: ONE_HOUR_IN_SECONDS },
    );
    return items.map((item) => item.id.videoId).filter(Boolean);
  }

  async getVideo(
    url: string,
    shouldSplitChapters: boolean,
  ): Promise<SongMetadata[]> {
    const videoId = url.length === 11 ? url : getYouTubeID(url);

    if (!videoId) {
      throw new Error("Video could not be found.");
    }

    const result = await this.getVideosByID([videoId]);
    const video = result.at(0);

    if (!video) {
      throw new Error("Video could not be found.");
    }

    return this.getMetadataFromVideo({ video, shouldSplitChapters });
  }

  /**
   * Resolve a channel (a YouTube Music artist page is one) to its uploads
   * playlist, which holds every track the channel published. Capped at `limit`
   * because channels routinely hold thousands of uploads.
   */
  async getChannel(
    channelId: string,
    shouldSplitChapters: boolean,
    limit: number,
  ): Promise<{ songs: SongMetadata[]; truncated: boolean }> {
    const channelParams = {
      searchParams: {
        part: "contentDetails",
        id: channelId,
      },
    };

    const { items: channels } = await this.cache.wrap(
      async () =>
        this.got("channels", channelParams).json() as Promise<{
          items: ChannelResponse[];
        }>,
      channelParams,
      {
        expiresIn: ONE_HOUR_IN_SECONDS,
      },
    );

    const uploadsListId =
      channels.at(0)?.contentDetails.relatedPlaylists.uploads;

    if (!uploadsListId) {
      throw new Error("Channel could not be found.");
    }

    return this.getPlaylist(uploadsListId, shouldSplitChapters, limit);
  }

  private async fetchPlaylist(listId: string): Promise<PlaylistResponse> {
    const playlistParams = {
      searchParams: {
        part: "id, snippet, contentDetails",
        id: listId,
      },
    };

    const { items: playlists } = await this.cache.wrap(
      async () =>
        this.got("playlists", playlistParams).json() as Promise<{
          items: PlaylistResponse[];
        }>,
      playlistParams,
      {
        expiresIn: ONE_MINUTE_IN_SECONDS,
      },
    );

    const playlist = playlists.at(0);

    if (!playlist) {
      throw new Error("Playlist could not be found.");
    }

    return playlist;
  }

  /**
   * Resolve a playlist to queueable tracks. `limit` caps the tracks returned.
   * Chapter splitting turns one video into several, so the cap only holds once
   * that expansion is done; `truncated` says whether it left tracks out.
   */
  async getPlaylist(
    listId: string,
    shouldSplitChapters: boolean,
    limit?: number,
  ): Promise<{ songs: SongMetadata[]; truncated: boolean }> {
    const playlist = await this.fetchPlaylist(listId);

    const { playlistVideos, videoDetails } =
      await this.fetchPlaylistItemsAndDetails(listId, playlist, limit);

    const queuedPlaylist = {
      title: playlist.snippet.title,
      source: playlist.id,
    };

    const songs: SongMetadata[] = [];

    for (const video of playlistVideos) {
      try {
        const videoDetail = videoDetails.find(
          (i: { id: string }) => i.id === video.contentDetails.videoId,
        );
        if (!videoDetail) {
          continue;
        }

        songs.push(
          ...this.getMetadataFromVideo({
            video: videoDetail,
            queuedPlaylist,
            shouldSplitChapters,
          }),
        );
      } catch (_: unknown) {
        // Private and deleted videos are sometimes in playlists, duration of these
        // is not returned and they should not be added to the queue.
      }
    }

    // Videos the cap kept us from fetching, plus tracks trimmed after chapter
    // splitting expanded the videos we did fetch.
    const truncated =
      limit !== undefined &&
      (limit < playlist.contentDetails.itemCount || songs.length > limit);

    if (limit !== undefined && songs.length > limit) {
      songs.length = limit;
    }

    return { songs, truncated };
  }

  private async fetchPlaylistItemsAndDetails(
    listId: string,
    playlist: PlaylistResponse,
    limit?: number,
  ): Promise<{
    playlistVideos: PlaylistItem[];
    videoDetails: VideoDetailsResponse[];
  }> {
    const playlistVideos: PlaylistItem[] = [];
    const videoDetailsPromises: Array<Promise<void>> = [];
    const videoDetails: VideoDetailsResponse[] = [];

    let nextToken: string | undefined;
    const targetCount = Math.min(
      playlist.contentDetails.itemCount,
      limit ?? Number.POSITIVE_INFINITY,
    );

    while (playlistVideos.length < targetCount) {
      const { items, nextPageToken } = await this.fetchPlaylistItemsPage(
        listId,
        Math.min(50, targetCount - playlistVideos.length),
        nextToken,
      );

      nextToken = nextPageToken;

      // itemCount counts private and deleted videos that playlistItems never
      // returns, so targetCount can be unreachable. Stop as soon as a page
      // makes no progress; otherwise a missing token would have us request the
      // first page forever.
      if (items.length === 0) {
        break;
      }

      playlistVideos.push(...items);

      // Start fetching extra details about videos
      // PlaylistItem misses some details, eg. if the video is a livestream
      videoDetailsPromises.push(
        (async () => {
          const videoDetailItems = await this.getVideosByID(
            items.map((item) => item.contentDetails.videoId),
          );
          videoDetails.push(...videoDetailItems);
        })(),
      );

      if (!nextPageToken) {
        break;
      }
    }

    await Promise.all(videoDetailsPromises);

    return { playlistVideos, videoDetails };
  }

  private async fetchPlaylistItemsPage(
    listId: string,
    maxResults: number,
    pageToken: string | undefined,
  ): Promise<PlaylistItemsResponse> {
    const playlistItemsParams = {
      searchParams: {
        part: "id, contentDetails",
        playlistId: listId,
        maxResults: maxResults.toString(),
        pageToken,
      },
    };

    return this.cache.wrap(
      async () =>
        this.got(
          "playlistItems",
          playlistItemsParams,
        ).json() as Promise<PlaylistItemsResponse>,
      playlistItemsParams,
      {
        expiresIn: ONE_MINUTE_IN_SECONDS,
      },
    );
  }

  private getMetadataFromVideo({
    video,
    queuedPlaylist,
    shouldSplitChapters,
  }: {
    video: VideoDetailsResponse; // | YoutubePlaylistItem;
    queuedPlaylist?: QueuedPlaylist;
    shouldSplitChapters?: boolean;
  }): SongMetadata[] {
    const base: SongMetadata = {
      source: MediaSource.Youtube,
      title: video.snippet.title,
      artist: video.snippet.channelTitle,
      length: toSeconds(parse(video.contentDetails.duration)),
      offset: 0,
      url: video.id,
      playlist: queuedPlaylist ?? null,
      isLive: video.snippet.liveBroadcastContent === "live",
      thumbnailUrl: video.snippet.thumbnails.medium.url,
    };

    if (!shouldSplitChapters) {
      return [base];
    }

    const chapters = this.parseChaptersFromDescription(
      video.snippet.description,
      base.length,
    );

    if (!chapters) {
      return [base];
    }

    const tracks: SongMetadata[] = [];

    for (const [label, { offset, length }] of chapters) {
      tracks.push({
        ...base,
        offset,
        length,
        title: `${label} (${base.title})`,
      });
    }

    return tracks;
  }

  private parseChaptersFromDescription(
    description: string,
    videoDurationSeconds: number,
  ) {
    const chapters: Array<[string, { offset: number; length: number }]> = [];
    let foundFirstTimestamp = false;

    const foundTimestamps: Array<{ name: string; offset: number }> = [];
    for (const line of description.split("\n")) {
      const timestamps = Array.from(line.matchAll(/(?:\d+:)+\d+/g));
      const timestamp =
        timestamps.length === 1 ? timestamps[0]?.[0] : undefined;
      if (!timestamp) {
        continue;
      }

      if (!foundFirstTimestamp) {
        if (parseTime(timestamp) === 0) {
          foundFirstTimestamp = true;
        } else {
          continue;
        }
      }

      const seconds = parseTime(timestamp);
      const chapterName = line.split(timestamp)[1]?.trim() ?? "";

      foundTimestamps.push({ name: chapterName, offset: seconds });
    }

    if (
      foundTimestamps.length === 0 ||
      foundTimestamps.some(({ name, offset }, index) => {
        const previous = foundTimestamps[index - 1];
        return (
          !name ||
          !Number.isFinite(offset) ||
          offset >= videoDurationSeconds ||
          (previous !== undefined && offset <= previous.offset)
        );
      })
    ) {
      return null;
    }

    for (const [i, { name, offset }] of foundTimestamps.entries()) {
      const nextOffset = foundTimestamps[i + 1]?.offset ?? videoDurationSeconds;
      chapters.push([name, { offset, length: nextOffset - offset }]);
    }
    return chapters;
  }

  private async getVideosByID(
    videoIDs: string[],
    includeStatus = false,
  ): Promise<VideoDetailsResponse[]> {
    const p = {
      searchParams: {
        part: includeStatus
          ? "id, snippet, contentDetails, status"
          : "id, snippet, contentDetails",
        id: videoIDs.join(","),
      },
    };

    const { items: videos } = await this.cache.wrap(
      () =>
        this.videoDetailsQueue.add(() =>
          this.got("videos", p).json<{ items: VideoDetailsResponse[] }>(),
        ),
      p,
      {
        expiresIn: ONE_HOUR_IN_SECONDS,
      },
    );
    return videos;
  }
}
