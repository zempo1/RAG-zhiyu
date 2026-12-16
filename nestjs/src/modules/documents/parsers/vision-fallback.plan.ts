import {
  DoclingNode,
  DoclingPageInfo,
  doclingBodyOrder,
  doclingCaptionText,
  doclingNodes,
  doclingNormalizeBox,
  doclingPictureChildTexts,
  doclingTableCells,
} from "./docling-document";
import { RegionBox } from "./parsed-document";
import {
  VisionCandidate,
  VisionFallbackOptions,
} from "./vision-fallback.types";

const textValue = (node: DoclingNode) =>
  String(node?.text ?? node?.orig ?? "").trim();
const boxArea = (bbox: RegionBox) =>
  Math.max(0, bbox[2] - bbox[0]) * Math.max(0, bbox[3] - bbox[1]);

function pageSizes(
  document: DoclingNode,
  pages: DoclingPageInfo[],
): Map<number, DoclingPageInfo> {
  const result = new Map<number, DoclingPageInfo>();
  for (const page of pages) result.set(Number(page.page), page);
  for (const [key, value] of Object.entries<any>(document.pages || {})) {
    const page = Number(value?.page_no ?? key);
    if (!result.has(page))
      result.set(page, {
        page,
        width: Number(value?.size?.width || 0),
        height: Number(value?.size?.height || 0),
      });
  }
  return result;
}

