import { promises as fs, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execa } from "execa";
import PQueue from "p-queue";
import logger from "./logger.js";

const YT_DLP_VERSION_TIMEOUT_MS = 15_000;
const YT_DLP_UPDATE_TIMEOUT_MS = 120_000;
const YT_DLP_EXTRACT_TIMEOUT_MS = 45_000;
const YT_DLP_MIX_TIMEOUT_MS = 30_000;

interface YtDlpMediaDownload {
  readonly url?: string;
  readonly protocol?: string;
  readonly ext?: string;
  readonly acodec?: string;
  readonly vcodec?: string;
  readonly http_headers?: Record<string, string | null | undefined>;
  readonly available_at?: number;
}

interface YtDlpResponse extends YtDlpMediaDownload {
  readonly is_live?: boolean;
  readonly live_status?: string;
  readonly requested_downloads?: readonly YtDlpMediaDownload[];
}

export interface YtDlpMediaSource {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly isLive: boolean;
  readonly availableAt?: number;
}

export interface YtDlpMixEntry {
  readonly id: string;
  readonly title: string;
  readonly uploader: string;
  readonly duration: number;
}

export interface YtDlpSoundCloudTrack {
  readonly url: string;
  readonly title: string;
  readonly uploader: string;
  readonly duration: number;
  readonly thumbnail: string | null;
}

export interface YtDlpSoundCloudResult {
  readonly tracks: YtDlpSoundCloudTrack[];
  readonly playlist: { title: string; url: string } | null;
}

interface YtDlpSoundCloudEntry {
  readonly url?: string;
  readonly webpage_url?: string;
  readonly title?: string;
  readonly uploader?: string;
  readonly duration?: number;
  readonly thumbnail?: string;
}

interface YtDlpSoundCloudResponse extends YtDlpSoundCloudEntry {
  readonly entries?: readonly (YtDlpSoundCloudEntry | null)[];
}

interface YtDlpFlatEntry {
  readonly id?: string;
  readonly title?: string;
  readonly uploader?: string;
  readonly channel?: string;
  readonly duration?: number;
}

interface YtDlpFlatPlaylist {
  readonly entries?: readonly YtDlpFlatEntry[];
}

export interface YtDlpUpdateResult {
  readonly beforeVersion: string | null;
  readonly afterVersion: string | null;
  readonly updated: boolean;
  readonly skipped: boolean;
  readonly updateSucceeded: boolean;
  readonly error: string | undefined;
}

const firstNonEmpty = (...values: Array<string | undefined>) =>
  values
    .map((value) => value?.trim())
    .find((value): value is string => Boolean(value));

export const getExecutable = () => {
  const configuredPath = firstNonEmpty(
    process.env["YT_DLP_PATH"],
    process.env["MOCHI_BUNDLED_YT_DLP_PATH"],
  );

  return configuredPath ?? "yt-dlp";
};

const getExecaErrorMessage = (error: unknown) => {
  if (isExecaError(error)) {
    const stderr = error.stderr?.trim();

    return stderr ? stderr : (error.shortMessage ?? "Unknown yt-dlp error");
  }

  return error instanceof Error ? error.message : "Unknown yt-dlp error";
};

const normalizeHeaders = (
  headers?: Record<string, string | null | undefined>,
) => {
  const normalizedEntries = Object.entries(headers ?? {}).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1] !== "",
  );

  return Object.fromEntries(normalizedEntries);
};

const isExecaError = (
  error: unknown,
): error is { stderr?: string; shortMessage?: string } =>
  typeof error === "object" &&
  error !== null &&
  ("stderr" in error || "shortMessage" in error);

const toYouTubeWatchUrl = (videoIdOrUrl: string) =>
  videoIdOrUrl.length === 11
    ? `https://www.youtube.com/watch?v=${videoIdOrUrl}`
    : videoIdOrUrl;

export const getYtDlpVersion = async (): Promise<string> => {
  const { stdout } = await execa(getExecutable(), ["--version"], {
    timeout: YT_DLP_VERSION_TIMEOUT_MS,
  });

  return stdout.trim();
};

