# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Avoid repeated rejected YouTube extractions during voice join and next-track preparation. Keep a track paused if YouTube requires verification; try `/resume` when access returns.
- Add `BOT_DEAFEN=true` to join deafened and skip speech detection and automatic volume reduction, without changing saved server settings.
- Disable public session recaps by default, including after restart. Listening history remains in SQLite; opt in with `SESSION_RECAP=true`.
- Update stable dependencies and development tooling, including patched transitive versions of tar and esbuild.

## [3.3.0] - 2026-12-20

- Add a `/playnow` command that jumps a song to the front of the queue and starts it immediately, skipping the current track. It takes the same query (with autocomplete) and optional `shuffle`/`split` options as `/play`; on an empty or idle queue it simply starts the requested song instead of skipping past it.
- Skipping while paused now continues playback: `/skip`, `/next`, and `/playnow` start the next track (or an autoplay pick at the end of the queue) even when the player was paused, instead of stopping.
- Accept YouTube and YouTube Music channel links in `/play`: pasting a link such as `https://music.youtube.com/channel/UC17Plu6pe6IJVXUttD2uIWA` now queues that channel's (or artist's) tracks instead of searching YouTube for the URL text. Tracks come from the channel's uploads, newest first, capped by the server's `playlist-limit` setting (Mochi says so in its reply when the cap is hit).
- Fix YouTube playlists that contain private or deleted videos queueing the same tracks repeatedly: YouTube counts those videos in the playlist total but never returns them, so Mochi kept re-requesting the first page trying to reach the count. It now stops when YouTube reports no further pages.
- Add a `mix` option to `/play` and `/playnow`: `mix:true` queues the resolved track followed by that track's YouTube mix (radio), filling up to the server's `playlist-limit`, so a dynamic playlist starts right away instead of when the queue runs dry. A mix comes from a single video, so a query that resolves several tracks keeps the first as the seed; non-YouTube tracks, a limit with no room, and videos without a mix all say so in the reply.
- Add an `autoplay` option to `/play` and `/playnow`: `autoplay:true|false` overrides the server's autoplay setting for the current session only. With no override set the server setting applies, and once you set one it sticks for the rest of the session, so a later `/play` that omits the option keeps it. The override is dropped when the session ends (`/stop`, or Mochi leaving an empty voice channel), while `/disconnect` keeps it along with the queue.
- Add a shared player with playback and queue controls. Use `/now-playing` to open it in Discord; private queue confirmations stay private.
- Keep listening history and its Discord message links across restarts, alongside Mochi’s existing queue recovery.
- Improve playback reliability for stalled Discord voice joins and interrupted streams. A failed voice join no longer changes the queue.
- Improve YouTube and SoundCloud handling with bounded retries, clearer unavailable-track errors, and support for `snd.sc` links. Self-hosters can optionally mount a YouTube cookies file for authorized playback.


## [3.2.2] - 2026-06-20

- Redesign `/config`: the ten separate `/config set-*` subcommands are replaced by a single `/config set <key> <value>`, and `/config get <key>` now shows one setting's current value, accepted input, and how to change it (omit the key to list everything). Settings are picked from a dropdown of keys, and `set` accepts friendly values such as `true`/`false`/`yes`/`no` for toggles with clear validation errors. All `/config` replies are now private (ephemeral), so viewing or changing settings no longer posts to the channel.
- Remove the `/autoplay` command in favor of `/config set autoplay true|false`, so every per-server setting is managed through `/config`. Autoplay behavior is unchanged and remains on by default.
- Add a `/help` command that lists every available command and its description in a private (ephemeral) reply. The list is generated from the live command registry, so it always reflects the commands that are actually installed.
- Align the bot's persona and branding with Mochi's East-Asian theme: reword user-facing replies (the error prefix `ope` becomes `aiya`, the `u betcha` confirmations become `hai`, and the `/clear`, `/pause`, and `/resume` flavor text is rethemed), rename the Compose data directory from `muse/` to `mochi/`, and replace the logo with a new mochi `logo.svg`.

## [3.2.1] - 2026-06-16

