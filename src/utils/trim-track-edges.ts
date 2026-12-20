interface Interval {
  startTime: number;
  endTime: number;
}

/** SponsorBlock timestamps refer to the whole source, not the current chapter. */
export function trimTrackEdges<T extends { offset: number; length: number }>(
  track: T,
  segments: readonly Interval[],
): T {
  const start = track.offset;
  const end = start + track.length;
  const clipped = segments
    .filter(
      ({ startTime, endTime }) =>
        Number.isFinite(startTime) &&
        Number.isFinite(endTime) &&
        startTime < endTime &&
        startTime < end &&
        endTime > start,
    )
    .map(({ startTime, endTime }) => ({
      startTime: Math.max(start, startTime),
      endTime: Math.min(end, endTime),
    }))
    .sort((a, b) => a.startTime - b.startTime);
  const union: Interval[] = [];
  for (const segment of clipped) {
    const last = union.at(-1);
    if (last && segment.startTime <= last.endTime) {
      last.endTime = Math.max(last.endTime, segment.endTime);
    } else {
      union.push(segment);
    }
  }
  const first = union[0];
  const last = union.at(-1);
  const offset =
    first && first.startTime <= start + 2
      ? Math.max(start, Math.floor(first.endTime))
      : start;
  const trimmedEnd = last && last.endTime >= end - 2 ? last.startTime : end;
  // Do not turn a playable chapter into a silent, zero-length queue item.
  if (trimmedEnd <= offset) {
    return track;
  }
  return { ...track, offset, length: trimmedEnd - offset };
}
