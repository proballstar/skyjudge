/**
 * Audits one route offline: which model should run it, judged on the app's own requests?
 * It never sees right answers. A grader model scores every candidate's answer blind, and this
 * turns the scores into a recommendation. It makes no model calls itself.
 */
export interface LoggedRequest {
  id: string;
  prompt: string;
}

export interface ModelAnswer {
  id: string;
  model: string;
  answer: unknown;
}

export interface CallCost {
  /** USD per million tokens. */
  price: [input: number, output: number];
  tokensIn: number;
  tokensOut: number;
}

export interface GradingItem {
  gradingId: string;
  key: string;
  request: LoggedRequest;
  answer: unknown;
}

export interface AuditInput {
  models: Record<string, CallCost>;
  grader: CallCost;
  /** Redoes answers that fail a live check. */
  strongest: string;
  /** USD a wrong answer costs the app. */
  errorCost: number;
  /** Whether each model's answer to each request passed, in the same request order for every model. */
  passed: Record<string, boolean[]>;
}

export interface Plan {
  model: string;
  liveCheck: boolean;
}

export interface PlanResult extends Plan {
  /** USD per request, before the cost of wrong answers. */
  spend: number;
  /** Expected share of wrong answers that reach the user. */
  errorRate: number;
}

const callCost = (c: CallCost) => (c.tokensIn * c.price[0] + c.tokensOut * c.price[1]) / 1e6;
const total = (p: PlanResult, errorCost: number) => p.spend + p.errorRate * errorCost;
export const planName = (p: Plan) => (p.liveCheck ? `${p.model} + live check` : p.model);

/** The same answer written differently (spacing, key order, 5 or 5.0) counts as one. */
export function answerKey(id: string, answer: unknown): string {
  const tidy = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(tidy);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, x]) => [k, tidy(x)]),
      );
    }
    return typeof v === "string" ? v.trim().replace(/\s+/g, " ") : v;
  };
  return `${id} ${JSON.stringify(tidy(answer))}`;
}

