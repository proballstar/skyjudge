import { describe, expect, it } from "vitest";
import { agreement, answerKey, best, bestByErrorCost, gradingSets, interval, planName, plans, report, type AuditInput } from "../src/auditor";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const results = (n: number, failures: number[]) => Array.from({ length: n }, (_, i) => !failures.includes(i));
const input = (over: Partial<AuditInput> = {}): AuditInput => ({
  models: {
    cheap: { price: [0.1, 0.5], tokensIn: 5000, tokensOut: 2000 },
    strong: { price: [4, 20], tokensIn: 5000, tokensOut: 200 },
  },
  grader: { price: [2, 10], tokensIn: 5000, tokensOut: 400 },
  strongest: "strong",
  errorCost: 0.1,
  passed: { cheap: results(50, [3, 20, 41]), strong: results(50, []) },
  ...over,
});

describe("grading sets", () => {
  const requests = ["a", "b", "c"].map((id) => ({ id, prompt: `Question ${id}` }));
  const answers = [
    { id: "a", model: "cheap", answer: { total: 5, order: "x" } },
    { id: "a", model: "strong", answer: { order: "x ", total: 5.0 } },
    { id: "b", model: "cheap", answer: "yes" },
    { id: "b", model: "strong", answer: "no" },
    { id: "c", model: "cheap", answer: "yes" },
  ];

  it("merges equal answers, but not equal text on different requests", () => {
    expect(answerKey("a", answers[0].answer)).toBe(answerKey("a", answers[1].answer));
    expect(gradingSets(requests, answers, 20, mulberry32(1)).flat()).toHaveLength(4);
  });

  it("never puts two answers to one request in a set, and hides the model", () => {
    const sets = gradingSets(requests, answers, 2, mulberry32(1));
    for (const set of sets) {
      expect(new Set(set.map((g) => g.request.id)).size).toBe(set.length);
      expect(set.length).toBeLessThanOrEqual(2);
    }
    expect(sets.flat().some((g) => "model" in g)).toBe(false);
    expect(new Set(sets.flat().map((g) => g.gradingId)).size).toBe(4);
  });
});

describe("recommendation", () => {
  it("does not read a clean small sample as never failing", () => {
    expect(interval(0, 60)[1]).toBeCloseTo(0.06, 2);
    expect(plans(input()).find((p) => p.model === "strong")?.errorRate).toBeGreaterThan(0);
  });

  it("moves from cheap to safer plans as errors cost more", () => {
    const all = plans(input());
    const steps = bestByErrorCost(all);
    expect(planName(steps[0].plan)).toBe("cheap");
    expect(steps.length).toBeGreaterThan(1);
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i].from).toBeGreaterThan(steps[i - 1].from);
      expect(steps[i].plan.errorRate).toBeLessThan(steps[i - 1].plan.errorRate);
    }
    // Each step agrees with choosing directly at a price inside its range.
    steps.forEach((s, i) => {
      const inside = i + 1 < steps.length ? (s.from + steps[i + 1].from) / 2 : s.from * 2 + 1;
      expect(planName(best(all, inside))).toBe(planName(s.plan));
    });
  });

  it("prices a live check from the redone share and what the strongest model also gets wrong", () => {
    const checked = plans(input({ passed: { cheap: results(50, [3, 20, 41]), strong: results(50, [3]) } }))
      .find((p) => p.model === "cheap" && p.liveCheck)!;
    const cheap = (5000 * 0.1 + 2000 * 0.5) / 1e6;
    const strong = (5000 * 4 + 200 * 20) / 1e6;
    const check = (5000 * 2 + 400 * 10) / 1e6;
    expect(checked.spend).toBeCloseTo(cheap + check + (3 / 50) * strong, 10);
    expect(checked.errorRate).toBeCloseTo(1.5 / 51, 10);
  });

  it("agrees with itself more often as the sample grows, and says what it picked", () => {
    const data = input({ errorCost: 0.3 });
    expect(agreement(data, 40, mulberry32(1))).toBeGreaterThan(agreement(data, 10, mulberry32(1)));
    expect(report(data, mulberry32(1))).toContain(`**Run ${planName(best(plans(data), 0.3))}**`);
  });
});
