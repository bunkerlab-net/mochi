import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// execa is yt-dlp.ts's only heavy dependency. Replace it with a per-test
// dispatcher so we drive every branch without spawning a real process.
type ExecaResult = { stdout: string };
let execaHandler: (file: string, args: string[]) => Promise<ExecaResult>;

mock.module("execa", () => ({
  execa: (file: string, args: string[]) => execaHandler(file, args),
}));

const ytdlp = await import("../../src/utils/yt-dlp.js");
const { default: prepareYtDlp } =
  await import("../../src/utils/prepare-yt-dlp.js");

let root: string;
let withPython: string;
let withoutPython: string;

const savedEnv = {
  ytDlpPath: process.env["YT_DLP_PATH"],
  bundled: process.env["MOCHI_BUNDLED_YT_DLP_PATH"],
};

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "mochi-ytdlp-"));
  // A "bin" dir that has a python sibling next to the yt-dlp executable.
  const binA = path.join(root, "withpy");
  mkdirSync(binA, { recursive: true });
  withPython = path.join(binA, "yt-dlp");
  writeFileSync(withPython, "#!/bin/sh\n");
  chmodSync(withPython, 0o755);
  writeFileSync(path.join(binA, "python"), "#!/bin/sh\n");
  // A "bin" dir with no python sibling.
  const binB = path.join(root, "nopy");
  mkdirSync(binB, { recursive: true });
  withoutPython = path.join(binB, "yt-dlp");
  writeFileSync(withoutPython, "#!/bin/sh\n");
  chmodSync(withoutPython, 0o755);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  for (const [key, value] of [
    ["YT_DLP_PATH", savedEnv.ytDlpPath],
    ["MOCHI_BUNDLED_YT_DLP_PATH", savedEnv.bundled],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

const execaError = (fields: { stderr?: string; shortMessage?: string }) =>
  fields;

test("getExecutable: defaults to the bare binary name", () => {
  delete process.env["YT_DLP_PATH"];
  delete process.env["MOCHI_BUNDLED_YT_DLP_PATH"];
  expect(ytdlp.getExecutable()).toBe("yt-dlp");
});

test("getExecutable: prefers YT_DLP_PATH, trimming whitespace", () => {
  process.env["YT_DLP_PATH"] = "  /usr/bin/yt-dlp  ";
  expect(ytdlp.getExecutable()).toBe("/usr/bin/yt-dlp");
});

test("getExecutable: falls back to the bundled path", () => {
  delete process.env["YT_DLP_PATH"];
  process.env["MOCHI_BUNDLED_YT_DLP_PATH"] = "/opt/yt-dlp";
  expect(ytdlp.getExecutable()).toBe("/opt/yt-dlp");
});

test("getYtDlpVersion: returns the trimmed version string", async () => {
  execaHandler = async () => ({ stdout: "2024.04.09\n" });
  expect(await ytdlp.getYtDlpVersion()).toBe("2024.04.09");
});

test("getYouTubeMediaSource: resolves a playable url from requested_downloads", async () => {
  execaHandler = async () => ({
    stdout: JSON.stringify({
      requested_downloads: [
        {
          url: "https://media.example/audio",
          http_headers: { "User-Agent": "ua", Empty: "", Nullish: null },
        },
      ],
      is_live: false,
    }),
  });

  const result = await ytdlp.getYouTubeMediaSource("abcdefghijk");
  expect(result.url).toBe("https://media.example/audio");
  expect(result.headers).toEqual({ "User-Agent": "ua" });
  expect(result.isLive).toBe(false);
});

test("getYouTubeMediaSource: falls back to the top-level download object", async () => {
  execaHandler = async () => ({
    stdout: JSON.stringify({
      url: "https://media.example/top",
      http_headers: { Cookie: "c" },
      live_status: "is_live",
    }),
  });

  const result = await ytdlp.getYouTubeMediaSource(
    "https://www.youtube.com/watch?v=abcdefghijk",
  );
  expect(result.url).toBe("https://media.example/top");
  expect(result.isLive).toBe(true);
});

test("getYouTubeMediaSource: throws when no url is returned", async () => {
  execaHandler = async () => ({ stdout: JSON.stringify({ is_live: false }) });
  await expect(ytdlp.getYouTubeMediaSource("abcdefghijk")).rejects.toThrow(
    "did not return a playable media URL",
  );
});

test("getYouTubeMediaSource: surfaces an execa stderr error", async () => {
  execaHandler = async () => {
    throw execaError({ stderr: "Video unavailable" });
  };
  await expect(ytdlp.getYouTubeMediaSource("abcdefghijk")).rejects.toThrow(
    "yt-dlp failed to extract media: Video unavailable",
  );
});

test("getYouTubeMediaSource: throws a clean error on invalid JSON", async () => {
  execaHandler = async () => ({ stdout: "not json" });
  await expect(ytdlp.getYouTubeMediaSource("abcdefghijk")).rejects.toThrow(
    "invalid response",
  );
});

test("getYouTubeMediaSource: rethrows unexpected non-execa errors", async () => {
  execaHandler = async () => {
    throw new RangeError("weird");
  };
  await expect(ytdlp.getYouTubeMediaSource("abcdefghijk")).rejects.toThrow(
    "weird",
  );
});

test("getSoundCloudMediaSource: resolves a playable url", async () => {
  execaHandler = async () => ({
    stdout: JSON.stringify({
      url: "https://cf-media.sndcdn.com/audio",
      http_headers: { "User-Agent": "ua" },
    }),
  });

  const result = await ytdlp.getSoundCloudMediaSource(
    "https://soundcloud.com/u/track",
  );
  expect(result.url).toBe("https://cf-media.sndcdn.com/audio");
  expect(result.headers).toEqual({ "User-Agent": "ua" });
  expect(result.isLive).toBe(false);
});

test("getSoundCloudMediaSource: surfaces an execa stderr error", async () => {
  execaHandler = async () => {
    throw execaError({ stderr: "Track not found" });
  };
  await expect(
    ytdlp.getSoundCloudMediaSource("https://soundcloud.com/u/track"),
  ).rejects.toThrow("yt-dlp failed to extract media: Track not found");
});

test("getSoundCloudSongs: resolves a single track", async () => {
  execaHandler = async () => ({
    stdout: JSON.stringify({
      webpage_url: "https://soundcloud.com/u/track",
      title: "Track",
      uploader: "User",
      duration: 180,
      thumbnail: "https://i1.sndcdn.com/x.jpg",
    }),
  });

  const result = await ytdlp.getSoundCloudSongs(
    "https://soundcloud.com/u/track",
    50,
  );
  expect(result.playlist).toBeNull();
  expect(result.tracks).toEqual([
    {
      url: "https://soundcloud.com/u/track",
      title: "Track",
      uploader: "User",
      duration: 180,
      thumbnail: "https://i1.sndcdn.com/x.jpg",
    },
  ]);
});

test("getSoundCloudSongs: resolves a set with its entries and playlist", async () => {
  execaHandler = async () => ({
    stdout: JSON.stringify({
      title: "My Set",
      webpage_url: "https://soundcloud.com/u/sets/my-set",
      entries: [
        {
          url: "https://soundcloud.com/u/a",
          title: "A",
          uploader: "U",
          duration: 100,
          thumbnail: "ta",
        },
        { webpage_url: "https://soundcloud.com/u/b" },
        { title: "no url" },
      ],
    }),
  });

  const result = await ytdlp.getSoundCloudSongs(
    "https://soundcloud.com/u/sets/my-set",
    50,
  );
  expect(result.playlist).toEqual({
    title: "My Set",
    url: "https://soundcloud.com/u/sets/my-set",
  });
  expect(result.tracks).toEqual([
    {
      url: "https://soundcloud.com/u/a",
      title: "A",
      uploader: "U",
      duration: 100,
      thumbnail: "ta",
    },
    {
      url: "https://soundcloud.com/u/b",
      title: "https://soundcloud.com/u/b",
      uploader: "",
      duration: 0,
      thumbnail: null,
    },
  ]);
});

test("getSoundCloudSongs: falls back to the request url for an untitled set", async () => {
  execaHandler = async () => ({
    stdout: JSON.stringify({
      entries: [{ url: "https://soundcloud.com/u/a" }],
    }),
  });

  const result = await ytdlp.getSoundCloudSongs(
    "https://soundcloud.com/u/likes",
    50,
  );
  expect(result.playlist).toEqual({
    title: "https://soundcloud.com/u/likes",
    url: "https://soundcloud.com/u/likes",
  });
  expect(result.tracks).toHaveLength(1);
});

test("getSoundCloudSongs: degrades to an empty result on failure", async () => {
  execaHandler = async () => {
    throw execaError({ stderr: "boom" });
  };
  expect(
    await ytdlp.getSoundCloudSongs("https://soundcloud.com/u/track", 50),
  ).toEqual({ tracks: [], playlist: null });
});

test("getYouTubeMixEntries: filters, dedupes, and defaults entries", async () => {
  execaHandler = async () => ({
    stdout: JSON.stringify({
      entries: [
        { id: "AAAAAAAAAAA", title: "Song A", uploader: "Up A", duration: 200 },
        { id: "SEEDVIDEO01" },
        { id: "AAAAAAAAAAA" },
        { id: "short" },
        { id: "BBBBBBBBBBB", channel: "Chan B" },
        { id: "CCCCCCCCCCC", title: "C", uploader: "U", duration: "nope" },
      ],
    }),
  });

  const result = await ytdlp.getYouTubeMixEntries("SEEDVIDEO01", 10);
  expect(result).toEqual([
    { id: "AAAAAAAAAAA", title: "Song A", uploader: "Up A", duration: 200 },
    {
      id: "BBBBBBBBBBB",
      title: "BBBBBBBBBBB",
      uploader: "Chan B",
      duration: 0,
    },
    { id: "CCCCCCCCCCC", title: "C", uploader: "U", duration: 0 },
  ]);
});

test("getYouTubeMixEntries: returns an empty list when there are no entries", async () => {
  execaHandler = async () => ({ stdout: JSON.stringify({}) });
  expect(await ytdlp.getYouTubeMixEntries("SEEDVIDEO01", 5)).toEqual([]);
});

test("getYouTubeMixEntries: returns an empty list on failure", async () => {
  execaHandler = async () => {
    throw execaError({ shortMessage: "timed out" });
  };
  expect(await ytdlp.getYouTubeMixEntries("SEEDVIDEO01", 5)).toEqual([]);
});

test("updateYtDlp: updates via pip when python is available", async () => {
  process.env["YT_DLP_PATH"] = withPython;
  let versionCalls = 0;
  execaHandler = async (_file, args) => {
    if (args.includes("--version")) {
      versionCalls++;
      return { stdout: versionCalls === 1 ? "2024.01.01" : "2024.02.02" };
    }
    return { stdout: "" }; // pip install succeeds
  };

  const result = await ytdlp.updateYtDlp();
  expect(result.updateSucceeded).toBe(true);
  expect(result.updated).toBe(true);
  expect(result.beforeVersion).toBe("2024.01.01");
  expect(result.afterVersion).toBe("2024.02.02");
});

test("updateYtDlp: falls back to self-update when there is no python", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  execaHandler = async (_file, args) => {
    if (args.includes("--version")) {
      return { stdout: "2024.03.03" };
    }
    return { stdout: "" }; // -U self-update succeeds
  };

  const result = await ytdlp.updateYtDlp();
  expect(result.updateSucceeded).toBe(true);
  expect(result.updated).toBe(false);
});

test("updateYtDlp: recovers via self-update when pip fails", async () => {
  process.env["YT_DLP_PATH"] = withPython;
  execaHandler = async (_file, args) => {
    if (args.includes("--version")) {
      return { stdout: "2024.01.01" };
    }
    if (args.includes("pip")) {
      throw execaError({ stderr: "pip exploded" });
    }
    return { stdout: "" }; // -U succeeds
  };

  const result = await ytdlp.updateYtDlp();
  expect(result.updateSucceeded).toBe(true);
});

test("updateYtDlp: reports an error when every strategy fails", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  execaHandler = async (_file, args) => {
    if (args.includes("--version")) {
      return { stdout: "2024.01.01" };
    }
    throw execaError({ stderr: "self-update down" });
  };

  const result = await ytdlp.updateYtDlp();
  expect(result.updateSucceeded).toBe(false);
  expect(result.error).toContain("self-update down");
});

