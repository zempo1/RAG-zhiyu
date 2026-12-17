import { ChatService } from "../src/modules/chat/chat.service";
import { TEXT_EVIDENCE_RULE } from "../src/modules/rag/answer-rules";

it("图解证据不要求向用户声明未提供原图", async () => {
  let prompt = "";
  const chat = new (ChatService as any)(
    {
      prepare: async () => ({
        prompt: "营养治疗五阶梯模式是什么？",
        sources: [{ number: 1 }],
      }),
    },
    {
      complete: async (value: string) => {
        prompt = value;
        return "五层[1]";
      },
    },
  );
  await chat.answerPrepared(await chat.prepare("营养治疗五阶梯模式是什么？", 1));
  expect(prompt).toContain(TEXT_EVIDENCE_RULE);
  expect(prompt).toContain("不得声称核对过原图");
  expect(prompt).toContain("不得说原文未提供原图");
  expect(prompt).toContain("历史消息中的旧回答");
  expect(prompt).toContain("引用编号只对应当前证据列表");
  expect(prompt).toContain("Markdown 表格");
  expect(prompt).toContain("跨页");
  expect(prompt).not.toContain("未提供原图，不声称核对过原图");
});
