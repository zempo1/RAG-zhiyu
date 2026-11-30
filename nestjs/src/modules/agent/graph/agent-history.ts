import type { HistoryTurn } from "../../rag/quality.types";
import type { TokenizerService } from "../../embeddings/tokenizer.service";

/** Keep complete recent exchanges. Only compress the newest exchange if it alone exceeds budget. */
export async function agentHistory(
  input: HistoryTurn[],
  budget: number,
  tokenizer: TokenizerService,
) {
  const messages = input.slice(-12).map(({ role, content, citations }) => ({
    role,
    content,
    citations: citations?.map(({ number, documentId, filename }) => ({
      number,
      documentId,
      filename,
    })),
  }));
  const rounds: (typeof messages)[] = [];
  for (const message of messages) {
    if (message.role === "user") rounds.push([]);
    if (rounds.length) rounds[rounds.length - 1].push(message);
  }
  let history: typeof messages = [];
  for (const round of rounds.reverse()) {
    const candidate = [...round, ...history];
    if ((await tokenizer.count(JSON.stringify(candidate))) <= budget) {
      history = candidate;
      continue;
    }
    if (history.length) break;
    // Preserve document references and both ends of long messages (often the conclusion).
    while ((await tokenizer.count(JSON.stringify(round))) > budget) {
      const longest = round.reduce((a, b) => (a.content.length >= b.content.length ? a : b));
      const chars = Array.from(longest.content);
      if (chars.length > 16) {
        const keep = Math.floor(chars.length / 4);
        longest.content = chars.slice(0, keep).join("") + "…" + chars.slice(-keep).join("");
        continue;
      }
      const cited = round.find((m) => m.citations?.length);
      if (!cited?.citations) return [];
      cited.citations.pop();
    }
    return round;
  }
  return history;
}
