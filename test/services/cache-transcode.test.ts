import { expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { cacheTranscode } from "../../src/services/cache-transcode.js";

test("commits the cache only when both FFmpeg and the reader finish", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const producer = new EventEmitter();
  const chunks: Buffer[] = [];
  output.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  cacheTranscode(input, output, producer);
  const drained = once(input, "end");
  input.end("complete opus fixture");
  await drained;
  expect(output.writableEnded).toBe(false);
  const published = once(output, "finish");
  producer.emit("end");
  await published;
  expect(Buffer.concat(chunks).toString()).toBe("complete opus fixture");
});

test("a failed transcode destroys its incomplete destination", () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const producer = new EventEmitter();
  cacheTranscode(input, output, producer);
  input.write("partial");
  producer.emit("error", new Error("ffmpeg failed"));
  expect(output.destroyed).toBe(true);
  expect(output.writableFinished).toBe(false);
  expect(input.destroyed).toBe(true);
});
