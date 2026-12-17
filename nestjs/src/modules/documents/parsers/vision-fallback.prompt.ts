import { VisionCandidateKind } from "./vision-fallback.types";

const COMMON =
  "只根据图片中可见的内容输出，不要猜测或补充图片中没有的信息；看不清的文字写 [看不清]。";

export function visionPrompt(kind: VisionCandidateKind): string {
  if (kind === "page")
    return [
      "你是文档解析助手。请按阅读顺序转写这一页图片中的全部文字。",
      "表格用 Markdown；公式用 LaTeX 完整转写，保留箭头、条件、电荷和上下标；示意图描述标题、节点、箭头方向和关键数据。",
      COMMON,
    ].join("\n");
  if (kind === "table")
    return [
      "请把图片中的表格转写为 Markdown，保留表头；无法辨认的单元格写 [看不清]。",
      COMMON,
    ].join("\n");
  if (kind === "formula")
    return [
      "请把图片中的公式完整转写为 LaTeX，保留箭头、条件、电荷和上下标，只输出公式和必要的文字说明。",
      COMMON,
    ].join("\n");
  return [
    "请读取这张文档图片区域：完整转写其中所有可辨认文字；",
    "如果包含公式或化学方程式，必须完整转写为 LaTeX 或文本，保留反应箭头、条件、电荷和上下标，不要只列名词；",
    "如果是示意图或图表，描述节点、连线、方向和关键数据。",
    COMMON,
  ].join("\n");
}
