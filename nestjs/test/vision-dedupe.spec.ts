import { deduplicateVisualBlocks } from "../src/modules/documents/parsers/pdf/vision/vision-output";

const block = (type: string, text: string) => ({ type, text } as any);
const native = [
  "1） 以下情况首选 MRI 检查：",
  "a. 直肠癌的术前分期",
  "b. 结直肠癌肝转移病灶的评价",
  "c. 怀疑腹膜以及肝被膜下病灶",
  "2） 肿瘤位置：",
  "a.下段：距肛缘 0- 5 cm ，S4 以下，无腹膜",
  "b.中段:距肛缘 5-10 cm ，S2-S4 水平，前壁腹膜向前返折成直肠膀胱或直肠子宫陷凹",
  "c.上段: 距肛缘 10-15 cm ， S2 以上，前面和两侧有腹膜",
  "3） 分期：",
  "T1-2：局限于直肠壁",
  "T3：穿透肌层（低信号），侵及至浆膜下或无腹膜被覆的直肠周围组织",
  "T4：穿透直肠系膜筋膜，累及直肠周围组织器官，如精囊腺、子宫等",
  "4) 直肠系膜：一个外科概念，是指盆腔筋膜脏层包裹直肠的脂肪、结缔组织及其血管和淋巴组织等。",
  "5) 淋巴结转移判断：淋巴结短径≥10 毫米或者有毛刺、边缘模糊、内部密度不均时--转移。",
].join("\n");

describe("视觉识别结果与原生文字去重", () => {
  it("去掉换行和空格不同、内容与原生文字重复的 OCR 块", () => {
    const result = deduplicateVisualBlocks(
      [
        block(
          "ocr",
          "a.直肠癌的术前分期b.结直肠癌肝转移病灶的评价c.怀疑腹膜以及肝被膜下病灶",
        ),
      ],
      native,
    );
    expect(result).toEqual([]);
  });

  it("去掉被裁剪截断的原生文字片段", () => {
    const result = deduplicateVisualBlocks(
      [block("ocr", "2) 肿瘤位"), block("ocr", "a.下段："), block("ocr", "4) 直肠系月")],
      native,
    );
    expect(result).toEqual([]);
  });

  it("保留包含原生文字未覆盖内容的知识块", () => {
    const fresh = block(
      "ocr",
      "病理类型：乳头状癌、滤泡癌、未分化癌及髓样癌，以乳头状癌最常见。",
    );
    const result = deduplicateVisualBlocks([fresh], native);
    expect(result).toEqual([fresh]);
  });

  it("保留重复原生文字但属于表格、图解或公式的块", () => {
    const table = block("table", "| 鉴别要点 | 良性 | 恶性 |");
    const figure = block("figure", "营养治疗五阶梯模式");
    const formula = block("formula", "E = mc^2");
    const result = deduplicateVisualBlocks([table, figure, formula], native);
    expect(result).toEqual([table, figure, formula]);
  });

  it("去掉模型把提示词和附近正文一起回显的块", () => {
    const echoed = block(
      "ocr",
      "局部图片或图表，勿推测裁剪外的内容。\n附近原生文字（只作为上下文，不要重复输出）：\n" +
        native,
    );
    expect(deduplicateVisualBlocks([echoed], native)).toEqual([]);
  });

  it("没有原生文字时不去重", () => {
    const item = block("ocr", "a.直肠癌的术前分期");
    expect(deduplicateVisualBlocks([item], "")).toEqual([item]);
  });
});
