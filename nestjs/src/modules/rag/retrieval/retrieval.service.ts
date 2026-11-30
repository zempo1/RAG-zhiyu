/** Shared original-evidence retrieval. Never invokes the baseline orchestration. */
import { Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { EmbeddingsService } from "../../embeddings/embeddings.service";
import { assertEmbeddingCompatible, legacyModelProfile } from "../../embeddings/model-profile";
import { TokenizerService } from "../../embeddings/tokenizer.service";
import { VectorStore } from "../../vector-store/vector-store.interface";
import { KnowledgeBasesService } from "../../knowledge-bases/knowledge-bases.service";
import { Store, Row } from "../../../persistence/store";
import { ApiError } from "../../../common/api-error";
import { Citation } from "../citations/citations";
import { pdfReadingContext } from "../citations/pdf-reading-context";
import { splitPdfCitation } from "../citations/pdf-citation-segments";
import { structuralPdfCitations } from "../citations/pdf-structural-citations";
import { joinTableSources, splitTableSource, tableRegions } from "../citations/pdf-table-evidence";
import { focusedPdfSectionQuery, pdfSectionEvidence, pdfSectionQueryMayMatch } from "../citations/pdf-section-evidence";
import { PdfTableBackfillService } from "../citations/pdf-table-backfill.service";
import { sliceSourceLocation } from "../../documents/parsers/pdf/layout/source-anchors";
import { LexicalIndex, searchLexical, fuse, Scored } from "./retrieval-algorithms";
import { QualityModelsService } from "./quality-models.service";
import {
  RetrievalScope,
  RetrievalSession,
  SearchOptions,
  SearchResult,
  ReadRange,
  OriginalEvidence,
} from "./retrieval.types";

@Injectable()
export class RetrievalService {
  private readonly lexicalCache = new Map<number, LexicalIndex>();
  constructor(
    private readonly embeddings: EmbeddingsService,
    private readonly vectors: VectorStore,
    private readonly store: Store,
    private readonly libraries: KnowledgeBasesService,
    @Optional() private readonly tokenizer?: TokenizerService,
    @Optional() private readonly models?: QualityModelsService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly tableBackfill?: PdfTableBackfillService,
  ) {}

  async createScope(
    userId: number,
    knowledgeBaseId?: number,
    documentIds?: number[],
  ): Promise<RetrievalScope> {
    const kb = await this.libraries.resolve(userId, knowledgeBaseId);
    const docs = (await this.store.list("documents", { userId, knowledgeBaseId: kb.id })).filter(
      (d) => !d.deletedAt && d.activeIndexRevisionId,
    );
    const ids = documentIds?.length ? [...new Set(documentIds)] : undefined;
    const selected = ids ? docs.filter((d) => ids.includes(Number(d.id))) : docs;
    if (ids && selected.length !== ids.length)
      throw new ApiError(404, "所选文件不存在、未就绪或不属于当前知识库");
    return {
      userId,
      knowledgeBaseId: kb.id,
      documents: selected.map((d) => ({
        documentId: d.id,
        filename: d.filename,
        indexRevisionId: d.activeIndexRevisionId,
      })),
    };
  }

  async verify(scope: RetrievalScope, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.libraries.owned(scope.knowledgeBaseId, scope.userId);
    for (const expected of scope.documents) {
      const doc = await this.store.get("documents", expected.documentId);
      if (
        !doc ||
        doc.deletedAt ||
        doc.userId !== scope.userId ||
        doc.knowledgeBaseId !== scope.knowledgeBaseId
      )
        throw new ApiError(404, "文档授权已失效");
      if (doc.activeIndexRevisionId !== expected.indexRevisionId)
        throw new ApiError(409, "文档索引已更新，请重新提问");
      const revision = await this.store.get("indexRevisions", expected.indexRevisionId);
      if (!revision || (revision.documentId != null && revision.documentId !== doc.id))
        throw new ApiError(409, "文档索引已清理，请重新提问");
    }
    signal?.throwIfAborted();
  }

  async open(
    scope: RetrievalScope,
    documentIds?: number[],
    signal?: AbortSignal,
  ): Promise<RetrievalSession> {
    await this.verify(scope, signal);
    const ids = documentIds?.length
      ? [...new Set(documentIds)]
      : scope.documents.map((d) => d.documentId);
    if (ids.some((id) => !scope.documents.some((d) => d.documentId === id)))
      throw new ApiError(404, "文件超出固定授权范围");
    const documents: Row[] = [],
      chunks: Row[] = [],
      revisions = new Map<number, Row>();
    for (const id of ids) {
      const expected = scope.documents.find((d) => d.documentId === id)!;
      const doc = (await this.store.get("documents", id))!;
      documents.push(doc);
      revisions.set(
        expected.indexRevisionId,
        (await this.store.get("indexRevisions", expected.indexRevisionId))!,
      );
      chunks.push(
        ...(await this.store.list("chunks", { indexRevisionId: expected.indexRevisionId }))
          .filter((c) => c.documentId === id && c.indexRevisionId === expected.indexRevisionId)
          .sort((a, b) => a.chunkIndex - b.chunkIndex),
      );
    }
    await this.verify(scope, signal);
    return {
      scope: structuredClone(scope),
      documents,
      chunks,
      revisions,
      byChunk: new Map(chunks.map((c) => [c.id, c])),
      byDoc: new Map(documents.map((d) => [d.id, d])),
    };
  }

  private lexical(session: RetrievalSession, query: string, allowed?: Set<number>): Scored[] {
    const indexes: LexicalIndex[] = [];
    for (const revisionId of session.revisions.keys()) {
      let index = this.lexicalCache.get(revisionId);
      if (!index) {
        index = new LexicalIndex(
          session.chunks
            .filter((c) => c.indexRevisionId === revisionId)
            .map((c) => ({
              id: c.id,
              text: c.retrievalMetadata?.embeddingText || c.text,
              terms: c.retrievalMetadata?.terms,
            })),
        );
        this.lexicalCache.set(revisionId, index);
      }
      indexes.push(index);
    }
    if (this.lexicalCache.size > 64)
      this.lexicalCache.delete(this.lexicalCache.keys().next().value!);
    return searchLexical(query, indexes, allowed ?? new Set(session.chunks.map((c) => c.id))).slice(0, 40);
  }

  async searchPages(session: RetrievalSession, pages: number[], query: string, signal?: AbortSignal) {
    await this.verify(session.scope, signal);
    const hits = pages.flatMap(page => {
      const rows = session.chunks.filter(c => c.location?.page === page);
      return this.lexical(session, query, new Set(rows.map(c => c.id))).slice(0, 3);
    });
    await this.tableBackfill?.ensure(session, hits.map(hit => hit.id), signal);
    await this.verify(session.scope, signal);
    return hits.map(hit => this.original(this.citation(session, session.byChunk.get(hit.id)!, hit.score)));
  }

  private async vector(
    session: RetrievalSession,
    query: string,
    signal?: AbortSignal,
  ): Promise<Scored[]> {
    const groups = new Map<string, { profile: any; ids: number[] }>();
    for (const [id, revision] of session.revisions) {
      const profile = revision.modelProfile || legacyModelProfile();
      const key = JSON.stringify(profile);
      const group = groups.get(key) || { profile, ids: [] };
      group.ids.push(id);
      groups.set(key, group);
    }
    const lists: Scored[][] = [];
    for (const group of groups.values()) {
      signal?.throwIfAborted();
      const v = await this.embeddings.embedQuery(query, group.profile, signal);
      const hits = await this.vectors.search(v, 40, 0.5, {
        userId: session.scope.userId,
        knowledgeBaseId: session.scope.knowledgeBaseId,
        indexRevisionIds: group.ids,
        modelProfile: group.profile,
      });
      signal?.throwIfAborted();
      lists.push(
        hits
          .filter((m) => {
            const c = session.byChunk.get(m.segment.chunkId!);
            return (
              c &&
              c.documentId === m.segment.documentId &&
              c.indexRevisionId === m.segment.indexRevisionId
            );
          })
          .map((m) => ({ id: m.segment.chunkId!, score: m.score })),
      );
    }
    return groups.size === 1 ? lists[0] : fuse(...lists).slice(0, 40);
  }

  async search(
    session: RetrievalSession,
    query: string,
    options: SearchOptions = {},
  ): Promise<SearchResult> {
    await this.verify(session.scope, options.signal);
    // General chat and reading original text need no vectors. Check only the actual
    // search selection, before allSettled/fallback can turn an incompatible index into silence.
    if (this.config)
      for (const revision of session.revisions.values())
        assertEmbeddingCompatible(revision.modelProfile || legacyModelProfile(), this.config);
    const strategy = options.strategy || "hybrid-rerank";
    let lexical: Scored[] = [],
      vector: Scored[] = [];
    const degraded: string[] = [];
    const outcomes = await Promise.allSettled([
      strategy === "vector"
        ? Promise.resolve([])
        : Promise.resolve().then(() => this.lexical(session, options.lexicalQuery || query)),
      strategy === "keyword" ? Promise.resolve([]) : this.vector(session, query, options.signal),
    ]);
    options.signal?.throwIfAborted();
    if (outcomes[0].status === "fulfilled") lexical = outcomes[0].value;
    else degraded.push("lexical_failed");
    if (outcomes[1].status === "fulfilled") vector = outcomes[1].value || [];
    else degraded.push("vector_failed");
    if (
      degraded.length === 2 ||
      (strategy === "keyword" && degraded.includes("lexical_failed")) ||
      (strategy === "vector" && degraded.includes("vector_failed"))
    )
      throw new ApiError(503, "检索服务暂时不可用，请稍后重试");
    let candidates =
      strategy === "keyword"
        ? lexical
        : strategy === "vector"
          ? vector.slice(0, 5)
          : fuse(vector, lexical).slice(0, 50);
    const fused = candidates;
    if (
      strategy === "hybrid-rerank" &&
      candidates.length &&
      this.models &&
      this.config?.get("STORAGE_DRIVER") !== "memory"
    ) {
      try {
        options.onProgress?.("reranking");
        const ranking = await this.models.rerank(
          query,
          candidates.map((c) => {
            const row = session.byChunk.get(c.id)!;
            return row.retrievalMetadata?.embeddingText || row.text;
          }),
          options.signal,
        );
        candidates = ranking
          .filter((r) => r.score >= Number(this.config?.get("RERANK_MIN_SCORE") || 0))
          .map((r) => ({ id: candidates[r.index].id, score: r.score }));
      } catch (error) {
        options.signal?.throwIfAborted();
        degraded.push("rerank_failed_rrf_fallback");
      }
    }
    await this.verify(session.scope, options.signal);
    const limit = Math.max(1, Math.min(20, options.limit ?? 8));
    await this.tableBackfill?.ensure(
      session,
      candidates.slice(0, limit).map((c) => c.id),
      options.signal,
    );
    await this.verify(session.scope, options.signal);
    return {
      candidates,
      evidence: this.expandPdfSections(
        session,
        this.expand(session, candidates.slice(0, limit), strategy !== "vector"),
        query,
      ),
      channels: { lexical, vector, fused, reranked: candidates },
      degraded,
    };
  }

  citation(session: RetrievalSession, chunk: Row, score = 0): Citation {
    if (!session.byChunk.has(chunk.id)) throw new ApiError(404, "片段超出授权范围");
    return {
      number: 0,
      documentId: chunk.documentId,
      knowledgeBaseId: session.scope.knowledgeBaseId,
      versionId: chunk.versionId,
      indexRevisionId: chunk.indexRevisionId,
      chunkId: chunk.id,
      filename: session.byDoc.get(chunk.documentId)!.filename,
      text: chunk.text,
      location: chunk.location || null,
      score,
      ...(session.tables?.get(chunk.id)?.length
        ? { tableRegions: session.tables.get(chunk.id) }
        : {}),
    };
  }

  expandPdfSections(session: RetrievalSession, input: OriginalEvidence[], query: string) {
    const key = (item: Citation) => `${item.documentId}:${item.indexRevisionId}:${item.location?.page}`;
    const tried = new Set<string>();
    const sections: OriginalEvidence[] = [];
    for (const seed of input) {
      if (!/\.pdf$/i.test(seed.filename) || !seed.location?.page ||
          seed.location?.contentType !== "native" || seed.location.table || seed.sourceSegments ||
          tried.has(key(seed))) continue;
      // A child window may contain the heading but miss its leading ordinal.
      if (!pdfSectionQueryMayMatch(seed.text, query)) continue;
      const page = seed.location.page;
      const nearby = session.chunks.filter(c =>
        c.documentId === seed.documentId && c.indexRevisionId === seed.indexRevisionId &&
        c.location?.page >= page && c.location?.page <= page + 5 && c.location?.contentType === "native",
      ).map(c => this.citation(session, c, seed.score));
      const section = pdfSectionEvidence(seed, nearby, query);
      if (!section) continue;
      tried.add(key(seed));
      sections.push(this.original(section));
      if (sections.length === 2) break;
    }
    return [
      ...sections,
      ...input.filter(item => !sections.some(section => item.documentId === section.documentId &&
        item.indexRevisionId === section.indexRevisionId && !item.location?.table &&
        (item.evidenceId === section.evidenceId ||
          focusedPdfSectionQuery(query, section.sectionTitle!) && section.sourceSegments!.some(part =>
          item.location?.page === part.location.page &&
          part.location.start < item.location.end && part.location.end > item.location.start)))),
    ];
  }

  original(source: Citation): OriginalEvidence {
    const identity = JSON.stringify([
      source.documentId,
      source.indexRevisionId,
      source.chunkIds || [source.chunkId],
      source.location,
      source.text,
    ]);
    return {
      ...source,
      evidenceId: "ev_" + createHash("sha256").update(identity).digest("hex").slice(0, 32),
    };
  }

  expand(
    session: RetrievalSession,
    candidates: Scored[],
    expandContext = true,
    all = false,
  ): OriginalEvidence[] {
    const { chunks, byChunk } = session;
    const citation = (chunk: Row, score: number) => this.citation(session, chunk, score);
    let evidence: Citation[] = [];
    const included = new Set<number>();
    const add = (row: Row, score: number) => {
      if (included.has(row.id)) return;
      included.add(row.id);
      evidence.push(citation(row, score));
    };
    if (all) chunks.forEach((c) => add(c, 0));
    else {
      let chosen = candidates;
      for (const match of chosen) {
        const chunk = byChunk.get(match.id)!;
        if (!expandContext) {
          add(chunk, match.score);
          continue;
        }
        const meta = chunk.retrievalMetadata;
        // 子块命中后优先补充父块；旧片段无父块信息时补相邻片段，降低上下文缺失。
        if (meta?.parentId) {
          const parent = chunks.filter(
            (c) =>
              c.documentId === chunk.documentId &&
              c.indexRevisionId === chunk.indexRevisionId &&
              c.retrievalMetadata?.parentId === meta.parentId,
          );
          if (
            !parent.every((c) => included.has(c.id)) &&
            typeof meta.parentText === "string" &&
            meta.parentLocation
          ) {
            parent.forEach((c) => included.add(c.id));
            evidence.push({
              ...citation(chunk, match.score),
              text: meta.parentText,
              location: meta.parentLocation,
              chunkIds: parent.map((c) => c.id),
            });
          } else parent.forEach((c) => add(c, match.score));
        } else
          chunks
            .filter(
              (c) =>
                c.documentId === chunk.documentId && Math.abs(c.chunkIndex - chunk.chunkIndex) <= 1,
            )
            .forEach((c) => add(c, match.score));
      }
    }
    // 图片描述的上下文作为独立原文证据展开，避免给合成文字伪造连续偏移。
    // Follow the same recorded relationship from a matching caption back to its equation.
    const nativeHits = evidence.filter(s => s.location?.contentType === "native");
    if (expandContext && nativeHits.length) {
      for (const formula of chunks) {
        if (formula.location?.formula?.status !== "verified" || included.has(formula.id)) continue;
        const ranges = formula.retrievalMetadata?.contextRanges;
        if (!Array.isArray(ranges)) continue;
        const hit = nativeHits.find(s => s.documentId === formula.documentId &&
          s.indexRevisionId === formula.indexRevisionId && s.location?.page === formula.location.page &&
          ranges.some(r => r.start < s.location!.end && r.end > s.location!.start));
        if (hit) add(formula, hit.score);
      }
    }
    for (const source of [...evidence]) {
      if (!source.location?.regionImage) continue;
      const visual = chunks.find((c) => c.id === source.chunkId);
      const ranges = visual?.retrievalMetadata?.contextRanges;
      if (!Array.isArray(ranges)) continue;
      for (const chunk of chunks) {
        if (
          chunk.documentId !== source.documentId ||
          chunk.indexRevisionId !== source.indexRevisionId ||
          chunk.location?.contentType !== "native" ||
          chunk.location?.page !== source.location.page
        )
          continue;
        for (const range of ranges) {
          const start = Math.max(chunk.location.start, range.start),
            end = Math.min(chunk.location.end, range.end);
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) continue;
          evidence.push({
            ...citation(chunk, source.score),
            text: chunk.text.slice(start - chunk.location.start, end - chunk.location.start),
            location: sliceSourceLocation(chunk.location, start, end),
          });
        }
      }
    }
    // Keep exact raw citations; deduplicate overlapping source ranges instead of synthesizing new text.
    evidence = evidence.filter(
      (s, i, all) =>
        !all
          .slice(0, i)
          .some(
            (p) =>
              p.documentId === s.documentId &&
              p.indexRevisionId === s.indexRevisionId &&
              p.location &&
              s.location &&
              p.location.page === s.location.page &&
              p.location.contentType === s.location.contentType &&
              p.location.regionImage === s.location.regionImage &&
              p.location.start <= s.location.start &&
              p.location.end >= s.location.end,
          ),
    );

    return this.expandTables(session, evidence);
  }

  expandTables(session: RetrievalSession, input: Citation[]) {
    const evidence = input.map((source) => {
      const regions = (source.chunkIds || [source.chunkId]).flatMap(
        (id) => session.tables?.get(id) || [],
      );
      return regions.length ? { ...source, tableRegions: regions } : source;
    });
    const linked = new Set(
      evidence.flatMap((s) =>
        tableRegions(s).map(
          (r) => `${s.documentId}:${s.versionId}:${s.indexRevisionId}:${r.table.groupId}`,
        ),
      ),
    );
    const tableEvidence: Citation[] = [];
    if (linked.size)
      for (const chunk of session.chunks) {
        const source = this.citation(session, chunk, input[0]?.score || 0);
        if (
          !tableRegions(source).some((r) =>
            linked.has(
              `${source.documentId}:${source.versionId}:${source.indexRevisionId}:${r.table.groupId}`,
            ),
          )
        )
          continue;
        tableEvidence.push(
          ...splitTableSource(source).filter(
            (s) =>
              s.location?.table &&
              linked.has(
                `${s.documentId}:${s.versionId}:${s.indexRevisionId}:${s.location.table.groupId}`,
              ),
          ),
        );
      }
    const overlapsNativeTable = (source: Citation) => {
      const loc = source.location;
      const box = loc?.regionImage?.bbox;
      if (loc?.contentType !== "table" || !box) return false;
      return tableEvidence.some((native) => {
        const table = native.location?.table;
        if (!table || native.documentId !== source.documentId ||
            native.indexRevisionId !== source.indexRevisionId || native.location?.page !== loc.page) return false;
        const b = table.bbox;
        const overlap = Math.max(0, Math.min(b[2], box[2]) - Math.max(b[0], box[0])) *
          Math.max(0, Math.min(b[3], box[3]) - Math.max(b[1], box[1]));
        if (overlap < 0.8 * (box[2] - box[0]) * (box[3] - box[1])) return false;
        const boxes = tableEvidence.flatMap((part) =>
          part.documentId === native.documentId && part.indexRevisionId === native.indexRevisionId &&
          part.location?.page === loc.page && part.location.table?.id === table.id
            ? (part.location.anchors || []).filter((a) => a.kind === "native").flatMap((a) => a.rects)
            : []);
        return [table.columns, table.rows].every((edges, axis) => edges.slice(1).every((end, i) =>
          boxes.some(r => {
            const center = (r[axis] + r[axis + 2]) / 2;
            return center >= edges[i] && center <= end;
          })));
      });
    };
    return [
      ...new Map(
        [...tableEvidence, ...evidence.filter((source) => !overlapsNativeTable(source))].map((source) => {
          const original = this.original(source);
          return [original.evidenceId, original] as const;
        }),
      ).values(),
    ];
  }

  async resolveTableEvidence(session: RetrievalSession, input: Citation[], signal?: AbortSignal) {
    await this.verify(session.scope, signal);
    // Checkpoints retain evidence, while a newly opened Worker session has no
    // request-local legacy table map. Rehydrate it before following continuations.
    await this.tableBackfill?.ensure(
      session,
      input.flatMap((source) => source.chunkIds || [source.chunkId]),
      signal,
    );
    await this.verify(session.scope, signal);
    return this.expandTables(session, input);
  }

  async read(session: RetrievalSession, range: ReadRange, signal?: AbortSignal) {
    await this.verify(session.scope, signal);
    if (!session.byDoc.has(range.documentId)) throw new ApiError(404, "文件超出固定授权范围");
    if (
      [range.cursor, range.pageStart, range.pageEnd, range.limit].some(
        (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
      ) ||
      (range.pageStart !== undefined &&
        range.pageEnd !== undefined &&
        range.pageEnd < range.pageStart)
    )
      throw new ApiError(400, "非法读取范围");
    const rows = session.chunks.filter(
      (c) =>
        c.documentId === range.documentId &&
        (range.pageStart === undefined || c.location?.page >= range.pageStart) &&
        (range.pageEnd === undefined || c.location?.page <= range.pageEnd) &&
        (range.heading === undefined || c.location?.heading === range.heading),
    );
    const cursor = range.cursor || 0,
      limit = Math.max(1, Math.min(100, range.limit ?? 20));
    const selected = rows.slice(cursor, cursor + limit);
    await this.tableBackfill?.ensure(
      session,
      selected.map((c) => c.id),
      signal,
    );
    await this.verify(session.scope, signal);
    const complete = cursor + selected.length >= rows.length;
    return {
      evidence: selected.map((c) => this.original(this.citation(session, c))),
      complete,
      total: rows.length,
      nextCursor: complete ? undefined : cursor + selected.length,
    };
  }

  context(sources: Citation[], options?: { readingOrder?: boolean }) {
    if (options?.readingOrder && !sources.some((s) => s.sourceSegments)) {
      const ordered = pdfReadingContext(sources);
      if (ordered) return ordered;
    }
    const note =
      sources.some((s) => s.sourceSegments) &&
      sources.some((s) => s.location?.anchors?.some((a) => a.kind !== "native"))
        ? "原生文字段落优先；识别补充与原生文字冲突时以原生文字为准。\n"
        : "";
    return (
      note +
      sources
        .map(
          (s) =>
            "[" +
            s.number +
            "] 文件：" +
            s.filename +
            (s.location?.page ? " 第" + s.location.page + "页" : "") +
            (s.sectionTitle ? " · " + s.sectionTitle : "") +
            (s.location?.formula?.status === "verified" ? " · 已核对的公式转写" : "") +
            "\n" +
            s.text,
        )
        .join("\n\n")
    );
  }

  citationEvidence(evidence: OriginalEvidence[]) {
    const originals = new Set(evidence);
    return structuralPdfCitations(joinTableSources(evidence.flatMap(splitTableSource))).flatMap(
      (source) =>
        (source.sourceSegments || source.location?.table ? [source] : splitPdfCitation(source)).map(
          (part) => (originals.has(part) ? part : this.original(part)),
        ),
    );
  }

  async pack(evidence: OriginalEvidence[], budget: number, options?: { readingOrder?: boolean }) {
    const segments = this.citationEvidence(evidence);
    const sources: OriginalEvidence[] = [];
    let tokens = 0;
    for (const source of segments) {
      const candidate = [...sources, { ...source, number: sources.length + 1 }];
      const text = this.context(candidate, options);
      const count = this.tokenizer
        ? await this.tokenizer.count(text, this.config?.get("CHAT_TOKENIZER"))
        : Array.from(text).length;
      if (count <= Math.max(0, budget)) {
        sources.push(candidate.at(-1)!);
        tokens = count;
      }
    }
    return { sources, tokens, complete: sources.length === segments.length };
  }
}
