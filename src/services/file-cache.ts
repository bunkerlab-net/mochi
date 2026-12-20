import { randomUUID } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { asc, eq, gt, sum } from "drizzle-orm";
import { inject, injectable } from "inversify";
import PQueue from "p-queue";
import { db } from "../db/index.js";
import { type FileCache, fileCache } from "../db/schema.js";
import { TYPES } from "../types.js";
import logger from "../utils/logger.js";
import type Config from "./config.js";

export interface FileCacheEntry {
  path: string;
  generation: string;
}

@injectable()
export default class FileCacheProvider {
  private static readonly mutations = new PQueue({ concurrency: 1 });
  private static readonly activeWrites = new Set<string>();
  private readonly config: Config;

  constructor(@inject(TYPES.Config) config: Config) {
    this.config = config;
  }

  async getPathFor(hash: string): Promise<string | null> {
    return (await this.getEntryFor(hash))?.path ?? null;
  }

  async getEntryFor(hash: string): Promise<FileCacheEntry | null> {
    return FileCacheProvider.mutations.add(async () => {
      const row = db
        .select()
        .from(fileCache)
        .where(eq(fileCache.hash, hash))
        .get();
      if (!row) {
        return null;
      }

      const cachePath = path.join(this.config.CACHE_DIR, hash);
      const generation = await this.getGeneration(cachePath);
      if (generation === null) {
        db.delete(fileCache).where(eq(fileCache.hash, hash)).run();
        return null;
      }

      db.update(fileCache)
        .set({ accessedAt: new Date() })
        .where(eq(fileCache.hash, hash))
        .run();
      return { path: cachePath, generation };
    });
  }

  async invalidate(hash: string, expectedGeneration: string): Promise<boolean> {
    return FileCacheProvider.mutations.add(async () => {
      const cachePath = path.join(this.config.CACHE_DIR, hash);
      const generation = await this.getGeneration(cachePath);
      if (generation !== expectedGeneration) {
        return false;
      }

      await fs.rm(cachePath, { force: true });
      db.delete(fileCache).where(eq(fileCache.hash, hash)).run();
      return true;
    });
  }

