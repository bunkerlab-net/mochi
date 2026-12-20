import type { SongMetadata } from "../services/player.js";

const songKey = ({ source, url, offset, length }: SongMetadata) =>
  JSON.stringify([source, url, offset, length]);

/** Preserve the first request for each source interval; chapters remain distinct. */
export default function uniqueSongs<T extends SongMetadata>(
  songs: readonly T[],
  excluded: readonly SongMetadata[] = [],
): T[] {
  const seen = new Set(excluded.map(songKey));
  return songs.filter((song) => {
    const key = songKey(song);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