function provLocations(
  node: DoclingNode,
  pages: Map<number, DoclingPageInfo>,
): { page: number; bbox: RegionBox }[] {
  const result: { page: number; bbox: RegionBox }[] = [];
  const seen = new Set<string>();
  for (const prov of Array.isArray(node?.prov) ? node.prov : []) {
    if (!prov?.bbox || !Number.isFinite(Number(prov.page_no))) continue;
    const page = Number(prov.page_no);
    const bbox = doclingNormalizeBox(prov.bbox, pages.get(page));
    const key = `${page}:${bbox.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ page, bbox });
  }
  return result;
}

function firstProv(
  node: DoclingNode,
  pages: Map<number, DoclingPageInfo>,
): { page: number; bbox: RegionBox } | undefined {
  return provLocations(node, pages)[0];
}

export function planVisionFallback(
  document: DoclingNode,
  pagesInput: DoclingPageInfo[],
  options: VisionFallbackOptions,
): VisionCandidate[] {
  const pages = pageSizes(document, pagesInput);
  const nodes = doclingNodes(document);
  const ordered = doclingBodyOrder(document, nodes);
  const bodyTextValues = new Set<string>();
  const textPages = new Map<string, Set<number>>();

  const rememberText = (value: string, pagesList: number[]) => {
    if (!value || value.length > options.repeatedTextMaxChars) return;
    let seen = textPages.get(value);
    if (!seen) {
      seen = new Set();
      textPages.set(value, seen);
    }
    for (const page of pagesList) seen.add(page);
  };
  for (const node of document.texts || []) {
    const value = textValue(node);
    rememberText(
      value,
      provLocations(node, pages).map((location) => location.page),
    );
  }
  for (const entry of ordered) {
    if (entry.kind !== "text") continue;
    const value = textValue(entry.node);
    if (value) bodyTextValues.add(value);
  }
  const repeatedText = (value: string) =>
    value.length > 0 &&
    value.length <= options.repeatedTextMaxChars &&
    (textPages.get(value)?.size || 0) >= options.repeatedTextMinPages;

  const captionRefs = new Set<string>();
  for (const kind of ["texts", "tables", "pictures"])
    for (const node of document[kind] || [])
      for (const caption of node?.captions || [])
        if (typeof caption?.$ref === "string") captionRefs.add(caption.$ref);

  const effectiveText = new Map<number, number>();
  const addText = (page: number, value: string) => {
    const text = value.trim();
    if (!text || repeatedText(text)) return;
    effectiveText.set(page, (effectiveText.get(page) || 0) + text.length);
  };
  for (const entry of ordered) {
    if (entry.kind !== "text") continue;
    const node = entry.node;
    if (node.content_layer === "furniture") continue;
    if (captionRefs.has(String(node.self_ref || ""))) continue;
    if (node.label === "page_header" || node.label === "page_footer") continue;
    for (const location of provLocations(node, pages))
      addText(location.page, textValue(node));
  }

  const pictureTextParts = (node: DoclingNode) => {
    const caption = doclingCaptionText(node, nodes).trim();
    const children = doclingPictureChildTexts(node, nodes, bodyTextValues)
      .map((value) => value.trim())
      .filter((value) => value && !repeatedText(value));
    return {
      caption,
      children,
      text: [caption, ...children].filter(Boolean).join("\n"),
    };
  };
  const usablePictureText = (node: DoclingNode) => pictureTextParts(node).text;
  const fragmentedPictureText = (parts: ReturnType<typeof pictureTextParts>) => {
    if (parts.caption) return false;
    if (parts.children.length >= 2 && parts.children.every((child) => child.length <= 20))
      return true;
    return (
      parts.text.length > 0 &&
      parts.text.length <= 100 &&
      /[=→⇌^_+]|\d+[A-Za-z]|[A-Za-z]\d/.test(parts.text)
    );
  };

  for (const node of document.tables || []) {
    if (node.content_layer === "furniture") continue;
    const caption = doclingCaptionText(node, nodes);
    const cells = doclingTableCells(node);
    for (const location of provLocations(node, pages)) {
      addText(location.page, caption);
      for (const cell of cells) addText(location.page, cell.text);
    }
  }
  for (const node of document.pictures || []) {
    if (node.content_layer === "furniture") continue;
    const text = usablePictureText(node);
    for (const location of provLocations(node, pages)) addText(location.page, text);
  }

  const candidates: VisionCandidate[] = [];
  const pageFallback = new Set<number>();
  for (const page of [...pages.keys()].sort((a, b) => a - b)) {
    if ((effectiveText.get(page) || 0) < options.minPageTextChars) {
      pageFallback.add(page);
      candidates.push({
        kind: "page",
        page,
        bbox: [0, 0, 1, 1],
        reason: "low-text-page",
      });
    }
  }

  const pictureGeometries = new Map<string, Set<number>>();
  for (const node of document.pictures || []) {
    const location = firstProv(node, pages);
    if (!location) continue;
    const key = location.bbox.map((value) => value.toFixed(3)).join(",");
    const seen = pictureGeometries.get(key) || new Set<number>();
    seen.add(location.page);
    pictureGeometries.set(key, seen);
  }

  for (const node of document.pictures || []) {
    if (node.content_layer === "furniture") continue;
    const location = firstProv(node, pages);
    if (!location || provLocations(node, pages).some((item) => pageFallback.has(item.page)))
      continue;
    if (boxArea(location.bbox) < options.minPictureAreaRatio) continue;
    const key = location.bbox.map((value) => value.toFixed(3)).join(",");
    if ((pictureGeometries.get(key)?.size || 0) >= options.repeatedPictureMinPages) continue;
    const parts = pictureTextParts(node);
    const fragmented = fragmentedPictureText(parts);
    if (parts.text.length >= options.minPictureTextChars && !fragmented) continue;
    candidates.push({
      kind: "picture",
      page: location.page,
      bbox: location.bbox,
      selfRef: String(node.self_ref || ""),
      reason: fragmented ? "fragmented-picture" : "empty-picture",
    });
  }

  for (const node of document.tables || []) {
    if (node.content_layer === "furniture") continue;
    const location = firstProv(node, pages);
    if (!location || provLocations(node, pages).some((item) => pageFallback.has(item.page)))
      continue;
    if (doclingTableCells(node).some((cell) => cell.text.trim().length > 0)) continue;
    candidates.push({
      kind: "table",
      page: location.page,
      bbox: location.bbox,
      selfRef: String(node.self_ref || ""),
      reason: "empty-table",
    });
  }

  for (const node of document.texts || []) {
    if (node.content_layer === "furniture" || node.label !== "formula") continue;
    if (textValue(node)) continue;
    const location = firstProv(node, pages);
    if (!location || provLocations(node, pages).some((item) => pageFallback.has(item.page)))
      continue;
    candidates.push({
      kind: "formula",
      page: location.page,
      bbox: location.bbox,
      selfRef: String(node.self_ref || ""),
      reason: "empty-formula",
    });
  }

  const priority = { page: 0, table: 1, formula: 1, picture: 2 } as const;
  return candidates.sort(
    (a, b) =>
      priority[a.kind] - priority[b.kind] ||
      a.page - b.page ||
      boxArea(b.bbox) - boxArea(a.bbox),
  );
}
