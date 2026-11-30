import { agreeReaction, parseReaction } from "../src/modules/documents/parsers/pdf/vision/reaction";

const reaction = {
  readable: true,
  left: ["2Ag₂O"],
  right: ["4Ag", "O₂↑"],
  arrow: "→",
  condition: "加热",
  marks: [],
};
it("agrees on original coefficients and subscripts across equivalent visual notations", () => {
  const first = parseReaction(reaction);
  const second = parseReaction({
    ...reaction,
    left: ["2Ag2O"],
    right: ["4Ag", "O2"],
    marks: [{ side: "right", index: 1, symbol: "↑" }],
  });
  expect(agreeReaction(first, second)?.formula?.latex).toBe(
    "2\\mathrm{Ag_{2}O} \\overset{\\text{加热}}{\\rightarrow} 4\\mathrm{Ag} + \\mathrm{O_{2}}\\uparrow",
  );
});
it("retains agreed species when only the gas annotation differs and flags its uncertainty", () => {
  const result = agreeReaction(
    parseReaction(reaction),
    parseReaction({ ...reaction, right: ["4Ag", "O₂"] }),
  );
  expect(result?.formula?.latex).toContain("O_{2}");
  expect(result?.formula?.latex).not.toContain("uparrow");
  expect(result?.text).toContain("附加箭头");
});
it.each([{ left: ["20Ag₂O"] }, { right: ["4Ag⁺", "O₂↑"] }, { arrow: "←" }])(
  "rejects conflicting reaction participants or direction",
  (changed) => {
    expect(
      agreeReaction(parseReaction(reaction), parseReaction({ ...reaction, ...changed })),
    ).toBeUndefined();
  },
);
it("preserves charge magnitude and rejects unreadable or incomplete reactions", () => {
  const ion = parseReaction({ ...reaction, left: ["2SO₄²⁻"] });
  expect(agreeReaction(ion, ion)?.formula?.latex).toContain("2\\mathrm{SO_{4}}^{2-}");
  expect(parseReaction({ ...reaction, left: ["?"] })).toBeUndefined();
  expect(parseReaction({ ...reaction, readable: false })).toBeUndefined();
});