- Improve autoplay variety: instead of preferring Last.fm and only falling back to YouTube's radio mix, Mochi now gathers related tracks from both sources together (when `LASTFM_API_KEY` is set), de-duplicates across them, and shuffles the combined results before queuing. This blends the two recommendation styles and keeps refills varied; tracks already in the queue are still never repeated.
- Remember the queue and voice channel across restarts: Mochi saves each server's queue, playback position, and current voice channel, so a restart or crash no longer loses your music. When it comes back online it rejoins the channel it was in and resumes the current track from where it left off. `/stop` still clears the queue and disconnects; `/disconnect` leaves the channel but keeps the queue, so a later `/play` or `/join` resumes it.
- Add `/join` and its alias `/summon`: pull Mochi into your current voice channel on demand. If the queue already has music it starts playing immediately; otherwise it waits in the channel.
- Fix `/next` erroring out instead of skipping: command aliases that extend another command (like `/next` and `/summon`) now declare their injected constructor, so the player is wired up correctly through the DI container.
- Reduce audio dropouts on unreliable connections: Mochi now buffers a short cushion before playback starts and recovers from brief network stalls by reconnecting on dropped, failed, or timed-out streams, rather than treating a momentary interruption as the end of the track and skipping it.
- Lower CPU use during playback: when playing at full volume with the 'lower volume when people speak' option disabled, Mochi now passes audio straight through instead of re-encoding every frame. Adjusting the volume or enabling that option automatically restores full processing, so both continue to work.

## [3.2.0] - 2026-06-15

- Add SoundCloud support: paste a SoundCloud track, set, or user-profile link into `/play` and Mochi streams the actual SoundCloud audio directly (resolved via `yt-dlp`, the same engine used for YouTube). No extra configuration or API keys are required.

## [3.1.1] - 2026-06-15

- Fix `/seek` and `/fseek` mis-reading durations that combine a unit with a trailing number (e.g. `1m30`): such input was truncated to the leading number (1 second) instead of being parsed (90 seconds). Only a bare number is now treated as a seconds value; everything else is parsed as a duration.

## [3.1.0] - 2026-06-14