function shuffle<T>(xs: T[], rng: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Blind grading sets: no model names, no repeats, and never two answers to one request in a set. */
export function gradingSets(
  requests: LoggedRequest[],
  answers: ModelAnswer[],
  size: number,
  rng: () => number,
): GradingItem[][] {
  const distinct = [...new Map(answers.map((a) => [answerKey(a.id, a.answer), a]))];
  const piles = requests.map((request) =>
    shuffle(
      distinct.filter(([, a]) => a.id === request.id).map(([key, a]) => ({ key, request, answer: a.answer })),
      rng,
    ),
  );
  const sets: GradingItem[][] = [];
  for (let layer = 0; piles.some((p) => p[layer]); layer++) {
    const items = shuffle(piles.flatMap((p) => (p[layer] ? [p[layer]] : [])), rng);
    for (let i = 0; i < items.length; i += size) {
      const n = sets.length + 1;
      sets.push(
        items.slice(i, i + size).map((item, j) => ({ ...item, gradingId: `g${n}-${String(j + 1).padStart(2, "0")}` })),
      );
    }
  }
  return sets;
}

/** 95% Wilson interval for k out of n. */
export function interval(k: number, n: number): [number, number] {
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z / d) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/**
 * Every plan's price and error rate, from the requests at `rows`. Half a failure is added to each
 * count, so a clean small sample is not read as "never fails".
 */
export function plans(input: AuditInput, rows?: number[]): PlanResult[] {
  const { models, passed, strongest } = input;
  const at = rows ?? passed[strongest].map((_, i) => i);
  const rate = (test: (i: number) => boolean) => (at.filter(test).length + 0.5) / (at.length + 1);
  return Object.keys(models).flatMap((model) => {
    const pin: PlanResult = {
      model,
      liveCheck: false,
      spend: callCost(models[model]),
      errorRate: rate((i) => !passed[model][i]),
    };
    if (model === strongest) return [pin];
    const redone = at.filter((i) => !passed[model][i]).length / at.length;
    return [
      pin,
      {
        model,
        liveCheck: true,
        spend: pin.spend + callCost(input.grader) + redone * callCost(models[strongest]),
        errorRate: rate((i) => !passed[model][i] && !passed[strongest][i]),
      },
    ];
  });
}

export const best = (all: PlanResult[], errorCost: number): PlanResult =>
  all.reduce((a, b) => (total(b, errorCost) < total(a, errorCost) ? b : a));

/** The best plan for each range of error cost: from this many USD per wrong answer upwards, run this. */
export function bestByErrorCost(all: PlanResult[]): { from: number; plan: PlanResult }[] {
  const cheapest = all.reduce((a, b) =>
    b.spend < a.spend || (b.spend === a.spend && b.errorRate < a.errorRate) ? b : a,
  );
  const steps = [{ from: 0, plan: cheapest }];
  for (;;) {
    const now = steps[steps.length - 1].plan;
    const next = all
      .filter((p) => p.errorRate < now.errorRate)
      .map((plan) => ({ plan, from: (plan.spend - now.spend) / (now.errorRate - plan.errorRate) }))
      .sort((a, b) => a.from - b.from || a.plan.errorRate - b.plan.errorRate)[0];
    if (!next) return steps;
    steps.push(next);
  }
}

/** How often a random part of the sample leads to the same choice as all of it. */
export function agreement(input: AuditInput, size: number, rng: () => number, draws = 2000): number {
  const all = input.passed[input.strongest].map((_, i) => i);
  const choice = planName(best(plans(input), input.errorCost));
  let same = 0;
  for (let d = 0; d < draws; d++) {
    // The full size is drawn with replacement; anything smaller without.
    const rows =
      size >= all.length ? all.map(() => Math.floor(rng() * all.length)) : shuffle(all, rng).slice(0, size);
    if (planName(best(plans(input, rows), input.errorCost)) === choice) same++;
  }
  return same / draws;
}

const usd = (x: number) => `$${x.toFixed(2)}`;
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

/** The recommendation as Markdown. */
export function report(input: AuditInput, rng: () => number): string {
  const n = input.passed[input.strongest].length;
  const all = plans(input);
  const choice = best(all, input.errorCost);
  const runner = best(all.filter((p) => p.model !== choice.model), input.errorCost);
  const failed = (m: string) => input.passed[m].filter((x) => !x).length;
  const lead = total(runner, input.errorCost) - total(choice, input.errorCost);
  const sizes = [10, 20, 30, 40].filter((s) => s < n);
  return [
    `**Run ${planName(choice)}** if a wrong answer costs you ${usd(input.errorCost)}. Based on ${n} requests.`,
    "",
    "| Model | Failed | Likely true error rate | Cost per 1,000 |",
    "|---|---|---|---|",
    ...Object.keys(input.models).map(
      (m) =>
        `| ${m} | ${failed(m)} of ${n} | ${interval(failed(m), n).map(pct).join(" to ")} | ${usd(1000 * callCost(input.models[m]))} |`,
    ),
    "",
    "| If a wrong answer costs you at least | Run | Cost per 1,000 | Expected wrong per 1,000 |",
    "|---|---|---|---|",
    ...bestByErrorCost(all).map(
      ({ from, plan }) =>
        `| ${usd(from)} | ${planName(plan)} | ${usd(1000 * plan.spend)} | ${(1000 * plan.errorRate).toFixed(0)} |`,
    ),
    "",
    `The best plan on another model is ${planName(runner)}, ${usd(1000 * lead)} worse per 1,000 requests.`,
    "",
    "| Requests in the audit | Makes the same choice |",
    "|---|---|",
    ...sizes.map((s) => `| ${s} | ${Math.round(100 * agreement(input, s, rng))}% |`),
    `| ${n}, redrawn | ${Math.round(100 * agreement(input, n, rng))}% |`,
    "",
  ].join("\n");
}
