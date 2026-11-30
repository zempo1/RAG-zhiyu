import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ParsedDocument, PageImageRef, RegionImageRef } from "../../parsed-document";
import { isTransientRequestError } from "../../../../../common/transient-request";
import { VisionOutputError } from "../vision/vision-output";

export interface CachedPage {
  document: ParsedDocument;
  regions: number;
  analysisManifest?: string;
  reactionReadVersion?: string;
  routingVersion?: string;
}
type Asset = PageImageRef | RegionImageRef;
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Raw page-local results, BEFORE cross-page links; disk is the bounded reorder buffer. */
export class ParsedPageCache {
  constructor(
    private readonly directory: string,
    private readonly assetPath: (ref: Asset) => Promise<string | undefined>,
    private readonly validateManifest: (manifest: string) => Promise<boolean> = async () => true,
    private readonly previousPage?: (page: number) => Promise<CachedPage | undefined>,
    private readonly reactionReadVersion?: string,
    private readonly routing?: {
      version: string;
      validatePrevious: (page: CachedPage) => Promise<boolean>;
    },
  ) {}
  private refs(page: CachedPage) {
    const refs = new Map<string, Asset>();
    for (const { location } of page.document.blocks) {
      for (const ref of [location.pageImage, location.regionImage]) {
        if (ref) refs.set(JSON.stringify(ref), ref);
      }
    }
    return refs;
  }
  async read(page: number): Promise<CachedPage | undefined> {
    const current = await this.readCurrent(page);
    if (current) return current;
    const previous = await this.previousPage?.(page);
    if (previous) await this.write(page, previous);
    return previous;
  }
  private async readCurrent(page: number): Promise<CachedPage | undefined> {
    try {
      const raw = JSON.parse(await readFile(join(this.directory, `${page}.json`), "utf8"));
      if (
        raw.schema !== 1 ||
        hash(JSON.stringify(raw.page)) !== raw.digest ||
        typeof raw.page?.document?.text !== "string" ||
        !Array.isArray(raw.page.document.blocks) ||
        !Number.isSafeInteger(raw.page.regions) ||
        raw.page.regions < 0
      )
        return;
      const result = raw.page as CachedPage;
      if (
        this.reactionReadVersion &&
        result.reactionReadVersion !== this.reactionReadVersion &&
        hasUncertainFormula(result)
      )
        return;
      if (result.analysisManifest && !(await this.validateManifest(result.analysisManifest)))
        return;
      if (
        !result.document.blocks.every(
          (b) =>
            b.location?.page === page &&
            result.document.text.slice(b.location.start, b.location.end) === b.text,
        )
      )
        return;
      if (
        this.routing &&
        result.routingVersion !== this.routing.version &&
        !(await this.routing.validatePrevious(result))
      )
        return;
      for (const [key, ref] of this.refs(result)) {
        const path = await this.assetPath(ref);
        if (!path || hash(await readFile(path)) !== raw.assets[key]) return;
      }
      return result;
    } catch (error: any) {
      if (error.code && error.code !== "ENOENT") throw error;
      return;
    }
  }
  async write(page: number, value: CachedPage) {
    if (this.reactionReadVersion)
      value = { ...value, reactionReadVersion: this.reactionReadVersion };
    if (this.routing) value = { ...value, routingVersion: this.routing.version };
    const assets: Record<string, string> = {};
    for (const [key, ref] of this.refs(value)) {
      const path = await this.assetPath(ref);
      if (!path) throw new Error("页面缓存缺少引用图片");
      assets[key] = hash(await readFile(path));
    }
    await mkdir(this.directory, { recursive: true });
    const path = join(this.directory, `${page}.json`),
      temp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(
        temp,
        JSON.stringify({ schema: 1, page: value, digest: hash(JSON.stringify(value)), assets }),
      );
      await rename(temp, path);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
}

export function hasUncertainFormula(page: CachedPage) {
  return page.document.blocks.some(
    ({ location }) => location.contentType === "formula" && location.formula?.status !== "verified",
  );
}

export function retryablePageError(error: unknown) {
  return (
    error instanceof VisionOutputError ||
    isTransientRequestError(error) ||
    (error instanceof Error &&
      (/超时|Request was aborted|fetch failed|request timed out|connection error|HTTP (429|502|503|504)|模型未就绪/i.test(
        error.message,
      ) ||
        Number((error as any).status) === 429))
  );
}

/** Replay results in page order while first attempts and bounded retries share workers. */
export async function* spoolPages(
  count: number,
  concurrency: number,
  cache: ParsedPageCache,
  produce: (page: number) => Promise<CachedPage>,
  signal?: AbortSignal,
  completed?: (page: CachedPage, hit: boolean, pageNumber: number) => Promise<void>,
  onRetry?: (page: number, error: unknown, waitedMs: number) => void,
): AsyncGenerator<CachedPage> {
  const control = new AbortController();
  const canceled = signal ? AbortSignal.any([signal, control.signal]) : control.signal;
  const gates = Array.from({ length: count }, () => {
    let resolve!: () => void;
    return {
      done: new Promise<void>((r) => {
        resolve = r;
      }),
      resolve,
    };
  });
  const failures = new Map<number, unknown>();
  const retries: { page: number; error: unknown; queuedAt: number }[] = [];
  const limit = Math.min(concurrency, count);
  let activeRetries = 0;
  let next = 1;
  const execute = async (n: number) => {
    canceled.throwIfAborted();
    const hit = await cache.read(n);
    const page = hit || (await produce(n));
    canceled.throwIfAborted();
    if (!hit) await cache.write(n, page);
    await completed?.(page, !!hit, n);
    failures.delete(n);
    gates[n - 1].resolve();
  };
  const worker = async () => {
    while (!canceled.aborted) {
      // Leave a slot for unseen pages while retries are running.
      const retryLimit = next <= count ? Math.max(1, limit - 1) : limit;
      const retry = activeRetries < retryLimit ? retries.shift() : undefined;
      if (!retry && next > count) return;
      const n = retry?.page ?? next++;
      if (retry) activeRetries++;
      try {
        if (retry) onRetry?.(n, retry.error, Date.now() - retry.queuedAt);
        await execute(n);
      } catch (error) {
        if (!retry && retryablePageError(error))
          retries.push({ page: n, error, queuedAt: Date.now() });
        else {
          failures.set(n, error);
          if (!retry) control.abort(error);
        }
      } finally {
        if (retry) activeRetries--;
      }
    }
  };
  const running = (async () => {
    try {
      await Promise.all(Array.from({ length: limit }, worker));
    } finally {
      for (const gate of gates) gate.resolve();
    }
  })();
  try {
    for (let n = 1; n <= count; n++) {
      await gates[n - 1].done;
      canceled.throwIfAborted();
      if (failures.has(n)) throw failures.get(n);
      const page = await cache.read(n);
      if (!page) throw new Error(`PDF 第${n}页解析缓存校验失败`);
      yield page;
    }
  } finally {
    control.abort(new Error("页面消费已结束"));
    await running;
  }
}