test("updateYtDlp: handles a failing version probe after updating", async () => {
  process.env["YT_DLP_PATH"] = withPython;
  let versionCalls = 0;
  execaHandler = async (_file, args) => {
    if (args.includes("--version")) {
      versionCalls++;
      if (versionCalls === 1) {
        return { stdout: "2024.01.01" };
      }
      throw execaError({ shortMessage: "probe failed" });
    }
    return { stdout: "" };
  };

  const result = await ytdlp.updateYtDlp();
  expect(result.afterVersion).toBeNull();
  expect(result.updated).toBe(false);
});

test("updateYtDlp: tolerates a failing initial version probe", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  let versionCalls = 0;
  execaHandler = async (_file, args) => {
    if (args.includes("--version")) {
      versionCalls++;
      if (versionCalls === 1) {
        throw execaError({ shortMessage: "no version" });
      }
      return { stdout: "2024.05.05" };
    }
    return { stdout: "" };
  };

  const result = await ytdlp.updateYtDlp();
  expect(result.beforeVersion).toBeNull();
  expect(result.afterVersion).toBe("2024.05.05");
});

// prepare-yt-dlp drives the real yt-dlp helpers, so it shares this file's execa
// mock rather than mocking the yt-dlp module (which would break the tests above).
test("prepareYtDlp: logs the version when auto-update is off", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  execaHandler = async () => ({ stdout: "2024.01.01" });
  await expect(
    prepareYtDlp({ YT_DLP_AUTO_UPDATE: false } as never),
  ).resolves.toBeUndefined();
});

