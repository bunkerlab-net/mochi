import { expect, test } from "bun:test";
import { safeErrorDetail } from "../../src/utils/safe-error-detail.js";

test("redacts signed URLs and credentials without losing context", () => {
  const error = new Error(
    "Download failed https://media.invalid/audio?sig=sensitive\nAuthorization: Bearer private\napi_key=abc\nCookie: session=123",
  );
  const safe = safeErrorDetail(error);
  expect(safe).toContain("Download failed [URL]");
  for (const value of ["sensitive", "Bearer private", "=abc", "session=123"]) {
    expect(safe).not.toContain(value);
  }
  expect(safe).not.toContain("\n");
});

test("caps error detail and supplies a default", () => {
  expect(safeErrorDetail(" ")).toBe("unknown error");
  expect(safeErrorDetail("x".repeat(700))).toHaveLength(500);
});