- Add autoplay: when the queue empties, Mochi finds music similar to the last track and keeps playing instead of going silent. It is enabled by default and can be toggled per-server with the new `/autoplay` command. Similar tracks come from [Last.fm](https://www.last.fm/api) when the optional `LASTFM_API_KEY` is set (resolved to playable YouTube videos), and otherwise from YouTube's auto-generated radio mix, which needs no extra configuration. Autoplay also keeps playing when `/skip` empties the queue, and honors the `autoAnnounceNextSong` setting when announcing new tracks.

## [3.0.2] - 2026-06-14

- Route all startup and runtime output through the logger: the banner, database-migration progress, the Discord connection/ready messages, and per-command activity now go through pino instead of `console.log`/`ora` spinners, and dotenv's own startup banner is suppressed. Every line is now consistently formatted and parseable under `LOG_FORMAT`.
- Add graceful shutdown: on `SIGINT`/`SIGTERM` the bot logs the signal, leaves any active voice channels, closes the Discord connection, and exits cleanly.
- Shrink the runtime Docker image by installing production-only dependencies, so dev tooling (TypeScript, Biome, release tooling, type packages) is no longer shipped in the published image.
- Migrate the data layer from Prisma to [Drizzle ORM](https://orm.drizzle.team) on Bun's built-in `bun:sqlite`, dropping the Prisma query engine, the Prisma CLI, and the libSQL client. This removes roughly 270 MB from the image and runs migrations in-process at startup instead of shelling out. Existing databases are adopted automatically with no data loss, and stored dates remain byte-compatible. Note: a remote libSQL/Turso `DATABASE_URL` is no longer supported (the database is a local SQLite file); a pre-Prisma (Sequelize) database must first be upgraded with a 3.0.1-or-earlier release.
- Remove unused dependencies (`@distube/ytdl-core`, `@distube/ytsr`, `ytsr`, `delay`, `node-emoji`, `p-event`, `p-limit`, `sync-fetch`) left over from earlier YouTube and utility code, the deprecated `@types/libsodium-wrappers` stub, and stale type packages (`@types/bluebird`, `@types/ms`, `@types/validator`, `@types/node-emoji`).

## [3.0.1] - 2026-06-14

- Fix chapter splitting (`/play … split: true`): only the first chapter played because every chapter shared one cache entry keyed by the video URL; cache keys are now segment-aware (URL + offset + length).
- Fix "The application did not respond" when skipping or resuming into a slow or unplayable track: `/skip`, `/next`, `/unskip`, and `/resume` now defer the interaction before resolving media, and an unplayable track is skipped to the next one instead of surfacing a spurious error (this also makes automatic queue advancement resilient to bad tracks).
- Fix `/skip` (and `/unskip`/`/seek`) advancing an extra track: deliberately stopping the current stream to start a new one fired the queue's auto-advance handler a second time. The handler is now detached before the switch, so skipping moves exactly as far as requested.
- Add structured logging via [pino](https://getpino.io), configurable with `LOG_FORMAT` (`plain` default, `json`, or `ecs`) and `LOG_LEVEL` (`info` default). Command invocations, queue and track changes, and playback or media-extraction failures now surface in logs by default instead of being silent; verbose per-component detail is available at `LOG_LEVEL=debug`.
- Build and publish a multi-arch pre-release image to `ghcr.io/bunkerlab-net/mochi:edge` (and `:sha-<commit>`) on every push to `master`, so changes can be tested before a release.

## [3.0.0] - 2026-06-14

- Rebrand from Muse to Mochi and migrate to a Bun-native stack: Bun 1.3.14 (runtime, package manager, and bundler) on Node.js 24 and TypeScript 6, replacing yarn.
- Migrate the data layer to Prisma 7 with the Rust-free client and the libSQL driver adapter.
- Switch developer tooling to Biome (replacing ESLint) and `hk` git hooks (replacing Husky).
- Run the Docker image as the non-root `bun` user and publish multi-arch (`linux/amd64` and `linux/arm64`) images only to `ghcr.io/bunkerlab-net/mochi`, built natively on pinned runners with layer caching.
- Fix containerized playback on `linux/arm64` by correcting the `@discordjs/opus` source build and loading the `@snazzah/davey` voice binding from `node_modules` at runtime.
- Replace deprecated discord.js APIs (`ready` → `clientReady` and `ephemeral` → message flags).

## [2.11.5] - 2026-06-04

- Fix queue-empty crashes when auto-announce is enabled or playback ends without a next song.
- Fix Spotify autocomplete and token refresh failures so Spotify API errors do not terminate the bot.
- Harden release, PR snapshot, and `yt-dlp` refresh workflow maintenance.

## [2.11.4] - 2026-04-26

- Add optional `YT_DLP_AUTO_UPDATE` startup refresh support and startup `YT_DLP_VERSION` logging.
- Add scheduled, manual, and release-triggered GHCR image refreshes for the latest `yt-dlp`.
- Improve Docker `yt-dlp` path handling so bundled installs remain overrideable and updateable.
- Restore PR snapshot image comments and artifact paths.
- Refresh GitHub Actions runtimes.

## [2.11.3] - 2026-04-24

- Improve YouTube format fetching fallback by retrying with both watch URL and video ID inputs.
- Improve YouTube playback reliability by resolving playable media URLs with `yt-dlp`.
- Include `yt-dlp` in the Docker image and document `YT_DLP_PATH` for direct Node.js installs.
- Improve Discord voice connection reliability by waiting for the voice connection to become ready before playback.
- Upgrade `@discordjs/voice` to pick up current Discord voice transport support.
- Avoid disconnecting during voice connection handshakes when guild voice state updates arrive.

## [2.11.2] - 2026-03-29

- Improve YouTube playback reliability by updating ytdl-core and normalizing getInfo input

## [2.11.1] - 2025-04-07

- Revert Dockerfile to inherit dependencies image from base image

## [2.11.0] - 2025-03-31

- Updated ytdl-core to 4.16.5 distubejs/ytdl-core@4.15.9...4.16.6 which includes distubejs/ytdl-core@1f57d78 fixing the sig parsing
- ytdl-core dropped node 18 support distubejs/ytdl-core@60f0ab1 so updated to latest Node LTS 22
- Updated to @discordjs/opus v0.10.0 for Node 22 support
- Updated to @discordjs/voice v0.18.0 to remove support for depricated encryption https://github.com/discordjs/discord.js/releases/tag/%40discordjs%2Fvoice%400.18.0

## [2.10.1] - 2025-01-28

- Remove Spotify requirement
- Dependency update

## [2.10.0] - 2024-11-04

- New `/config set-reduce-vol-when-voice` command to automatically turn down the volume when people are speaking in the channel
- New `/config set-reduce-vol-when-voice-target` command to set the target volume percentage (0-100) when people are speaking in the channel
- Support for using only YouTube, spotify credentials are now optional.
- Dependency update (Additional downgrade for p-queue)

## [2.9.5] - 2024-10-29

- Dependency update
- Pull request #1040 merged (Used incorrect PR number, apoligies)

## [2.9.4] - 2024-08-28

### Added

- An optional `page-size` to `/queue` command
- Add `default-queue-page-size` setting

## [2.9.3] - 2024-08-19

### Fixed

- bumped @discordjs/voice
- bumped @distube/ytdl-core

## [2.9.2] - 2024-08-18

### Changed

- Muse has new maintainers! I ([@codetheweb](https://github.com/codetheweb)) am stepping aside as I haven't used Muse myself for a few years and haven't been able to spend as much time on Muse as I'd like. See [this issue](https://github.com/museofficial/muse/issues/1063) for details. Welcome @museofficial/maintainers!
- This repository has been moved to museofficial/muse.
- Docker images are now published to `ghcr.io/museofficial/muse`. **Please update your image source if you use Docker**.

## [2.9.1] - 2024-08-04

### Fixed

- bumped ytdl-core

## [2.9.0] - 2024-07-17

### Added

- A `skip` option to the `/play` command

### Fixed

- Fixed playback issue
- Audioplayer not stopping properly

## [2.8.1] - 2024-04-28

### Fixed

- Fixed import issue that broke Muse inside of Docker. Thanks @sonroyaalmerol!

## [2.8.0] - 2024-04-28

### Added

- SponsorBlock is now supported as an opt-in feature and will skip non-music segments of videos when possible. Check the readme for config details. Thanks @Charlignon!
- There's a new config setting to make Muse responses when adding items to the queue visible only to the requester. Thanks @Sheeley7!

## [2.7.1] - 2024-03-18

### Changed

- Reduced Docker image size

## [2.7.0] - 2024-03-12

### Added 🔊

- A `/volume` command is now available.
- Set the default volume with `/config set-default-volume`

## [2.6.0] - 2024-03-03

### Added

- Muse can now auto-announce new tracks in your voice channel on the transition of a new track. Use `/config set-auto-announce-next-song True` to enable.

## [2.5.0] - 2024-01-16

### Added

- Added `/loop-queue`

## [2.4.4] - 2023-12-21

- Optimized Docker container to run JS code directly with node instead of yarn, npm and tsx. Reduces memory usage.

## [2.4.3] - 2023-09-10

### Fixed

- Switched ytdl-core to patched version

## [2.4.2] - 2023-08-12

### Fixed

- Bumped node-ytsr ([#948](https://github.com/codetheweb/muse/issues/948))

## [2.4.1] - 2023-07-23

### Fixed

- Autocomplete suggestion search for `favorites use` command is no longer case-sensitive
- Autocomplete suggestion results for `favorites use` could return >25 results which Discord's API does not support

## [2.4.0] - 2023-07-19

### Added

- Pagination to the output of the `favorites list` command

### Fixed

- Favorites list exceeding Discord's size limit could not be
  viewed ([#606](https://github.com/codetheweb/muse/issues/606))

## [2.3.1] - 2023-07-18

### Fixed

- Bumped ytdl-core

## [2.3.0] - 2023-05-13

### Added

- Muse now normalizes playback volume across tracks. Thanks to @UniversalSuperBox for sponsoring this feature!

### Fixed

- Fixed a bug where tracks wouldn't be cached

## [2.2.4] - 2023-04-17

### Fixed

- Bumped ytdl-core

## [2.2.3] - 2023-04-04

- Updated ytsr dependency to fix (reading 'reelPlayerHeaderRenderer') error

## [2.2.2] - 2023-03-18

### Changed

- Removed youtube.ts package

## [2.2.1] - 2023-03-04

### Fixed

- Fixed all lint errors
- Create the guild settings when not found instead of returning an error
- Add temporary workaround to avoid VoiceConnection being stuck in signalling state

## [2.2.0] - 2023-02-26

### Added

- Added a '/replay' to restart the current song. Alias for '/seek time: 0'

## [2.1.9] - 2023-02-14

### Fixed

- Queueing a YouTube playlist sometimes resulted in an infinite loop

## [2.1.8] - 2023-02-09

### Changed

- Minor message improvements

## [2.1.7] - 2022-09-19

### Fixed

- Bumped ytdl-core

## [2.1.6] - 2022-08-26

### Changed

- Now uses the `slim` variant of the official Node image to reduce image size by ~300 MB

## [2.1.5] - 2022-08-26

### Fixed

- Bumped ytdl-core

## [2.1.4] - 2022-08-19

### Fixed

- Switch from emso to [tsx](https://github.com/esbuild-kit/tsx) to fix ESM loader bug with recent Node.js versions

## [2.1.3] - 2022-08-08

### Fixed

- Cache files are now correctly created

## [2.1.2] - 2022-08-04

### Fixed

- Bot status is working again

### Changed

- Bumped dependencies

## [2.1.1] - 2022-07-16

### Fixed

- Retry refreshing Spotify access token if a request fails (should fix https://github.com/codetheweb/muse/issues/719)

## [2.1.0] - 2022-06-25

- `/loop` command that plays the current song on loop

## [2.0.4] - 2022-05-16

### Fixed

- Bad import

## [2.0.3] - 2022-05-15

### Changed

- Bumped dependencies
- Add tini to Docker image to reap zombie processes

## [2.0.2] - 2022-05-14

### Changed

- Fully remove `/config set-role`

## [2.0.1] - 2022-05-13

### Changed

- Fixed message sent on guild invite to better reflect new permission system

## [2.0.0] - 2022-05-13

### Changed

- Migrated to the v10 API
- Command permissions are now configured differently: you can now configure permissions in Discord's UI rather than through the bot. See the [wiki page](https://github.com/codetheweb/muse/wiki/Configuring-Bot-Permissions) for details.
- 🚨 when you upgrade to this version, the role you manually set with `/config set-role` will no longer be respected. Check the above link for how to re-configure permissions.

## [1.9.0] - 2022-04-23

### Changed

- `/move` command now shows the track that was moved and its position

### Fixed

- Fixed a case-sensitive import issue

### Added

- Added a `/next` alias for `/skip`

## [1.8.2] - 2022-03-27

### Fixed

- `/fseek` now works again

## [1.8.1] - 2022-03-26

### Changed

- Reduced image size

## [1.8.0] - 2022-03-24

### Added

- Added a configurable bot status with user defined activities

### Fixed

- Error messages consistently show as `🚫 ope: error`

## [1.7.0] - 2022-03-19

### Added

- Added a `/move` command to change position of tracks
- Added a `/now-playing` command to show the current track without the full queue embed

## [1.6.2] - 2022-03-17

### Fixed

- There are no longer FFMPEG orphan processes after listening to a livestream

## [1.6.1] - 2022-03-15

### Fixed

- The duration of live YouTube streams is now correctly formatted again
- Queueing massive YouTube playlists (4000+ tracks) now works

## [1.6.0] - 2022-03-13

### Changed

- Now uses [esmo](https://github.com/antfu/esno) so we don't have to build
- `/seek` and `/fseek` can now be given duration strings. For example, `1m` and `2m 15s` work. If the input consists only of numbers, Muse will treat it as the number of seconds to advance (backwards-compatible behavior).

## [1.5.0] - 2022-03-12

### Changed

- Muse will now allow the member who invited Muse to set config options. For this to work, the View Audit Logs permission must be given when inviting Muse. If it isn't given, Muse still works and will contact the owner instead for initial setup.

## [1.4.1] - 2022-03-12

### Changed

- Bumped dependencies (really just wanted to test some workflows :))

## [1.4.0] - 2022-03-12

### Added

- Muse can now HTTP stream live audio files (see #396)

## [1.3.0] - 2022-03-09

### Added

- `/play` has a new `split` option that will split queued YouTube videos into chapters, if the video has them
- `/resume` command to resume playback

### Changed

- `query` is now a required parameter from `/play`

### Removed

- `/play` cannot resume the playback anymore since `query` is now required

## [1.2.0] - 2022-02-24

### Added

- `/stop` command to disconnect and clear the queue

## [1.1.2] - 2022-02-21

### Changed

- Bumped dependencies

## [1.1.1] - 2022-02-12

### Fixed

- `/config set-wait-after-queue-empties` now works (fixed typo)

## [1.1.0] - 2022-02-11

### Changed

- Muse now stays in a voice channel after the queue finishes for 30 seconds by default. This behavior can be changed with `/config set-wait-after-queue-empties`.

## [1.0.0] - 2022-02-05

### Changed

- Migrated to [Slash Commands](https://support.discord.com/hc/en-us/articles/1500000368501-Slash-Commands-FAQ)
- Upgrading **will cause unavoidable data loss**. Because slash commands work differently, **all shortcuts will be lost**. Functionality similar to shortcuts is provided by the `/favorites` command.
- Because slash commands require different permissions, **you must kick Muse and re-add Muse to your server** before you can use the bot.

## [0.5.4] - 2022-02-01

### Fixed

- Prisma no longer causes a crash when running on Windows

## [0.5.3] - 2022-02-01

### Changed

- Environment variable values are now trimmed (whitespace is removed)

## [0.5.2] - 2022-01-29

### Fixed

- Playing livestreams now works again

## [0.5.1] - 2022-01-25

### Fixed

- Queueing Spotify playlists could sometimes fail when a song wasn't found on YouTube

## [0.5.0] - 2022-01-21

### Changed

- Queue embeds are now more detailed and appear when resuming playback. Thanks @bokherus!

## [0.4.0] - 2022-01-17

### Added

- Playlists can now be shuffled as they are added to the queue, using the `shuffle` option to `play`.

## [0.3.2] - 2022-01-17

### Fixed

- The SQLite database path is now correctly generated on Windows

### Changed

- Track lookups no longer fail silently (error is returned and logged)

## [0.3.1] - 2022-01-06

### Fixed

- Prisma client and migrations are no longer broken in built Docker images

## [0.3.0] - 2022-01-05

### Changed

- Migrated from Sequelize to Prisma. (#456)
- Bumped dependencies

## [0.2.1] - 2021-12-18

### Added

- [release-it](https://www.npmjs.com/package/release-it): makes it easier to generate new tags and releases

## [0.2.0]

### Added

- A custom track limit can now be set when queueing playlists from Spotify (default stays at 50). See #370.

## [0.1.1]

### Fixed

- Fixes a race condition in the file cache service (see #420)

## [0.1.0]

### Added

- Initial release

[Unreleased]: https://github.com/bunkerlab-net/mochi/compare/v3.3.0...HEAD
[3.3.0]: https://github.com/bunkerlab-net/mochi/compare/v3.2.2...v3.3.0
[3.2.2]: https://github.com/bunkerlab-net/mochi/compare/v3.2.1...v3.2.2
[3.2.1]: https://github.com/bunkerlab-net/mochi/compare/v3.2.0...v3.2.1
[3.2.0]: https://github.com/bunkerlab-net/mochi/compare/v3.1.1...v3.2.0
[3.1.1]: https://github.com/bunkerlab-net/mochi/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/bunkerlab-net/mochi/compare/v3.0.2...v3.1.0
[3.0.2]: https://github.com/bunkerlab-net/mochi/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/bunkerlab-net/mochi/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/bunkerlab-net/mochi/compare/v2.11.5...v3.0.0
[2.11.5]: https://github.com/museofficial/muse/compare/v2.11.4...v2.11.5
[2.11.4]: https://github.com/museofficial/muse/compare/v2.11.3...v2.11.4
[2.11.1]: https://github.com/museofficial/muse/compare/v2.11.0...v2.11.1
[2.11.0]: https://github.com/museofficial/muse/compare/v2.10.1...v2.11.0
[2.10.1]: https://github.com/museofficial/muse/compare/v2.10.0...v2.10.1
[2.10.0]: https://github.com/museofficial/muse/compare/v2.9.5...v2.10.0
[2.9.5]: https://github.com/museofficial/muse/compare/v2.9.4...v2.9.5
[2.9.4]: https://github.com/codetheweb/muse/compare/v2.9.3...v2.9.4
[2.9.3]: https://github.com/codetheweb/muse/compare/v2.9.2...v2.9.3
[2.9.2]: https://github.com/codetheweb/muse/compare/v2.9.1...v2.9.2
[2.9.1]: https://github.com/codetheweb/muse/compare/v2.9.0...v2.9.1
[2.9.0]: https://github.com/codetheweb/muse/compare/v2.8.1...v2.9.0
[2.8.1]: https://github.com/codetheweb/muse/compare/v2.8.0...v2.8.1
[2.8.0]: https://github.com/codetheweb/muse/compare/v2.7.1...v2.8.0
[2.7.1]: https://github.com/codetheweb/muse/compare/v2.7.0...v2.7.1
[2.7.0]: https://github.com/codetheweb/muse/compare/v2.6.0...v2.7.0
[2.6.0]: https://github.com/codetheweb/muse/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/codetheweb/muse/compare/v2.4.4...v2.5.0
[2.4.4]: https://github.com/codetheweb/muse/compare/v2.4.3...v2.4.4
[2.4.3]: https://github.com/codetheweb/muse/compare/v2.4.2...v2.4.3
[2.4.2]: https://github.com/codetheweb/muse/compare/v2.4.1...v2.4.2
[2.4.1]: https://github.com/codetheweb/muse/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/codetheweb/muse/compare/v2.3.1...v2.4.0
[2.3.1]: https://github.com/codetheweb/muse/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/codetheweb/muse/compare/v2.2.4...v2.3.0
[2.2.4]: https://github.com/codetheweb/muse/compare/v2.2.3...v2.2.4
[2.2.3]: https://github.com/codetheweb/muse/compare/v2.2.2...v2.2.3
[2.2.2]: https://github.com/codetheweb/muse/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/codetheweb/muse/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/codetheweb/muse/compare/v2.1.9...v2.2.0
[2.1.9]: https://github.com/codetheweb/muse/compare/v2.1.8...v2.1.9
[2.1.8]: https://github.com/codetheweb/muse/compare/v2.1.7...v2.1.8
[2.1.7]: https://github.com/codetheweb/muse/compare/v2.1.6...v2.1.7
[2.1.6]: https://github.com/codetheweb/muse/compare/v2.1.5...v2.1.6
[2.1.5]: https://github.com/codetheweb/muse/compare/v2.1.4...v2.1.5
[2.1.4]: https://github.com/codetheweb/muse/compare/v2.1.3...v2.1.4
[2.1.3]: https://github.com/codetheweb/muse/compare/v2.1.2...v2.1.3
[2.1.2]: https://github.com/codetheweb/muse/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/codetheweb/muse/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/codetheweb/muse/compare/v2.0.4...v2.1.0
[2.0.4]: https://github.com/codetheweb/muse/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/codetheweb/muse/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/codetheweb/muse/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/codetheweb/muse/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/codetheweb/muse/compare/v1.9.0...v2.0.0
[1.9.0]: https://github.com/codetheweb/muse/compare/v1.8.2...v1.9.0
[1.8.2]: https://github.com/codetheweb/muse/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/codetheweb/muse/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/codetheweb/muse/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/codetheweb/muse/compare/v1.6.2...v1.7.0
[1.6.2]: https://github.com/codetheweb/muse/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/codetheweb/muse/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/codetheweb/muse/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/codetheweb/muse/compare/v1.4.1...v1.5.0
[1.4.1]: https://github.com/codetheweb/muse/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/codetheweb/muse/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/codetheweb/muse/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/codetheweb/muse/compare/v1.1.2...v1.2.0
[1.1.2]: https://github.com/codetheweb/muse/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/codetheweb/muse/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/codetheweb/muse/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/codetheweb/muse/compare/v0.5.4...v1.0.0
[0.5.4]: https://github.com/codetheweb/muse/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/codetheweb/muse/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/codetheweb/muse/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/codetheweb/muse/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/codetheweb/muse/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/codetheweb/muse/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/codetheweb/muse/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/codetheweb/muse/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/codetheweb/muse/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/codetheweb/muse/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/codetheweb/muse/releases/tag/v0.2.0
[0.1.1]: https://github.com/codetheweb/muse/releases/tag/v0.1.1
[0.1.0]: https://github.com/codetheweb/muse/releases/tag/v0.1.0
[2.11.3]: https://github.com/museofficial/muse/compare/v2.11.1...v2.11.3