test("prepareYtDlp: tolerates a failing probe when auto-update is off", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  execaHandler = async () => {
    throw execaError({ shortMessage: "missing" });
  };
  await expect(
    prepareYtDlp({ YT_DLP_AUTO_UPDATE: false } as never),
  ).resolves.toBeUndefined();
});

test("prepareYtDlp: reports an updated version", async () => {
  process.env["YT_DLP_PATH"] = withPython;
  let v = 0;
  execaHandler = async (_f, args) => {
    if (args.includes("--version")) {
      v++;
      return { stdout: v === 1 ? "2024.01.01" : "2024.02.02" };
    }
    return { stdout: "" };
  };
  await expect(
    prepareYtDlp({ YT_DLP_AUTO_UPDATE: true } as never),
  ).resolves.toBeUndefined();
});

test("prepareYtDlp: notes when already on the current version", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  execaHandler = async (_f, args) => {
    if (args.includes("--version")) {
      return { stdout: "2024.01.01" };
    }
    return { stdout: "" };
  };
  await expect(
    prepareYtDlp({ YT_DLP_AUTO_UPDATE: true } as never),
  ).resolves.toBeUndefined();
});

test("prepareYtDlp: warns when no version is available after an update", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  let v = 0;
  execaHandler = async (_f, args) => {
    if (args.includes("--version")) {
      v++;
      if (v === 1) {
        return { stdout: "2024.01.01" };
      }
      throw execaError({ shortMessage: "gone" });
    }
    throw execaError({ stderr: "self-update failed" });
  };
  await expect(
    prepareYtDlp({ YT_DLP_AUTO_UPDATE: true } as never),
  ).resolves.toBeUndefined();
});

