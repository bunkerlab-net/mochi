import { URL } from "node:url";
import ffmpeg from "fluent-ffmpeg";
import { inject, injectable, optional, unmanaged } from "inversify";
import * as spotifyURI from "spotify-uri";
import { TYPES } from "../types.js";
import { getSoundCloudSongs } from "../utils/yt-dlp.js";
import {
  MediaSource,
  type QueuedPlaylist,
  type SongMetadata,
} from "./player.js";
import type SpotifyAPI from "./spotify-api.js";
import type { SpotifyTrack } from "./spotify-api.js";
import type YoutubeAPI from "./youtube-api.js";

// A YouTube Music artist page is a channel URL: /channel/<id>. Any trailing
// path (eg. /videos) is ignored — only the id matters.
const YOUTUBE_CHANNEL_PATH = /^\/channel\/([^/]+)/;

const YOUTUBE_HOSTS = [
  "www.youtube.com",
  "youtu.be",
  "youtube.com",
  "music.youtube.com",
  "www.music.youtube.com",
];

const SOUNDCLOUD_HOSTS = [
  "soundcloud.com",
  "www.soundcloud.com",
  "m.soundcloud.com",
  "on.soundcloud.com",
  "snd.sc",
];

@injectable()
export default class {
  private readonly youtubeAPI: YoutubeAPI;
  private readonly spotifyAPI: SpotifyAPI | undefined;
  private readonly getSoundCloudSongs: typeof getSoundCloudSongs;

  constructor(
    @inject(TYPES.Services.YoutubeAPI) youtubeAPI: YoutubeAPI,
    @inject(TYPES.Services.SpotifyAPI) @optional() spotifyAPI?: SpotifyAPI,
    @unmanaged()
    getSoundCloudSongsFn: typeof getSoundCloudSongs = getSoundCloudSongs,
  ) {
    this.youtubeAPI = youtubeAPI;
    this.spotifyAPI = spotifyAPI;
    this.getSoundCloudSongs = getSoundCloudSongsFn;
  }

  async getSongs(
    query: string,
    playlistLimit: number,
    shouldSplitChapters: boolean,
  ): Promise<[SongMetadata[], string]> {
    // Test if it's a complete URL
    try {
      return await this.handleUrlSource(
        query,
        playlistLimit,
        shouldSplitChapters,
      );
    } catch (err: unknown) {
      const url = URL.parse(query);
      if (
        url &&
        (url.protocol === "spotify:" ||
          url.host === "open.spotify.com" ||
          YOUTUBE_HOSTS.includes(url.host) ||
          SOUNDCLOUD_HOSTS.includes(url.host))
      ) {
        throw err;
      }

      // Free text and unrecognized URLs can fall back to search.
      const songs = await this.youtubeVideoSearch(query, shouldSplitChapters);

      if (songs) {
        return [songs, ""];
      }

      throw new Error("that doesn't exist", { cause: err });
    }
  }

  private async handleUrlSource(
    query: string,
    playlistLimit: number,
    shouldSplitChapters: boolean,
  ): Promise<[SongMetadata[], string]> {
    const newSongs: SongMetadata[] = [];
    let extraMsg = "";
    const url = new URL(query);
    if (!["http:", "https:", "spotify:"].includes(url.protocol)) {
      throw new Error("Unsupported URL protocol.");
    }

    if (YOUTUBE_HOSTS.includes(url.host)) {
      const [youtubeSongs, msg] = await this.handleYouTubeSource(
        url,
        playlistLimit,
        shouldSplitChapters,
      );
      extraMsg = msg;
      newSongs.push(...youtubeSongs);
    } else if (url.protocol === "spotify:" || url.host === "open.spotify.com") {
      if (this.spotifyAPI === undefined) {
        throw new Error("Spotify is not enabled!");
      }

      const [convertedSongs, msg] = await this.handleSpotifySource(
        query,
        playlistLimit,
        shouldSplitChapters,
      );
      extraMsg = msg;
      newSongs.push(...convertedSongs);
    } else if (SOUNDCLOUD_HOSTS.includes(url.host)) {
      newSongs.push(...(await this.soundcloudSource(url.href, playlistLimit)));
    } else {
      const song = await this.httpLiveStream(query);

      if (song) {
        newSongs.push(song);
      } else {
        throw new Error("that doesn't exist");
      }
    }

    return [newSongs, extraMsg];
  }

  private async handleYouTubeSource(
    url: URL,
    playlistLimit: number,
    shouldSplitChapters: boolean,
  ): Promise<[SongMetadata[], string]> {
    const listId = url.searchParams.get("list");

    if (listId) {
      const { songs } = await this.youtubeAPI.getPlaylist(
        listId,
        shouldSplitChapters,
      );

      return [songs, ""];
    }

    const channelId = YOUTUBE_CHANNEL_PATH.exec(url.pathname)?.[1];

    if (channelId) {
      const { songs, truncated } = await this.youtubeAPI.getChannel(
        channelId,
        shouldSplitChapters,
        playlistLimit,
      );

      return [
        songs,
        truncated ? `only the first ${songs.length} tracks were added` : "",
      ];
    }

    return [await this.youtubeVideo(url.href, shouldSplitChapters), ""];
  }