const pathExists = async (candidatePath: string, mode = fsConstants.F_OK) => {
  try {
    await fs.access(candidatePath, mode);
    return true;
  } catch {
    return false;
  }
};

const hasPathSeparator = (candidatePath: string) =>
  candidatePath.includes("/") || candidatePath.includes("\\");

const getCommandCandidates = (command: string) => {
  if (process.platform !== "win32" || path.extname(command)) {
    return [command];
  }

  const executableExtensions = (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean)
    .map((extension) => `${command}${extension.toLowerCase()}`);

  return [command, ...executableExtensions];
};

const findExecutableOnPath = async (command: string) => {
  const directories = (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .filter(Boolean);

  for (const directory of directories) {
    for (const candidate of getCommandCandidates(command)) {
      const candidatePath = path.join(directory, candidate);
      if (await pathExists(candidatePath, fsConstants.X_OK)) {
        return candidatePath;
      }
    }
  }

  return null;
};

const resolveExecutablePath = async () => {
  const executable = getExecutable();

  if (path.isAbsolute(executable)) {
    return executable;
  }

  if (hasPathSeparator(executable)) {
    return path.resolve(executable);
  }

  return findExecutableOnPath(executable);
};

const getPythonExecutableForYtDlp = async () => {
  const executable = await resolveExecutablePath();
  if (!executable) {
    return null;
  }

  const realExecutable = await fs.realpath(executable);
  const binDirectory = path.dirname(realExecutable);
  const pythonExecutable = path.join(
    binDirectory,
    process.platform === "win32" ? "python.exe" : "python",
  );

  return (await pathExists(pythonExecutable)) ? pythonExecutable : null;
};

const updateWithPip = async () => {
  const pythonExecutable = await getPythonExecutableForYtDlp();
  if (!pythonExecutable) {
    return false;
  }

  await execa(
    pythonExecutable,
    [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      "--upgrade",
      "yt-dlp",
    ],
    {
      env: {
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
        PIP_NO_INPUT: "1",
      },
      timeout: YT_DLP_UPDATE_TIMEOUT_MS,
    },
  );
  return true;
};

const updateWithYtDlpSelfUpdate = async () => {
  await execa(getExecutable(), ["-U"], {
    timeout: YT_DLP_UPDATE_TIMEOUT_MS,
  });
  return true;
};

const joinErrors = (errors: string[]) =>
  errors.length > 0 ? errors.join("; ") : undefined;

export const updateYtDlp = async (): Promise<YtDlpUpdateResult> => {
  let beforeVersion: string | null = null;
  try {
    beforeVersion = await getYtDlpVersion();
  } catch {
    // If version probing fails, still try the configured updater below.
  }

  const errors: string[] = [];
  let attemptedUpdate = false;
  let updateSucceeded = false;

  try {
    const didAttemptUpdate = await updateWithPip();
    if (didAttemptUpdate) {
      attemptedUpdate = true;
      updateSucceeded = true;
    }
  } catch (error: unknown) {
    attemptedUpdate = true;
    errors.push(getExecaErrorMessage(error));
  }

  if (!updateSucceeded) {
    try {
      await updateWithYtDlpSelfUpdate();
      attemptedUpdate = true;
      updateSucceeded = true;
    } catch (error: unknown) {
      attemptedUpdate = true;
      errors.push(getExecaErrorMessage(error));
    }
  }

  let afterVersion: string | null = null;
  try {
    afterVersion = await getYtDlpVersion();
  } catch (error: unknown) {
    const updateErrors = updateSucceeded ? [] : errors;

    return {
      beforeVersion,
      afterVersion,
      updated: false,
      skipped: !attemptedUpdate,
      updateSucceeded,
      error: joinErrors([...updateErrors, getExecaErrorMessage(error)]),
    };
  }

  const error = updateSucceeded ? undefined : joinErrors(errors);

  return {
    beforeVersion,
    afterVersion,
    updated: beforeVersion !== null && beforeVersion !== afterVersion,
    skipped: !attemptedUpdate,
    updateSucceeded,
    error,
  };
};

// Verification is not a per-track unavailability or a format failure. Never
// include yt-dlp's extractor instructions, credentials, or URLs in the notice.
export class YouTubeVerificationError extends Error {
  constructor() {
    super(
      "YouTube requires verification. Ask the bot owner to check YouTube access, then try /resume.",
    );
    this.name = "YouTubeVerificationError";
  }
}

const isYouTubeVerification = (detail: string) =>
  /sign in to confirm you(?:['’]re| are) not a bot/i.test(detail);

export class YtDlpMediaUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: "unavailable" | "age-restricted",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "YtDlpMediaUnavailableError";
  }
}

const classifyUnavailable = (detail: string) => {
  if (/sign in to confirm your age/i.test(detail)) {
    return "age-restricted";
  }
  return /(?:video unavailable|(?:this video|this track) is not available|(?:private|removed) video|video has been removed|members-only content|DRM protected|\[soundcloud\][\s\S]*HTTP Error (?:404|410)\b)/i.test(
    detail,
  )
    ? "unavailable"
    : null;
};

const extractMediaSource = async (
  url: string,
  extraArgs: string[],
  authenticated = false,
  youtube = false,
): Promise<YtDlpMediaSource> => {
  logger.debug("yt-dlp", `resolving media source for ${url}`);

  try {
    const args = [
      "--dump-single-json",
      "--no-playlist",
      "--skip-download",
      "--no-warnings",
      "--no-cache-dir",
      "-f",
      "bestaudio/best",
      "-S",
      "proto:https",
      ...extraArgs,
      url,
    ];
    const getOutput = async (probe: boolean) =>
      (
        await execa(
          getExecutable(),
          [probe ? "--check-formats" : "--no-check-formats", ...args],
          {
            timeout: YT_DLP_EXTRACT_TIMEOUT_MS,
          },
        )
      ).stdout;

    let stdout: string;
    try {
      stdout = await getOutput(true);
    } catch (error: unknown) {
      if (
        !isExecaError(error) ||
        (youtube && isYouTubeVerification(getExecaErrorMessage(error))) ||
        !/Requested format is not available/i.test(error.stderr ?? "")
      ) {
        throw error;
      }
      // Probing can hide an expiring URL's real HTTP status. Retry resolution
      // once without the probe so FFmpeg can make that distinction.
      stdout = await getOutput(false);
    }

    const response = JSON.parse(stdout) as YtDlpResponse;
    const download = response.requested_downloads?.at(0) ?? response;

    if (!download.url) {
      throw new Error("yt-dlp did not return a playable media URL.");
    }

    const availableAt = download.available_at ?? response.available_at;
    return {
      url: download.url,
      ...(typeof availableAt === "number" &&
      Number.isFinite(availableAt) &&
      availableAt > 0
        ? { availableAt }
        : {}),
      headers: normalizeHeaders(download.http_headers ?? response.http_headers),
      isLive: Boolean(response.is_live ?? response.live_status === "is_live"),
    };
  } catch (error: unknown) {
    if (isExecaError(error)) {
      const detail =
        error.stderr?.trim() ?? error.shortMessage ?? "Unknown yt-dlp error";
      if (youtube && isYouTubeVerification(getExecaErrorMessage(error)))
        throw new YouTubeVerificationError();
      const reason = classifyUnavailable(detail);
      if (authenticated) {
        // The process command and error detail can include authentication data.
        if (reason) {
          throw new YtDlpMediaUnavailableError(
            "YouTube media is unavailable.",
            reason,
          );
        }
        // eslint-disable-next-line preserve-caught-error -- The original error can contain authentication data.
        throw new Error("Authenticated YouTube media extraction failed.");
      }
      logger.warn("yt-dlp", `failed to extract ${url}: ${detail}`);
      if (reason) {
        throw new YtDlpMediaUnavailableError(
          `yt-dlp failed to extract media: ${detail}`,
          reason,
          { cause: error },
        );
      }
      throw new Error(`yt-dlp failed to extract media: ${detail}`, {
        cause: error,
      });
    }

    if (error instanceof SyntaxError) {
      throw new Error("yt-dlp returned an invalid response.", { cause: error });
    }

    throw error;
  }
};

export const getYouTubeMediaSource = async (
  videoIdOrUrl: string,
  { useCookies = true }: { useCookies?: boolean } = {},
): Promise<YtDlpMediaSource> => {
  const url = toYouTubeWatchUrl(videoIdOrUrl);
  const args = [
    "--extractor-args",
    "youtube:player_client=android_vr,default,-ios",
  ];
  const parsed = URL.parse(url);
  const allowedHost =
    parsed?.protocol === "https:" &&
    [
      "www.youtube.com",
      "youtube.com",
      "music.youtube.com",
      "youtu.be",
    ].includes(parsed.host);
  if (allowedHost) {
    args.push(
      "--js-runtimes",
      firstNonEmpty(process.env["MOCHI_YT_DLP_JS_RUNTIME"]) ?? "node",
    );
  }
  const input =
    allowedHost && useCookies
      ? process.env["YT_DLP_COOKIES_PATH"]?.trim()
      : undefined;
  if (!input) {
    return extractMediaSource(
      url,
      useCookies ? args : [...args, "--ignore-config", "--no-cookies"],
      false,
      allowedHost,
    );
  }

  let directory: string | undefined;
  try {
    directory = await fs.mkdtemp(path.join(tmpdir(), "mochi-youtube-"));
    const cookieFile = path.join(directory, "cookies.txt");
    await fs.copyFile(input, cookieFile, fsConstants.COPYFILE_EXCL);
    await fs.chmod(cookieFile, 0o600);
    return await extractMediaSource(
      url,
      [...args, "--cookies", cookieFile],
      true,
      true,
    );
  } catch (error) {
    if (
      error instanceof YtDlpMediaUnavailableError ||
      error instanceof YouTubeVerificationError
    )
      throw error;
    // eslint-disable-next-line preserve-caught-error -- The original error can contain authentication data.
    throw new Error("Authenticated YouTube media extraction failed.");
  } finally {
    if (directory) {
      try {
        await fs.rm(directory, { recursive: true, force: true });
      } catch {
        // The directory is private; do not expose credential paths in logs.
        logger.warn(
          "yt-dlp",
          "Could not remove a temporary YouTube authentication file.",
        );
      }
    }
  }
};

export const getSoundCloudMediaSource = async (
  url: string,
): Promise<YtDlpMediaSource> => extractMediaSource(url, []);

/**
 * Fetch the related tracks from a video's auto-generated YouTube "radio" mix.
 *
 * YouTube exposes an endless, algorithmically-related playlist for any video
 * under the id `RD<videoId>`. A flat-playlist dump returns the related entries
 * (id, title, uploader, duration) without resolving each stream, which is enough
 * to build queue metadata. Used to keep playback going (autoplay) when the queue
 * empties. Degrades to an empty list on any failure so callers can fall back.
 */
export const getYouTubeMixEntries = async (
  videoId: string,
  limit: number,
): Promise<YtDlpMixEntry[]> => {
  const mixUrl = `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`;
  logger.debug("yt-dlp", `fetching related mix for ${videoId}`);

  try {
    const { stdout } = await execa(
      getExecutable(),
      [
        "--dump-single-json",
        "--flat-playlist",
        "--no-warnings",
        "--no-cache-dir",
        "--playlist-end",
        limit.toString(),
        mixUrl,
      ],
      {
        timeout: YT_DLP_MIX_TIMEOUT_MS,
      },
    );

    const { entries = [] } = JSON.parse(stdout) as YtDlpFlatPlaylist;

    const seen = new Set<string>();
    const related: YtDlpMixEntry[] = [];
    for (const entry of entries) {
      const { id } = entry;
      // Keep only real YouTube videos (11-char ids); drop the seed and dupes.
      if (id?.length !== 11 || id === videoId || seen.has(id)) {
        continue;
      }

      seen.add(id);
      related.push({
        id,
        title: entry.title ?? id,
        uploader: entry.uploader ?? entry.channel ?? "",
        duration: typeof entry.duration === "number" ? entry.duration : 0,
      });
    }

    return related;
  } catch (error: unknown) {
    logger.warn(
      "yt-dlp",
      `failed to fetch related mix for ${videoId}: ${getExecaErrorMessage(error)}`,
    );
    return [];
  }
};

const toSoundCloudTrack = (
  entry: YtDlpSoundCloudEntry,
): YtDlpSoundCloudTrack | null => {
  const url = entry.webpage_url ?? entry.url;
  if (!url) {
    return null;
  }

  return {
    url,
    title: entry.title ?? url,
    uploader: entry.uploader ?? "",
    duration: typeof entry.duration === "number" ? entry.duration : 0,
    thumbnail: typeof entry.thumbnail === "string" ? entry.thumbnail : null,
  };
};

const hydrateSoundCloudEntry = async (
  entry: YtDlpSoundCloudEntry | null,
  deadline: number,
): Promise<YtDlpSoundCloudTrack | null> => {
  if (!entry) return null;
  const track = toSoundCloudTrack(entry);
  if (!track || (entry.title && track.duration > 0)) return track;
  const url = URL.parse(track.url);
  if (
    !url ||
    url.protocol !== "https:" ||
    ![
      "soundcloud.com",
      "www.soundcloud.com",
      "m.soundcloud.com",
      "on.soundcloud.com",
      "snd.sc",
    ].includes(url.host)
  ) {
    return track;
  }
  const timeout = Math.min(10_000, deadline - Date.now());
  if (timeout <= 0) return track;
  try {
    const { stdout } = await execa(
      getExecutable(),
      [
        "--dump-single-json",
        "--no-playlist",
        "--skip-download",
        "--no-warnings",
        "--no-cache-dir",
        url.href,
      ],
      { timeout },
    );
    const details = JSON.parse(stdout) as YtDlpSoundCloudResponse;
    if (!details.title || details.entries) return track;
    // The extracted `url` can be a signed audio URL. Save the stable page URL.
    return toSoundCloudTrack({
      ...entry,
      ...details,
      webpage_url: details.webpage_url ?? track.url,
    });
  } catch (error) {
    const detail = isExecaError(error)
      ? (error.stderr ?? error.shortMessage ?? "")
      : "";
    return classifyUnavailable(detail) ? null : track;
  }
};

/**
 * Resolve a SoundCloud URL into queueable track metadata via yt-dlp.
 *
 * An initial `--dump-single-json` call handles each SoundCloud link
 * type: a track URL yields one object, while a set or user profile yields a
 * `playlist` object with `entries`. A flat-playlist dump lists set/profile entries
 * (url, title, uploader, duration) without resolving each stream — fast enough to
 * build queue metadata. Incomplete rows get bounded detail lookups; playable
 * URLs are still resolved lazily by getSoundCloudMediaSource.
 * Degrades to an empty result on any failure so callers report "no songs found"
 * rather than falling back to an unrelated YouTube search of the raw URL.
 */
export const getSoundCloudSongs = async (
  url: string,
  limit: number,
): Promise<YtDlpSoundCloudResult> => {
  logger.debug("yt-dlp", `resolving SoundCloud songs for ${url}`);

  try {
    const { stdout } = await execa(
      getExecutable(),
      [
        "--dump-single-json",
        "--flat-playlist",
        "--no-warnings",
        "--no-cache-dir",
        "--playlist-end",
        limit.toString(),
        url,
      ],
      {
        timeout: YT_DLP_EXTRACT_TIMEOUT_MS,
      },
    );

    const response = JSON.parse(stdout) as YtDlpSoundCloudResponse;

    if (response.entries) {
      const queue = new PQueue({ concurrency: 3 });
      const deadline = Date.now() + 15_000;
      const tracks = (
        await Promise.all(
          response.entries
            .slice(0, limit)
            .map((entry) =>
              queue.add(() => hydrateSoundCloudEntry(entry, deadline)),
            ),
        )
      ).filter((track): track is YtDlpSoundCloudTrack => track !== null);

      const playlistUrl = response.webpage_url ?? url;
      return {
        tracks,
        playlist: { title: response.title ?? playlistUrl, url: playlistUrl },
      };
    }

    const track = toSoundCloudTrack(response);
    return { tracks: track ? [track] : [], playlist: null };
  } catch (error: unknown) {
    logger.warn(
      "yt-dlp",
      `failed to resolve SoundCloud songs for ${url}: ${getExecaErrorMessage(error)}`,
    );
    return { tracks: [], playlist: null };
  }
};
