import { TokenWindow } from "../../embeddings/tokenizer.service";

type Counter = (text: string) => Promise<number>;
const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });
const words = new Intl.Segmenter("zh", { granularity: "word" });
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });

/** Index of the last position <= value; -1 if all positions lie to its right. */
function floorIndex(positions: number[], value: number) {
  let low = 0,
    high = positions.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (positions[mid] <= value) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

function segmentEnds(text: string, segmenter: Intl.Segmenter) {
  return Array.from(segmenter.segment(text), (part) => part.index + part.segment.length);
}

/** ICU handles quotes and decimals; keep honorifics and initials with the following name. */
function* sentenceRanges(text: string) {
  let start = 0;
  for (const part of sentences.segment(text)) {
    const end = part.index + part.segment.length;
    if (
      end < text.length &&
      /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|e\.g|i\.e|[A-Z])\.\s*$/i.test(part.segment)
    )
      continue;
    yield { start, end };
    start = end;
  }
}

/** Context lines arrive in relevance order. A long sentence cannot consume part of the budget. */
export async function budgetedContext(text: string, count: Counter, max = 96) {
  let result = "";
  for (const line of text.split("\n")) {
    for (const { start, end } of sentenceRanges(line)) {
      const sentence = line.slice(start, end).trim();
      if (!sentence) continue;
      const candidate = result ? result + "\n" + sentence : sentence;
      if ((await count(candidate)) <= max) result = candidate;
    }
  }
  return result;
}

/** One shared boundary map preserves original sentences even where a parent cut a long sentence. */
export class SemanticWindows {
  private glyphs?: number[];
  private wordEnds?: number[];
  private levels?: number[][];
  private sentenceEnds?: number[];

  constructor(
    private readonly text: string,
    private readonly count: Counter,
    private readonly lines: boolean,
    private readonly headingEnd = 0,
  ) {}

  private boundaries() {
    if (this.levels) return this.levels;
    const paragraphs = Array.from(
      this.text.matchAll(this.lines ? /\n+/g : /\n[ \t]*\n(?:[ \t]*\n)*/g),
      (m) => m.index! + m[0].length,
    );
    if (paragraphs.at(-1) !== this.text.length) paragraphs.push(this.text.length);
    this.sentenceEnds = [0];
    let start = 0;
    for (const end of paragraphs) {
      // A PDF soft wrap is not a sentence break. Replacing a newline by a space keeps all offsets.
      const normalized = this.text.slice(start, end).replace(/\n/g, " ");
      for (const part of sentenceRanges(normalized)) this.sentenceEnds.push(start + part.end);
      start = end;
    }
    const clauses = Array.from(
      this.text.matchAll(/[，,；;：:、]+[ \t]*/g),
      (m) => m.index! + m[0].length,
    );
    this.levels = [paragraphs, this.sentenceEnds, clauses];
    return this.levels;
  }

  private async cut(start: number, covered: number, limit: number, max: number) {
    this.glyphs ??= [0, ...segmentEnds(this.text, graphemes)];
    // Probe locally so later windows never repeatedly tokenize the entire remaining document.
    const from = floorIndex(this.glyphs, start);
    const until = floorIndex(this.glyphs, limit);
    let best = from;
    let step = max;
    let high = Math.min(from + step, until);
    while ((await this.count(this.text.slice(start, this.glyphs[high]))) <= max) {
      best = high;
      if (best === until) return { end: limit, level: 0 };
      step *= 2;
      high = Math.min(from + step, until);
    }
    let low = best + 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((await this.count(this.text.slice(start, this.glyphs[mid]))) <= max) {
        best = mid;
        low = mid + 1;
      } else high = mid;
    }
    const edge = this.glyphs[best];
    if (edge <= covered) return { end: covered, level: Infinity };
    const ends = this.boundaries();
    for (let level = 0; level < 4; level++) {
      const candidates =
        level < 3 ? ends[level] : (this.wordEnds ??= segmentEnds(this.text, words));
      const min = !start && edge > this.headingEnd ? Math.max(covered, this.headingEnd) : covered;
      for (let i = floorIndex(candidates, edge); i >= 0 && candidates[i] > min; i--) {
        const end = candidates[i];
        if (
          this.glyphs[floorIndex(this.glyphs, end)] === end &&
          (await this.count(this.text.slice(start, end))) <= max
        )
          return { end, level };
      }
    }
    return { end: edge, level: 4 };
  }

  async windows(start: number, limit: number, max: number, overlap = 0): Promise<TokenWindow[]> {
    const whole = this.text.slice(start, limit);
    const total = await this.count(whole);
    if (total <= max) return [{ text: whole, start, end: limit, tokenCount: total }];
    const output: TokenWindow[] = [];
    let covered = start;
    while (covered < limit) {
      let from = covered;
      let cut = await this.cut(from, covered, limit, max);
      if (cut.end === covered) throw new Error("单个字素超出 token 预算");
      const previous = output.at(-1);
      if (previous && overlap && !this.lines) {
        this.boundaries();
        const ends = this.sentenceEnds!;
        const last = floorIndex(ends, covered);
        if (ends[last] === covered) {
          for (let i = last - 1; i >= 0 && ends[i] >= previous.start; i--) {
            const candidate = ends[i];
            if ((await this.count(this.text.slice(candidate, covered))) > overlap) break;
            const withOverlap = await this.cut(candidate, covered, limit, max);
            // Do not sacrifice the next paragraph/sentence merely to duplicate previous text.
            if (withOverlap.level > cut.level) break;
            from = candidate;
            cut = withOverlap;
          }
        }
      }
      const value = this.text.slice(from, cut.end);
      output.push({ text: value, start: from, end: cut.end, tokenCount: await this.count(value) });
      covered = cut.end;
    }
    return output;
  }
}