  private async handleSpotifySource(
    query: string,
    playlistLimit: number,
    shouldSplitChapters: boolean,
  ): Promise<[SongMetadata[], string]> {
    let extraMsg = "";

    const [convertedSongs, nSongsNotFound, totalSongs] =
      await this.spotifySource(query, playlistLimit, shouldSplitChapters);

    if (totalSongs > playlistLimit) {
      extraMsg = `a random sample of ${playlistLimit} songs was taken`;
    }

    if (totalSongs > playlistLimit && nSongsNotFound !== 0) {
      extraMsg += " and ";
    }

    if (nSongsNotFound !== 0) {
      if (nSongsNotFound === 1) {
        extraMsg += "1 song was not found";
      } else {
        extraMsg += `${nSongsNotFound.toString()} songs were not found`;
      }
    }

    return [convertedSongs, extraMsg];
  }

  private async youtubeVideoSearch(
    query: string,
    shouldSplitChapters: boolean,
  ): Promise<SongMetadata[]> {
    return this.youtubeAPI.search(query, shouldSplitChapters);
  }

  private async youtubeVideo(
    url: string,
    shouldSplitChapters: boolean,
  ): Promise<SongMetadata[]> {
    return this.youtubeAPI.getVideo(url, shouldSplitChapters);
  }

  private async spotifySource(
    url: string,
    playlistLimit: number,
    shouldSplitChapters: boolean,
  ): Promise<[SongMetadata[], number, number]> {
    if (this.spotifyAPI === undefined) {
      return [[], 0, 0];
    }

    const parsed = spotifyURI.parse(url);

    switch (parsed.type) {
      case "album": {
        const [tracks, playlist] = await this.spotifyAPI.getAlbum(
          url,
          playlistLimit,
        );
        return this.spotifyToYouTube(tracks, shouldSplitChapters, playlist);
      }

      case "playlist": {
        const [tracks, playlist] = await this.spotifyAPI.getPlaylist(
          url,
          playlistLimit,
        );
        return this.spotifyToYouTube(tracks, shouldSplitChapters, playlist);
      }

      case "track": {
        const tracks = [await this.spotifyAPI.getTrack(url)];
        return this.spotifyToYouTube(tracks, shouldSplitChapters);
      }

      case "artist": {
        const tracks = await this.spotifyAPI.getArtist(url, playlistLimit);
        return this.spotifyToYouTube(tracks, shouldSplitChapters);
      }

      default: {
        return [[], 0, 0];
      }
    }
  }

  private async httpLiveStream(url: string): Promise<SongMetadata> {
    return new Promise((resolve, reject) => {
      ffmpeg(url).ffprobe((err, _) => {
        if (err) {
          reject();
        }

        resolve({
          url,
          source: MediaSource.HLS,
          isLive: true,
          title: url,
          artist: url,
          length: 0,
          offset: 0,
          playlist: null,
          thumbnailUrl: null,
        });
      });
    });
  }

  private async soundcloudSource(
    url: string,
    playlistLimit: number,
  ): Promise<SongMetadata[]> {
    const { tracks, playlist } = await this.getSoundCloudSongs(
      url,
      playlistLimit,
    );

    const queuedPlaylist: QueuedPlaylist | null = playlist
      ? { title: playlist.title, source: playlist.url }
      : null;

    return tracks.map((track) => ({
      title: track.title,
      artist: track.uploader,
      url: track.url,
      length: track.duration,
      offset: 0,
      playlist: queuedPlaylist,
      isLive: false,
      thumbnailUrl: track.thumbnail,
      source: MediaSource.SoundCloud,
    }));
  }

  private async spotifyToYouTube(
    tracks: SpotifyTrack[],
    shouldSplitChapters: boolean,
    playlist?: QueuedPlaylist | undefined,
  ): Promise<[SongMetadata[], number, number]> {
    const promisedResults = tracks.map(async (track) =>
      this.youtubeAPI.search(
        `"${track.name}" "${track.artist}"`,
        shouldSplitChapters,
      ),
    );
    const searchResults = await Promise.allSettled(promisedResults);

    let nSongsNotFound = 0;

    // Count songs that couldn't be found
    const songs: SongMetadata[] = searchResults.reduce(
      (accum: SongMetadata[], result) => {
        if (result.status === "fulfilled" && result.value.length > 0) {
          for (const v of result.value) {
            accum.push({
              ...v,
              ...(playlist ? { playlist } : {}),
            });
          }
        } else {
          nSongsNotFound++;
        }

        return accum;
      },
      [],
    );

    return [songs, nSongsNotFound, tracks.length];
  }
}
