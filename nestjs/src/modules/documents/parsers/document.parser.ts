/** 从 Docling PDF 解析结果或 UTF-8 Markdown 提取带位置的文本块。 */
import { Injectable, Optional } from "@nestjs/common";
import { ApiError } from "../../../common/api-error";
import { ParsedDocument, paragraphBlocks } from "./parsed-document";
import { DoclingParser } from "./docling.parser";
import { ParseContext } from "./parse-context";

type PageProgress = (done: number, total: number) => void | Promise<void>;

@Injectable()
export class DocumentParser {
  constructor(@Optional() private readonly docling?: DoclingParser) {}
  validateFilename(filename: string): void {
    if (
      !filename ||
      filename.length > 255 ||
      /[\\/\x00-\x1f]/.test(filename) ||
      !/\.(pdf|md)$/i.test(filename)
    )
      throw new ApiError(400, "文件必须是 PDF 或 Markdown 格式！");
  }

  async parse(bytes: Buffer, filename: string): Promise<string> {
    return (await this.parseStructured(bytes, filename)).text;
  }

  async parseStructured(
    bytes: Buffer,
    filename: string,
    progress?: PageProgress,
    context?: ParseContext,
  ): Promise<ParsedDocument> {
    this.validateFilename(filename);
    if (!bytes.length) throw new ApiError(400, "文件不能为空");
    if (!/\.pdf$/i.test(filename)) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
      } catch {
        throw new ApiError(400, "Markdown 必须使用 UTF-8 编码");
      }
      if (!text.trim()) throw new ApiError(400, "文档内容不能为空");
      await progress?.(1, 1);
      return { text, blocks: paragraphBlocks(text, null) };
    }
    if (!this.docling) throw new ApiError(500, "Docling 解析服务未配置");
    return this.docling.parseStructured(bytes, filename, progress, context);
  }

  /**
   * Docling parses a document as one structured unit so cross-page paragraphs
   * and tables keep one SourceUnit. Indexing consumes the yielded document.
   */
  async *parsePages(
    bytes: Uint8Array,
    context?: ParseContext,
    progress?: PageProgress,
  ): AsyncGenerator<ParsedDocument> {
    if (!this.docling) throw new ApiError(500, "Docling 解析服务未配置");
    const document = await this.docling.parseStructured(
      Buffer.from(bytes),
      "document.pdf",
      progress,
      context,
    );
    yield document;
  }
}
