import { RegionBox, SourceUnitLocation } from "./parsed-document";

export type DoclingNode = Record<string, any>;

export interface DoclingPageInfo {
  page: number;
  width: number;
  height: number;
}

export interface DoclingNodeEntry {
  kind: "text" | "table" | "picture" | "group";
  node: DoclingNode;
}

export function isFurnitureNode(node: DoclingNode): boolean {
  return (
    node?.content_layer === "furniture" ||
    node?.label === "page_header" ||
    node?.label === "page_footer"
  );
}

const clamp = (value: number) => Math.max(0, Math.min(1, value));

export function doclingRefs(node: DoclingNode): string[] {
  return Array.isArray(node?.children)
    ? node.children
        .map((child: any) => child?.$ref)
        .filter((ref: unknown): ref is string => typeof ref === "string")
    : [];
}

export function doclingNodes(document: DoclingNode): Map<string, DoclingNodeEntry> {
  const nodes = new Map<string, DoclingNodeEntry>();
  for (const [kind, key] of [
    ["text", "texts"],
    ["table", "tables"],
    ["picture", "pictures"],
    ["group", "groups"],
  ] as const)
    for (const node of document[key] || [])
      if (node?.self_ref) nodes.set(node.self_ref, { kind, node });
  return nodes;
}

export function doclingBodyOrder(
  document: DoclingNode,
  nodes: Map<string, DoclingNodeEntry>,
): { kind: "text" | "table" | "picture"; node: DoclingNode }[] {
  const ordered: { kind: "text" | "table" | "picture"; node: DoclingNode }[] = [];
  const visited = new Set<string>();
  const visit = (ref: string) => {
    if (!ref || visited.has(ref)) return;
    visited.add(ref);
    const entry = nodes.get(ref);
    if (!entry) return;
    if (entry.kind === "group") {
      for (const child of doclingRefs(entry.node)) visit(child);
      return;
    }
    ordered.push({ kind: entry.kind, node: entry.node });
  };
  for (const child of doclingRefs(document.body || {})) visit(child);
  if (!ordered.length)
    for (const kind of ["text", "table", "picture"] as const)
      for (const node of document[`${kind}s`] || [])
        ordered.push({ kind, node });
  return ordered;
}

export function doclingCaptionText(
  node: DoclingNode,
  nodes: Map<string, DoclingNodeEntry>,
): string {
  return (node?.captions || [])
    .map((caption: any) => nodes.get(caption?.$ref)?.node?.text)
    .filter((text: unknown): text is string => typeof text === "string" && !!text.trim())
    .join("\n");
}

export function doclingPictureChildTexts(
  node: DoclingNode,
  nodes: Map<string, DoclingNodeEntry>,
  bodyTextValues: Set<string>,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const collect = (ref: string) => {
    const entry = nodes.get(ref);
    if (!entry) return;
    if (entry.kind === "group") {
      for (const child of doclingRefs(entry.node)) collect(child);
      return;
    }
    if (entry.kind !== "text") return;
    const value = String(entry.node.text ?? entry.node.orig ?? "").trim();
    if (!value || bodyTextValues.has(value) || seen.has(value)) return;
    seen.add(value);
    result.push(value);
  };
  for (const child of doclingRefs(node)) collect(child);
  return result;
}

export function doclingTableCells(node: DoclingNode): { text: string }[] {
  const cells: any[] = Array.isArray(node?.data?.table_cells) ? node.data.table_cells : [];
  return cells.map((cell) => ({ text: String(cell?.text ?? "") }));
}

export function doclingNormalizeBox(
  bbox: DoclingNode,
  page: DoclingPageInfo | undefined,
): RegionBox {
  const width = page?.width || 1;
  const height = page?.height || 1;
  const l = Number(bbox?.l ?? 0),
    r = Number(bbox?.r ?? width),
    t = Number(bbox?.t ?? 0),
    b = Number(bbox?.b ?? height);
  const topLeft = String(bbox?.coord_origin || "BOTTOMLEFT").toUpperCase() === "TOPLEFT";
  const y0 = topLeft ? t / height : 1 - t / height;
  const y1 = topLeft ? b / height : 1 - b / height;
  return [
    clamp(Math.min(l, r) / width),
    clamp(Math.min(y0, y1)),
    clamp(Math.max(l, r) / width),
    clamp(Math.max(y0, y1)),
  ];
}

export function doclingNodeLocations(
  node: DoclingNode,
  pages: Map<number, DoclingPageInfo>,
): SourceUnitLocation[] {
  const provs: DoclingNode[] = Array.isArray(node.prov) ? node.prov : [];
  const locations = provs
    .filter((prov) => Number.isFinite(Number(prov?.page_no)) && prov?.bbox)
    .map((prov) => {
      const page = Number(prov.page_no);
      return { page, bbox: doclingNormalizeBox(prov.bbox, pages.get(page)) };
    });
  return locations.length ? locations : [{ page: 1, bbox: [0, 0, 1, 1] }];
}
