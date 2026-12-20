import { expect, test } from "bun:test";
import { trimTrackEdges } from "../../src/utils/trim-track-edges.js";

test("clips SponsorBlock source timestamps to a chapter and merges nested segments", () => {
  const song = { offset: 60, length: 40, title: "chapter" };
  const result = trimTrackEdges(song, [
    { startTime: 58, endTime: 65 },
    { startTime: 61, endTime: 63 },
    { startTime: 94, endTime: 105 },
    { startTime: 110, endTime: 115 },
  ]);
  expect(result).toEqual({ offset: 65, length: 29, title: "chapter" });
  expect(song.offset).toBe(60);
});

test("ignores malformed, interior and fully covering segments", () => {
  const track = { offset: 10, length: 20 };
  expect(
    trimTrackEdges(track, [
      { startTime: Number.NaN, endTime: 30 },
      { startTime: 12, endTime: 8 },
      { startTime: 16, endTime: 19 },
    ]),
  ).toEqual(track);
  expect(trimTrackEdges(track, [{ startTime: 9, endTime: 31 }])).toBe(track);
});
