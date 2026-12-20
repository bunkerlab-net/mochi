import type { Readable, Writable } from "node:stream";

/** Cache only bytes from a successfully completed transcode. */
export function cacheTranscode(
  input: Readable,
  output: Writable,
  producer: { on(event: "end" | "error", listener: () => void): unknown },
): () => void {
  let transcoded = false;
  let drained = false;
  let abandoned = false;

  const commit = () => {
    if (!abandoned && transcoded && drained && !output.writableEnded) {
      output.end();
    }
  };
  const discard = () => {
    if (!abandoned && !output.writableEnded) {
      abandoned = true;
      input.destroy();
      output.destroy();
    }
  };

  producer.on("end", () => {
    transcoded = true;
    commit();
  });
  producer.on("error", discard);
  input.on("end", () => {
    drained = true;
    commit();
  });
  input.on("error", discard);
  output.on("error", discard);
  input.pipe(output, { end: false });

  return discard;
}
