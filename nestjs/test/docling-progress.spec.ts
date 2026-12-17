import {
  DoclingPageProgressTracker,
  type DoclingProgressCounts,
} from "../src/modules/documents/parsers/docling-progress";

const event = (stage: any, completedPages: number | null, totalPages: number | null) => ({
  stage,
  completedPages,
  totalPages,
});

describe("DoclingPageProgressTracker", () => {
  it("reports monotonic page progress for a single full-document parse", () => {
    const tracker = new DoclingPageProgressTracker();
    expect(tracker.update(event("waiting", 0, null))).toEqual({
      pages: 0,
      totalPages: null,
      regions: 0,
      totalRegions: 0,
      doclingPhase: "waiting",
    });
    expect(tracker.update(event("initializing", 0, null))).toMatchObject({
      pages: 0,
      totalPages: null,
      doclingPhase: "initializing",
    });
    expect(tracker.update(event("parsing", 1, 3))).toMatchObject({
      pages: 1,
      totalPages: 3,
      doclingPhase: "parsing",
    });
    expect(tracker.update(event("parsing", 2, 3))).toMatchObject({ pages: 2, totalPages: 3 });
    expect(tracker.finishRange(3)).toMatchObject({ pages: 3, totalPages: 3 });
  });

  it("aggregates pages across ranges using the planned document total", () => {
    const tracker = new DoclingPageProgressTracker(3);
    expect(tracker.update(event("parsing", 2, 2))).toMatchObject({ pages: 2, totalPages: 3 });
    expect(tracker.finishRange(2)).toMatchObject({ pages: 2, totalPages: 3 });
    expect(tracker.update(event("parsing", 1, 1))).toMatchObject({ pages: 3, totalPages: 3 });
    expect(tracker.finishRange(1)).toMatchObject({ pages: 3, totalPages: 3 });
  });

  it("counts cached ranges immediately without double counting the next range", () => {
    const tracker = new DoclingPageProgressTracker(4);
    expect(tracker.finishRange(2)).toMatchObject({ pages: 2, totalPages: 4 });
    expect(tracker.update(event("waiting", 0, null))).toMatchObject({ pages: 2, totalPages: 4 });
    expect(tracker.update(event("parsing", 1, 2))).toMatchObject({ pages: 3, totalPages: 4 });
    expect(tracker.finishRange(2)).toMatchObject({ pages: 4, totalPages: 4 });
  });

  it("uses the requested page count for partially returned cached ranges", () => {
    const tracker = new DoclingPageProgressTracker(5);
    expect(tracker.finishRange(3)).toMatchObject({ pages: 3, totalPages: 5 });
    expect(tracker.finishRange(2)).toMatchObject({ pages: 5, totalPages: 5 });
  });

  it("never regresses and clamps out-of-order or over-large counts", () => {
    const tracker = new DoclingPageProgressTracker(4);
    expect(tracker.update(event("parsing", 2, 4)).pages).toBe(2);
    expect(tracker.update(event("parsing", 1, 4)).pages).toBe(2);
    expect(tracker.update(event("parsing", 99, 4)).pages).toBe(4);
    expect(tracker.update(event("parsing", null, 4)).pages).toBe(4);
    expect(tracker.finishRange(4).pages).toBe(4);
  });

  it("finishes a cached document that emitted no Docling events", () => {
    const tracker = new DoclingPageProgressTracker();
    const result: DoclingProgressCounts = tracker.finishRange(2);
    expect(result).toEqual({ pages: 2, totalPages: 2, regions: 0, totalRegions: 0 });
  });
});
