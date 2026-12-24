import { type PlanResult, best, bestByErrorCost, interval } from "../../src/auditor/index.ts";
import { difference, formatCheck, matches } from "./compare.ts";
import type { Usage } from "./input.ts";
import { type Run, answerId, knownGood } from "./run.ts";

export interface Share {
  count: number;
  of: number;
  /** 95% interval. */
  range: [number, number];
}

export interface Mistake {
  id: string;
  /** The wrong fields and their right values, or without right answers, the grader's reason. */
  what: string;
  /** Whether the grader rejected it. Only known when right answers were given. */
  caught?: boolean;
}

export interface Setup extends PlanResult {
  /** Wrong answers in the sample that would have reached the user. */
  wrong: number;
  /** Share of requests the frontier model redoes. */
  redo: number;
}

export interface Result {
  examples: number;
  /** True when every example came with its right answer. Otherwise the grader decides. */
  groundTruth: boolean;
  /** The model the headline is about: the app's own outputs, or the cheapest candidate. */
  subject: string;
  subjectIsCurrent: boolean;
  /** Wrong, but would pass a format check. */
  silent: Share;
  models: { name: string; wrong: Share; costPer1k?: number; wrapped: number; examples: Mistake[] }[];
  grader: {
    name: string;
    falseRejections: Share;
    missedMistakes: Share;
    /** Share of examples where at least two models gave the same answer. */
    agreement: number;
    verdict: "trust" | "careful" | "no" | "untested";
    why: string;
    /** The grader also answered as a candidate, so it judged its own work. */
    gradedItself: boolean;
  };
  mistakeCost: number;
  /** Missing when nothing measured here can be trusted. */
  recommended?: PlanResult;
  /** What to run as a mistake gets more expensive. */
  steps: { from: number; plan: PlanResult }[];
  setups: Setup[];
  frontier: string;
  cost: { audit: number; auditBatch: number; liveCheckPer1k: number; batchCheckPer1k: number };
}

const share = (count: number, of: number): Share => ({ count, of, range: of ? interval(count, of) : [0, 1] });
const callCost = (price: [number, number], u: Usage) => (u.input * price[0] + u.output * price[1]) / 1e6;