test("prepareYtDlp: continues when the update failed but a version remains", async () => {
  process.env["YT_DLP_PATH"] = withoutPython;
  execaHandler = async (_f, args) => {
    if (args.includes("--version")) {
      return { stdout: "2024.01.01" };
    }
    throw execaError({ stderr: "self-update failed" });
  };
  await expect(
    prepareYtDlp({ YT_DLP_AUTO_UPDATE: true } as never),
  ).resolves.toBeUndefined();
});

test("types a removed track distinctly from a temporary provider failure", async () => {
  execaHandler = async () => {
    throw execaError({ stderr: "[soundcloud] HTTP Error 410: Gone" });
  };
  await expect(
    ytdlp.getSoundCloudMediaSource("https://soundcloud.com/u/gone"),
  ).rejects.toBeInstanceOf(ytdlp.YtDlpMediaUnavailableError);

  execaHandler = async () => {
    throw execaError({ stderr: "[soundcloud] HTTP Error 503" });
  };
  await expect(
    ytdlp.getSoundCloudMediaSource("https://soundcloud.com/u/available"),
  ).rejects.not.toBeInstanceOf(ytdlp.YtDlpMediaUnavailableError);
});

test("hydrates sparse SoundCloud entries in order, dropping removed entries", async () => {
  const playlistUrl = "https://soundcloud.com/user/sets/set";
  const first = "https://soundcloud.com/user/first";
  const removed = "https://soundcloud.com/user/gone";
  const last = "https://soundcloud.com/user/last";
  const requests: string[] = [];
  execaHandler = async (_file, args) => {
    const url = args.at(-1) ?? "";
    requests.push(url);
    if (url === playlistUrl) {
      return {
        stdout: JSON.stringify({
          entries: [
            null,
            { url: first },
            { url: removed },
            { url: last, title: "Last", duration: 20 },
          ],
        }),
      };
    }
    if (url === removed) {
      throw execaError({ stderr: "[soundcloud] HTTP Error 404: Not Found" });
    }
    return {
      stdout: JSON.stringify({
        url: "https://media.example/signed",
        title: "First",
        duration: 45,
      }),
    };
  };
  const result = await ytdlp.getSoundCloudSongs(playlistUrl, 4);
  expect(
    result.tracks.map(({ url, title, duration }) => ({ url, title, duration })),
  ).toEqual([
    { url: first, title: "First", duration: 45 },
    { url: last, title: "Last", duration: 20 },
  ]);
  expect(requests).toEqual([playlistUrl, first, removed]);
});