  private async getGeneration(filePath: string): Promise<string | null> {
    try {
      const { dev, ino, size, mtimeNs } = await fs.stat(filePath, {
        bigint: true,
      });
      return `${dev}:${ino}:${size}:${mtimeNs}`;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  /** Destroy rather than end the stream if the producer fails or is cancelled. */
  createWriteStream(hash: string) {
    const tmpPath = path.join(
      this.config.CACHE_DIR,
      "tmp",
      `${hash}-${randomUUID()}`,
    );
    const finalPath = path.join(this.config.CACHE_DIR, hash);
    const stream = createWriteStream(tmpPath, { flags: "wx" });
    FileCacheProvider.activeWrites.add(tmpPath);

    stream.on("error", (error) =>
      logger.warn("file-cache", "cache write failed", error),
    );
    stream.once("close", () => {
      void FileCacheProvider.mutations
        .add(async () => {
          try {
            if (stream.writableFinished && !stream.errored) {
              const { size } = await fs.stat(tmpPath);
              if (size > 0) {
                await fs.rename(tmpPath, finalPath);
                const now = new Date();
                db.insert(fileCache)
                  .values({ hash, accessedAt: now, bytes: size })
                  .onConflictDoUpdate({
                    target: fileCache.hash,
                    set: { accessedAt: now, bytes: size },
                  })
                  .run();
                await this.evictOldest();
              }
            }
          } finally {
            FileCacheProvider.activeWrites.delete(tmpPath);
            await fs.rm(tmpPath, { force: true });
          }
        })
        .catch((error: unknown) =>
          logger.warn("file-cache", "failed to finalize cache write", error),
        );
    });

    return stream;
  }

  /** Reconcile and enforce the size limit at startup. */
  async cleanup(): Promise<void> {
    await FileCacheProvider.mutations.add(async () => {
      const tempDir = path.join(this.config.CACHE_DIR, "tmp");
      for await (const entry of await fs.opendir(tempDir)) {
        const tempPath = path.join(tempDir, entry.name);
        if (entry.isFile() && !FileCacheProvider.activeWrites.has(tempPath)) {
          await fs.rm(tempPath, { force: true });
        }
      }

      await this.removeOrphans();
      await this.evictOldest();
    });
  }

  private async evictOldest() {
    logger.debug("file-cache", "Evicting oldest files...");

    let totalSizeBytes = await this.getDiskUsageInBytes();
    let numOfEvictedFiles = 0;
    // Continue to evict until we're under the limit
    while (totalSizeBytes > this.config.CACHE_LIMIT_IN_BYTES) {
      const oldest = db
        .select()
        .from(fileCache)
        .orderBy(asc(fileCache.accessedAt))
        .limit(1)
        .get();

      if (!oldest) {
        throw new Error(
          "Cache is over its size limit with no indexed file to evict.",
        );
      }
      await fs.rm(path.join(this.config.CACHE_DIR, oldest.hash), {
        force: true,
      });
      db.delete(fileCache).where(eq(fileCache.hash, oldest.hash)).run();
      logger.debug("file-cache", `${oldest.hash} has been evicted`);
      numOfEvictedFiles++;

      totalSizeBytes = await this.getDiskUsageInBytes();
    }

    if (numOfEvictedFiles > 0) {
      logger.debug(
        "file-cache",
        `${numOfEvictedFiles} files have been evicted`,
      );
    } else {
      logger.debug(
        "file-cache",
        `No files needed to be evicted. Total size of the cache is currently ${totalSizeBytes} bytes, and the cache limit is ${this.config.CACHE_LIMIT_IN_BYTES} bytes.`,
      );
    }
  }

  private async removeOrphans() {
    // Check filesystem direction (do files exist on the disk but not in the database?)
    for await (const dirent of await fs.opendir(this.config.CACHE_DIR)) {
      if (dirent.isFile()) {
        const model = db
          .select()
          .from(fileCache)
          .where(eq(fileCache.hash, dirent.name))
          .get();

        if (!model) {
          logger.debug(
            "file-cache",
            `${dirent.name} was present on disk but was not in the database. Removing from disk.`,
          );
          await fs.unlink(path.join(this.config.CACHE_DIR, dirent.name));
        }
      }
    }

    // Check database direction (do entries exist in the database but not on the disk?)
    for await (const model of this.getFindAllIterable()) {
      const filePath = path.join(this.config.CACHE_DIR, model.hash);

      try {
        await fs.access(filePath);
      } catch {
        logger.debug(
          "file-cache",
          `${model.hash} was present in database but was not on disk. Removing from database.`,
        );
        db.delete(fileCache).where(eq(fileCache.hash, model.hash)).run();
      }
    }
  }

  /**
   * Pulls from the database rather than the filesystem,
   * so may be slightly inaccurate.
   * @returns the total size of the cache in bytes
   */
  private async getDiskUsageInBytes() {
    const result = db
      .select({ total: sum(fileCache.bytes) })
      .from(fileCache)
      .get();
    const totalSizeBytes = Number(result?.total ?? 0);

    return totalSizeBytes;
  }

  /**
   * An efficient way to iterate over all rows.
   * @returns an iterable for the result of FileCache.findAll()
   */
  private getFindAllIterable() {
    const limit = 50;
    let previousCreatedAt: Date | null = null;

    let models: FileCache[] = [];

    const fetchNextBatch = async () => {
      models = db
        .select()
        .from(fileCache)
        .where(
          previousCreatedAt
            ? gt(fileCache.createdAt, previousCreatedAt)
            : undefined,
        )
        .orderBy(asc(fileCache.createdAt))
        .limit(limit)
        .all();

      const lastModel = models[models.length - 1];
      if (lastModel) {
        previousCreatedAt = lastModel.createdAt;
      }
    };

    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (models.length === 0) {
              await fetchNextBatch();
            }

            const value = models.shift();
            if (value === undefined) {
              // Must return value here for types to be inferred correctly
              return { done: true, value: null as unknown as FileCache };
            }

            return { value, done: false };
          },
        };
      },
    };
  }
}