export function analyse(run: Run, mistakeCost: number): Result {
  const n = run.rows.length;
  const groundTruth = run.rows.every((r) => r.expected !== undefined);
  const passes = (i: number, answer: unknown) => answer !== "" && (run.verdicts[answerId(run.rows[i].id, answer)]?.pass ?? false);
  const right = (i: number, answer: unknown) => (groundTruth ? answer !== "" && matches(run.rows[i].expected, answer) : passes(i, answer));
  const count = (test: (i: number) => boolean) => run.rows.filter((_, i) => test(i)).length;

  const good = knownGood(run);
  const falseRejections = share(good.filter((g) => !passes(g.row, g.answer)).length, good.length);
  const missedMistakes = share(run.planted.filter((p) => p.pass).length, run.planted.length);
  const missRate = missedMistakes.of ? missedMistakes.count / missedMistakes.of : 0;
  const agreement = knownGood({ ...run, rows: run.rows.map(({ id }) => ({ id })) }).length / n;

  const [verdict, why] = ((): [Result["grader"]["verdict"], string] => {
    if (!groundTruth && agreement < 0.5) return ["no", "The models rarely give the same answer, so there is nothing firm to check against. This looks open-ended."];
    if (good.length < 10 || run.planted.length < 10) return ["untested", `Too few answers are known to be right to test the grader. Use more examples${groundTruth ? "" : ", or add \"expected\""}.`];
    const worst = Math.max(falseRejections.count / falseRejections.of, missRate);
    if (worst > 0.1) return ["no", "The grader is wrong too often. Its verdicts would mislead you on this task."];
    if (worst > 0.05) return ["careful", "The grader makes some mistakes. Read a few of its rejections before you act on this."];
    return ["trust", "The grader rarely rejects right answers and catches planted mistakes."];
  })();

  const frontier = run.models.find((m) => m.name === run.frontier)!;
  const priced = run.models.filter((m) => m.cost);
  const check = callCost(run.grader.price, run.grader.usage);
  const spend = (m: (typeof priced)[number]) => callCost(m.cost!.price, m.cost!.usage);
  // Without right answers, the wrong ones the grader misses are invisible. Estimate them from the planted mistakes.
  const missed = (rejected: number) => (groundTruth ? 0 : (rejected * missRate) / Math.max(0.1, 1 - missRate));
  // Half a failure is added, so a clean small sample is not read as "never fails".
  const smooth = (k: number) => (k + 0.5) / (n + 1);
  const setups = priced.flatMap((m): Setup[] => {
    const wrong = count((i) => !right(i, m.answers[i]));
    const redone = count((i) => !passes(i, m.answers[i]));
    const pin: Setup = { model: m.name, liveCheck: false, spend: spend(m), wrong, redo: 0, errorRate: smooth(wrong + missed(redone)) };
    if (m === frontier) return [pin];
    // Wrong answers the check lets through, and redone ones the frontier model also gets wrong.
    const reach = count((i) => !right(i, passes(i, m.answers[i]) ? m.answers[i] : frontier.answers[i]));
    return [pin, { model: m.name, liveCheck: true, spend: pin.spend + check + (redone / n) * spend(frontier), wrong: reach, redo: redone / n, errorRate: smooth(reach + missed(redone)) }];
  });
  // A grader that fails its test cannot check live. If it also decided what is right, nothing here is firm.
  const usable = verdict === "trust" || verdict === "careful" ? setups : groundTruth ? setups.filter((s) => !s.liveCheck) : [];

  const cheapest = priced.reduce((a, b) => (spend(b) < spend(a) ? b : a));
  const subject = run.models.find((m) => m.name === run.current) ?? cheapest;
  const looksFine = formatCheck([...run.models.flatMap((m) => m.answers), ...run.rows.flatMap((r) => (r.expected === undefined ? [] : [r.expected]))]);
  const candidates = priced.filter((m) => m.name !== run.current);
  const total = (f: (batch: number) => number) =>
    candidates.reduce((s, m) => s + n * spend(m) * f(m.cost!.batch), 0) + run.grader.calls * check * f(run.grader.batch);

  return {
    examples: n,
    groundTruth,
    subject: subject.name,
    subjectIsCurrent: subject.name === run.current,
    silent: share(count((i) => looksFine(subject.answers[i]) && !right(i, subject.answers[i])), n),
    models: run.models.map((m) => ({
      name: m.name,
      wrong: share(count((i) => !right(i, m.answers[i])), n),
      costPer1k: m.cost && 1000 * spend(m),
      wrapped: m.wrapped ?? 0,
      examples: run.rows.flatMap((r, i): Mistake[] => {
        const answer = m.answers[i];
        if (right(i, answer)) return [];
        if (answer === "") return [{ id: r.id, what: "no answer", ...(groundTruth && { caught: true }) }];
        return [groundTruth ? { id: r.id, what: difference(r.expected, answer), caught: !passes(i, answer) } : { id: r.id, what: run.verdicts[answerId(r.id, answer)]?.reason ?? "no reason given" }];
      }),
    })),
    grader: { name: run.grader.name, falseRejections, missedMistakes, agreement, verdict, why, gradedItself: !groundTruth && run.models.some((m) => m.maker === run.grader.name) },
    mistakeCost,
    recommended: usable.length ? best(usable, mistakeCost) : undefined,
    steps: usable.length ? bestByErrorCost(usable) : [],
    setups,
    frontier: run.frontier,
    cost: { audit: total(() => 1), auditBatch: total((b) => b), liveCheckPer1k: 1000 * check, batchCheckPer1k: 1000 * check * run.grader.batch },
  };
}