test("tries the format probe once and preserves the provider's availability time", async () => {
  const flags: string[] = [];
  execaHandler = async (_bin, args) => {
    flags.push(args[0] ?? "");
    if (args[0] === "--check-formats") {
      throw execaError({ stderr: "Requested format is not available" });
    }
    return {
      stdout: JSON.stringify({
        url: "https://media.example/audio",
        available_at: 2_000_000_000,
      }),
    };
  };
  const media = await ytdlp.getYouTubeMediaSource("abcdefghijk");
  expect(flags).toEqual(["--check-formats", "--no-check-formats"]);
  expect(media.availableAt).toBe(2_000_000_000);
});

test("YouTube authentication uses a private disposable copy and omits it for public fallback and SoundCloud", async () => {
  const key = "YT_DLP_COOKIES_PATH";
  const previous = process.env[key];
  const source = path.join(root, "synthetic-source.txt");
  writeFileSync(source, "auth-fixture");
  process.env[key] = source;

  let tempFile: string | undefined;
  const calls: string[][] = [];
  execaHandler = async (_file, args) => {
    calls.push(args);
    const index = args.indexOf("--cookies");
    if (index !== -1) {
      tempFile = args[index + 1]!;
      expect(tempFile).not.toBe(source);
      expect(readFileSync(tempFile, "utf8")).toBe("auth-fixture");
      if (process.platform !== "win32") {
        expect(statSync(tempFile).mode & 0o777).toBe(0o600);
        expect(statSync(path.dirname(tempFile)).mode & 0o777).toBe(0o700);
      }
    }
    return { stdout: JSON.stringify({ url: "https://media.example/audio" }) };
  };
  try {
    await ytdlp.getYouTubeMediaSource("abcdefghijk");
    expect(tempFile).toBeDefined();
    expect(existsSync(path.dirname(tempFile!))).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("auth-fixture");
    await ytdlp.getYouTubeMediaSource("abcdefghijk", { useCookies: false });
    await ytdlp.getSoundCloudMediaSource("https://soundcloud.com/example/song");
    expect(calls[1]).not.toContain("--cookies");
    expect(calls[1]).toContain("--ignore-config");
    expect(calls[2]).not.toContain("--cookies");

    execaHandler = async (_file, args) => {
      tempFile = args[args.indexOf("--cookies") + 1];
      throw execaError({ stderr: `sensitive diagnostic: ${tempFile}` });
    };
    await expect(ytdlp.getYouTubeMediaSource("abcdefghijk")).rejects.toThrow(
      /^Authenticated YouTube media extraction failed\.$/,
    );
    expect(existsSync(path.dirname(tempFile!))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test.each(["you're", "you’re", "you are"])(
  "verification is typed and does not repeat the format probe (%s)",
  async (wording) => {
    const extract = mock(async () => {
      throw execaError({
        stderr: `ERROR: [youtube] abcdefghijk: Sign in to confirm ${wording} not a bot. Use --cookies. Requested format is not available`,
      });
    });
    execaHandler = extract;
    const error = await ytdlp
      .getYouTubeMediaSource("abcdefghijk")
      .catch((error) => error);
    expect(error).toBeInstanceOf(ytdlp.YouTubeVerificationError);
    expect(error.message).toContain("try /resume");
    expect(error.message).not.toContain("--cookies");
    expect(error.message).not.toContain("abcdefghijk");
    expect(extract).toHaveBeenCalledTimes(1);
  },
);

test("authenticated verification retains its safe type and never retries without cookies", async () => {
  const key = "YT_DLP_COOKIES_PATH";
  const previous = process.env[key];
  const source = path.join(root, "verification-fixture.txt");
  writeFileSync(source, "auth-fixture");
  process.env[key] = source;
  let tempFile: string | undefined;
  const extract = mock(async (_file: string, args: string[]) => {
    expect(args).toContain("--cookies");
    tempFile = args[args.indexOf("--cookies") + 1];
    throw execaError({
      stderr: `Sign in to confirm you’re not a bot. sensitive diagnostic: ${tempFile}`,
    });
  });
  execaHandler = extract;
  try {
    const error = await ytdlp
      .getYouTubeMediaSource("abcdefghijk")
      .catch((error) => error);
    expect(error).toBeInstanceOf(ytdlp.YouTubeVerificationError);
    expect(error.message).not.toContain(tempFile!);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(existsSync(tempFile!)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("auth-fixture");
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});
