/** Keep useful context without leaking signed media URLs, credentials or stacks. */
export function safeErrorDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (
    text
      .replace(/https?:\/\/[^\s<>"')\]]+/gi, "[URL]")
      .replace(
        /\b(authorization|cookie|set-cookie)\b\s*[:=][^\r\n]*/gi,
        "$1: [redacted]",
      )
      .replace(
        /(["']?\b(?:api[-_]?key|key|token|secret)["']?\s*[:=]\s*)(?:["'][^"']*["']|Bearer\s+[^,;\s]+|[^,;\s}\]]+)/gi,
        "$1[redacted]",
      )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500) || "unknown error"
  );
}
