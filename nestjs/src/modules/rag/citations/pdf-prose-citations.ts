import type { Citation } from "./citations";

type Segment = NonNullable<Citation["sourceSegments"]>[number];
const sentenceEnd = /(?:[。！？!?]|[a-z)\]]\.)[”’」』）】"']*$/i;
const listStart = /^(?:[•●▪\uF06C\uF0B2]|\d+[.)、]|[（(]\d+[）)]|[一二三四五六七八九十]+、)/;

/** Join only consecutive native runs. Each display segment retains its exact
 * original range even where legacy copies contain false paragraph separators. */
export function proseCitations<T extends Citation>(
  sources: T[],
  parts: Segment[],
  fromSnapshot: boolean,
): T[] | undefined {
  const raw = new Map<number, string>();
  let changed = fromSnapshot;
  const rank = new Map<number, number>();
  for (const source of sources) {
    for (const id of source.chunkIds || [source.chunkId])
      if (!rank.has(id)) rank.set(id, rank.size);
    const start = source.location!.start;
    for (let i = 0; i < source.text.length; i++) {
      const existing = raw.get(start + i);
      if (existing !== undefined) {
        if (existing !== source.text[i]) return;
        changed = true;
      }
      raw.set(start + i, source.text[i]);
    }
  }
  const result: T[] = [];
  let group: Segment[] = [],
    display = "",
    leftEdge = Infinity;
  const flush = () => {
    if (!group.length) return;
    const first = group[0].location;
    const ids = [...new Set(group.flatMap((p) => p.chunkIds))].sort((a, b) => a - b);
    result.push({
      ...sources[0],
      number: 0,
      chunkId: ids[0],
      chunkIds: ids,
      sectionTitle: undefined,
      text: display,
      sourceSegments: group,
      location: {
        ...first,
        start: first.start,
        end: group.at(-1)!.location.end,
        anchors: group.flatMap((p) => p.location.anchors!),
      },
    });
    group = [];
    display = "";
    leftEdge = Infinity;
  };
  let previous: Segment | undefined;
  for (const part of parts.sort((a, b) => a.location.start - b.location.start)) {
    const anchor = part.location.anchors![0],
      box = anchor.rects[0];
    let separator = "";
    if (previous) {
      const prior = previous.location.anchors![0],
        left = prior.rects[0];
      const height = Math.max(left[3] - left[1], box[3] - box[1]);
      const dy = (box[1] + box[3] - left[1] - left[3]) / 2;
      const inline =
        prior.page === anchor.page &&
        Math.abs(dy) <= height * 0.45 &&
        box[0] >= left[0] - 0.002 &&
        box[0] - left[2] <= Math.min(0.04, height * 2);
      const wrapped =
        prior.page === anchor.page &&
        dy > height * 0.45 &&
        dy < height * 1.9 &&
        box[0] >= leftEdge - 0.045 &&
        box[0] <= left[2] + 0.01;
      let cursor = prior.end;
      if (cursor > anchor.start) return;
      while (cursor < anchor.start && /\s/.test(raw.get(cursor) ?? "-")) {
        separator += raw.get(cursor++);
      }
      // Old paragraph-only chunks store their two separator characters outside
      // both chunks. Recover this specific inline boundary with paragraph metadata.
      const missingInlineBreak =
        cursor === prior.end &&
        anchor.start - prior.end === 2 &&
        inline &&
        previous.location.paragraph !== null &&
        part.location.paragraph === previous.location.paragraph + 1;
      const completeGap = cursor === anchor.start || missingInlineBreak;
      const blank = missingInlineBreak || /\n[ \t]*\n/.test(separator);
      const endsSentence =
        sentenceEnd.test(previous.text.trimEnd()) && !/^[”’」』）】"'.。！？!?]+$/.test(part.text);
      const newList = wrapped && listStart.test(part.text.trimStart());
      const adjacent = completeGap && (inline || (wrapped && !blank));
      if (
        adjacent &&
        (endsSentence ||
          newList ||
          blank ||
          !part.chunkIds.some((id) => previous!.chunkIds.includes(id)))
      )
        changed = true;
      // Preserve only observed whitespace in the exact source snapshot. Its
      // native rectangle continues to cover only the visible glyphs.
      previous.text += separator;
      previous.location.end = cursor;
      if (!adjacent || endsSentence || newList) {
        flush();
        separator = "";
      } else if (blank) {
        separator = box[0] - left[2] > 0.001 ? " " : "";
      }
    }
    display += separator + part.text;
    group.push(part);
    leftEdge = Math.min(leftEdge, box[0]);
    previous = part;
  }
  flush();
  const firstRank = (source: T) => Math.min(...source.chunkIds!.map((id) => rank.get(id)!));
  return changed && result.length ? result.sort((a, b) => firstRank(a) - firstRank(b)) : undefined;
}
