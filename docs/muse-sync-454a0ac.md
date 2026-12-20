# Muse sync: 454a0ac

This sync starts at the Muse 2.11.5 fork point `aa78b82` and targets
`454a0ac7d2704876bd1c9a0fc6e2f04fe25bfcca`. The merge parent records exact
upstream history; the implementation commits reconcile the behavior on top.
Neither a GitHub ahead/behind count nor same-named files prove parity.

| Upstream change | Mochi implementation |
| --- | --- |
| YouTube request concurrency, retry/backoff, unavailable media and public alternate recording | Bounded lookup, bounded renewal and provider availability, public-only matching alternative with account cookies disabled; optional operator-supplied authentication for the original authorized YouTube request. |
| Voice timeout and reconnect, FFmpeg startup and failure cleanup, prefetch | Retry a stalled handshake, retain only current connection/queue ownership, verify audio output before playback, cache only completed transcodes, recover from a stale cache generation, and pre-resolve source URLs. |
| SoundCloud and provider routing | Resolve supported links including `snd.sc`, hydrate sparse flat entries under the playlist cap, retain stable page URLs, and distinguish unavailable media from transient failure. |
| Live playback controls, durable history, recovery and full queue button | Port active session buttons, rendering, post-restart recovery, and permissions; store sessions, entries and history-message bindings in a transactional additive Drizzle migration. |
| Command and display reliability | Preserve request order and avoid mutating the queue when a voice join fails; port seek/skip/replay/resume/favorites/queue/help and autocomplete changes, escaping, bounds and same-entry guards. |
| Session security and privacy | Controls verify permissions and original channel; errors redact credential-bearing values. Mochi retains its existing ephemeral receipt option without creating a public receipt as a side effect. An explicit `/now-playing` can surface the shared player. |
| Snapshot release reliability | Check snapshot artifacts against the originating successful PR and its current merge ref with the trusted default-branch workflow, validate again before publishing, and publish only that PR's preview tag. |

Runtime and storage substitutions are intentional: Bun runs Mochi, Node 26 is
only the supported yt-dlp YouTube JavaScript helper, and Drizzle manages
Mochi's SQLite database. Do not add Prisma/Yarn or replace Mochi's existing
queue restore, autoplay, privacy settings, identifiers, or branding with
Muse's equivalents. The standalone reaction module in the pinned Muse tree
is not registered there; the active controls are buttons. Intermediate UI
variants reverted by Muse before the target are not resurrected.

Verification on a disposable database uses existing settings and queue data
plus migration, recovery, and permission fixtures. It does not prove live
Discord playback. To land with zero commits behind, use an ancestry-preserving
GitHub merge, never squash, then check the actual default branch.
