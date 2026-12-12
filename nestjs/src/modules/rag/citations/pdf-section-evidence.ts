import type { Citation } from "./citations";
import type { RegionBox } from "../../documents/parsers/parsed-document";

type Part = NonNullable<Citation["sourceSegments"]>[number];
type Line = { page: number; y: number; height: number; left: number; text: string; parts: Part[] };
const heading =
  /^(?:第[一二三四五六七八九十\d]+[章节讲]\s*|[一二三四五六七八九十]+、\s*|[（(][一二三四五六七八九十百]+[）)]\s*|\d{1,3}[\.．、]\s*)(\S.*)$/u;
/** 标题层级：1=章/中文序号/（三），2=1.，3=（1）。子级标题不结束父级小节。 */
function headingLevel(text: string) {
  if (/^第[一二三四五六七八九十\d]+[章节讲]/.test(text)) return 1;
  if (/^[一二三四五六七八九十]+、/.test(text)) return 1;
  if (/^[（(][一二三四五六七八九十百]+[）)]/.test(text)) return 1;
  if (/^[（(]\d+[）)]/.test(text)) return 3;
  if (/^\d{1,3}[\.．、]/.test(text)) return 2;
  return 0;
}
/** 标题正文：去掉“（三）”这类序号与“【举例】/（补充）”后缀，便于和问题比对。 */
function headingCore(text: string) {
  const matched = heading.exec(text)?.[1] ?? "";
  return matched.split(/[【\[（(]/u)[0] ?? "";
}
const list = /^(?:([•●▪◦‣➢\uF0B7]|[①-⑳])|[-–*]\s+|[（(]\d+[）)]\.?)\s*/u;
const normalized = (value: string) =>
  value
    .normalize("NFKC")
    .replace(/[\p{P}\p{S}\s]/gu, "")
    .toLowerCase();
export function pdfSectionQueryMayMatch(text: string, query: string) {
  const candidate = normalized(text),
    wanted = normalized(query);
  for (let i = 0; i <= Math.min(wanted.length - 4, 120); i++)
    if (candidate.includes(wanted.slice(i, i + 4))) return true;
  return false;
}
const boxOf = (part: Part) => part.location.anchors![0].rects[0];

/** Assemble native lines with exact indexed ranges, including overlaps between child windows. */
function nativeLines(sources: Citation[]): Line[] {
  const items = new Map<string, Part>();
  for (const source of sources) {
    const loc = source.location;
    if (
      !loc ||
      loc.table ||
      loc.contentType !== "native" ||
      source.text.length !== loc.end - loc.start
    )
      continue;
    for (const a of loc.anchors ?? []) {
      if (a.kind !== "native" || a.rects.length !== 1) continue;
      const start = Math.max(a.start, loc.start),
        end = Math.min(a.end, loc.end);
      const text = source.text.slice(start - loc.start, end - loc.start);
      if (end <= start || !text.trim()) continue;
      const key = [a.page, ...a.rects[0]].join(":");
      const old = items.get(key);
      if (old && old.location.start <= start && old.location.end >= end) continue;
      if (old && (start > old.location.start || end < old.location.end)) {
        const left = old.location.start <= start ? old : { text, location: { start, end } };
        const right = left === old ? { text, location: { start, end } } : old;
        const overlap = left.location.end - right.location.start;
        if (
          overlap < 0 ||
          left.text.slice(left.text.length - overlap) !== right.text.slice(0, overlap)
        )
          continue;
        const merged = { ...a, start: left.location.start, end: right.location.end };
        items.set(key, {
          text: left.text + right.text.slice(overlap),
          chunkIds: [...new Set([...old.chunkIds, source.chunkId])],
          location: {
            ...loc,
            page: a.page,
            start: merged.start,
            end: merged.end,
            anchors: [merged],
          },
        });
        continue;
      }
      items.set(key, {
        text,
        chunkIds: [source.chunkId],
        location: { ...loc, page: a.page, start, end, anchors: [{ ...a, start, end }] },
      });
    }
  }
  const lines: Line[] = [];
  for (const item of [...items.values()].sort(
    (a, b) =>
      a.location.page! - b.location.page! || boxOf(a)[1] - boxOf(b)[1] || boxOf(a)[0] - boxOf(b)[0],
  )) {
    const [left, top, , bottom] = boxOf(item),
      y = (top + bottom) / 2,
      height = bottom - top;
    const page = item.location.page!;
    let line = lines.at(-1);
    if (!line || page !== line.page || Math.abs(line.y - y) > Math.max(height, line.height) * 0.4) {
      line = { page, y, height, left, text: "", parts: [] };
      lines.push(line);
    }
    line.parts.push(item);
  }
  return lines.map((line) => {
    line.parts.sort((a, b) => boxOf(a)[0] - boxOf(b)[0]);
    line.left = boxOf(line.parts[0])[0];
    line.text = line.parts
      .map((part, i) => {
        const gap = i ? boxOf(part)[0] - boxOf(line.parts[i - 1])[2] : 0;
        return (gap > 0.002 ? " " : "") + part.text;
      })
      .join("")
      .trim();
    return line;
  });
}

const margin = (line: Line, nearby: Line[]) =>
  (line.y <= 0.08 || line.y >= 0.9) &&
  (/^\d{1,4}$/.test(line.text) ||
    nearby.some(
      (other) =>
        other.page !== line.page &&
        Math.abs(other.y - line.y) < 0.01 &&
        normalized(other.text) === normalized(line.text),
    ));
const parallelColumns = (line: Line) =>
  line.parts.some(
    (part, i, all) =>
      i > 0 && (i > 1 || !list.test(all[0].text)) && boxOf(part)[0] - boxOf(all[i - 1])[2] > 0.08,
  );

function continuesList(previous: string, next: string) {
  const a = /^(?:[（(](\d+)[）)]|([①-⑳]))$/.exec(previous);
  const b = /^(?:[（(](\d+)[）)]|([①-⑳]))$/.exec(next);
  if (a?.[1] && b?.[1]) return Number(b[1]) === Number(a[1]) + 1;
  if (a?.[2] && b?.[2]) return b[2].charCodeAt(0) === a[2].charCodeAt(0) + 1;
  return !a && !b && previous === next;
}

export function pdfSectionEvidence(
  seed: Citation,
  neighbors: Citation[],
  query: string,
): Citation | undefined {
  const page = seed.location?.page;
  const wanted = normalized(query);
  if (!page || wanted.length < 5 || seed.location?.table || seed.sourceSegments) return;
  const lines = nativeLines(neighbors);
  const start = lines.findIndex((line) => {
    const title = normalized(headingCore(line.text));
    return (
      line.page === page &&
      title.length >= 2 &&
      wanted.includes(title) &&
      line.parts.some(
        (part) =>
          part.location.start < seed.location!.end && part.location.end > seed.location!.start,
      )
    );
  });
  if (start < 0 || parallelColumns(lines[start])) return;
  const level = headingLevel(lines[start].text);
  const selected = [lines[start]];
  let listMarker = "",
    listLeft = 0,
    itemCount = 0;
  for (const line of lines.slice(start + 1)) {
    if (margin(line, lines)) continue;
    const prior = selected.at(-1)!,
      marker = list.exec(line.text);
    const depth = headingLevel(line.text);
    if ((depth > 0 && depth <= level) || parallelColumns(line) || line.page - prior.page > 1)
      break;
    if (line.page !== prior.page) {
      if (prior.y < 0.72 || line.y > 0.22) break;
      if (itemCount) {
        if (
          !marker ||
          !continuesList(listMarker, marker[0].trim()) ||
          Math.abs(line.left - listLeft) > 0.025
        )
          break;
      } else if (
        selected.length < 2 ||
        /[。！？!?；;.]$/.test(prior.text) ||
        marker ||
        Math.abs(line.left - prior.left) > 0.025
      )
        break;
    } else if (
      itemCount &&
      !marker &&
      (line.left <= lines[start].left + 0.012 ||
        line.y - prior.y > Math.max(prior.height, line.height) * 2.2)
    )
      break;
    if (marker) {
      listMarker = marker[0].trim();
      listLeft = line.left;
      itemCount++;
    }
    selected.push(line);
  }
  if (itemCount < 2 && !selected.some((line) => line.page !== page)) return;
  if (selected.reduce((length, line) => length + line.text.length, 0) > 6000) return;
  const parts = selected.flatMap((line) => line.parts);
  const ids = [...new Set(parts.flatMap((part) => part.chunkIds))];
  const title = headingCore(selected[0].text).trim();
  return {
    ...seed,
    number: 0,
    chunkId: ids[0],
    chunkIds: ids,
    sectionTitle: title,
    sectionEvidence: true,
    text: [title, ...selected.slice(1).map((line) => line.text.replace(list, "- "))].join("\n"),
    sourceSegments: parts,
    location: {
      ...parts[0].location,
      page,
      heading: title,
      anchorVersion: 1,
      start: Math.min(...parts.map((part) => part.location.start)),
      end: Math.max(...parts.map((part) => part.location.end)),
      anchors: parts.flatMap((part) => part.location.anchors ?? []),
    },
  };
}

export function focusedPdfSectionQuery(query: string, title: string) {
  return (
    normalized(query)
      .replace(/^(?:请问|请说明|请列出|请告诉我|根据原文)+/u, "")
      .replace(/(?:是什么|有哪些|请引用原文)$/u, "") === normalized(title)
  );
}
