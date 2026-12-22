export const fixtures = [
  "en-report.md",
  "zh-plan.md",
  "agent-report.html",
  "long.md",
];
export const passage = (f) =>
  f === "zh-plan.md"
    ? "读者在做出决定之前会再次查看摘要。"
    : "Readers revisited the summary before making a decision.";
