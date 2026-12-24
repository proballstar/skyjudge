import type { PlanResult } from "../../src/auditor/index.ts";
import type { Result, Share } from "./analyse.ts";

const usd = (x: number) => (x > 0 && x < 0.01 ? "under $0.01" : `$${x.toFixed(2)}`);
const pct = (x: number) => `${Math.round(100 * x)}%`;
const rate = (s: Share) => (s.of ? pct(s.count / s.of) : "unknown");
const likely = (s: Share) => `likely ${pct(s.range[0])} to ${pct(s.range[1])}`;
const TRUST = { trust: "Trust it", careful: "Be careful", no: "Don't trust it", untested: "Not enough examples to tell" };

function table(rows: string[][], align: "left" | "right" = "right"): string[] {
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => r.map((cell, c) => (c && align === "right" ? cell.padStart(widths[c]) : cell.padEnd(widths[c]))).join("   ").trimEnd());
}

/** The words shared by the terminal and Markdown reports. */
function parts(r: Result) {
  const name = (p: PlanResult) => (p.liveCheck ? `${p.model} + ${r.grader.name} check + ${r.frontier} redo` : `${p.model} alone`);
  const short = (p: PlanResult) => (p.liveCheck ? `${p.model} + check + redo` : `${p.model} alone`);
  const g = r.grader;
  const right = r.groundTruth ? "right answers" : "answers that several models agreed on";
  const firm = r.groundTruth || g.verdict === "trust" || g.verdict === "careful";
  const steps = r.steps.map(({ from, plan }, i) => {
    const to = r.steps[i + 1]?.from;
    const range = !i ? (to === undefined ? "At any cost" : `Under ${usd(to)}`) : to === undefined ? `${usd(from)} or more` : `${usd(from)} to ${usd(to)}`;
    return [range, short(plan)];
  });
  const live = r.recommended?.liveCheck ? r.setups.find((s) => s.liveCheck && s.model === r.recommended!.model) : undefined;
  return {
    silent: {
      head: `${rate(r.silent)} of ${r.subject} answers are wrong but look fine`,
      detail: `${r.silent.count} of ${r.silent.of} pass a format check and are still wrong (${likely(r.silent)}).${firm ? "" : ` This rests on a grader that ${g.verdict === "no" ? "failed its test" : "could not be tested"}, so treat it as unknown.`}`,
    },
    grader: {
      head: `${rate(g.falseRejections)} false rejections. ${TRUST[g.verdict]}`,
      detail: `${g.name} rejected ${g.falseRejections.count} of ${g.falseRejections.of} ${right} and missed ${g.missedMistakes.count} of ${g.missedMistakes.of} planted mistakes. ${g.why}`,
    },
    setup: r.recommended
      ? { head: `${name(r.recommended)}, ${usd(1000 * r.recommended.spend)} per 1,000`, detail: `Cheapest overall if a wrong answer costs you ${usd(r.mistakeCost)}. Change that with --mistake-cost.` }
      : { head: "None", detail: `${g.verdict === "no" ? "The grader can't be trusted on this task" : "The grader could not be tested"}, so there is nothing to base a choice on. Add "expected" answers${g.verdict === "no" ? "" : " or more examples"}.` },
    setups: [
      ["Setup", "Per 1,000", "Wrong", "Per 1,000 with mistakes"],
      ...r.setups.map((s) => [short(s), usd(1000 * s.spend), `${s.wrong} of ${r.examples}`, usd(1000 * (s.spend + s.errorRate * r.mistakeCost))]),
    ],
    steps,
    costs: [
      `This audit: ${usd(r.cost.audit)} at normal prices, ${usd(r.cost.auditBatch)} through batch APIs.`,
      `Checking every answer live: ${usd(r.cost.liveCheckPer1k)} per 1,000. Grading the same answers in batch: ${usd(r.cost.batchCheckPer1k)}.`,
    ],
    notes: [
      ...(live ? [`Checking live makes every request wait for ${g.name} too, and ${pct(live.redo)} of them for ${r.frontier}. That suits background work better than a user who is waiting.`] : []),
      ...(r.examples < 40 ? [`Only ${r.examples} examples. Use at least 40, ideally 60.`] : []),
      ...(r.groundTruth ? [] : ["No \"expected\" answers, so the grader decides what is wrong. Several models can also agree on a wrong answer, so read a few rejections yourself."]),
      ...r.models.filter((m) => m.wrapped).map((m) => `${m.name} put other text around its JSON in ${m.wrapped} of ${r.examples} answers. Only the JSON was judged. If your app parses the whole reply, ask for JSON only or use structured outputs.`),
      ...(g.gradedItself ? [`${g.name} also graded its own answers, so its error rate may look better than it is.`] : []),
      ...r.models.filter((m) => m.costPer1k === undefined).map((m) => `${m.name} is left out of the setups. To price it, give --current <model> and "usage" on every example.`),
      "The last column adds half a mistake to each count, so 0 wrong is not read as never wrong.",
    ],
  };
}

export function terminal(r: Result, title: string, color: boolean): string {
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const paint = (code: number, s: string) => (color ? `\x1b[${code}m${s}\x1b[39m` : s);
  const red = (s: string) => paint(31, s);
  const green = (s: string) => paint(32, s);
  const p = parts(r);
  const wrap = (text: string) => {
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(" ")) {
      if (line && line.length + 1 + word.length > 76) {
        lines.push(line);
        line = "";
      }
      line = line ? `${line} ${word}` : word;
    }
    if (lines.length && !line.includes(" ")) {
      const prev = lines[lines.length - 1];
      const split = prev.lastIndexOf(" ");
      if (split > 0 && prev.length - split + line.length <= 76) {
        lines[lines.length - 1] = prev.slice(0, split);
        line = prev.slice(split + 1) + " " + line;
      }
    }
    return [...lines, line].map((l) => dim(`   ${l.trimEnd()}`));
  };
  const headline = (n: number, label: string, { head, detail }: { head: string; detail: string }) => [bold(`${n}. ${label}: ${head}`), ...wrap(detail), ""];
  const [top, ...rest] = table(p.setups);
  // Coloured after the table is laid out, so the codes don't upset the widths.
  const rows = rest.map((line, i) => {
    const s = r.setups[i];
    const wrong = `${s.wrong} of ${r.examples}`;
    const at = line.indexOf(wrong, p.setups[i + 1][0].length);
    const picked = s.model === r.recommended?.model && s.liveCheck === r.recommended.liveCheck;
    const name = line.slice(0, p.setups[i + 1][0].length);
    return (picked ? green(name) : name) + line.slice(name.length, at) + (s.wrong ? red : green)(wrong) + line.slice(at + wrong.length);
  });
  const trust = { trust: green, careful: (s: string) => paint(33, s), no: red, untested: (s: string) => paint(33, s) }[r.grader.verdict];
  const share = (r.silent.count ? red : green)(rate(r.silent));
  const silent = { ...p.silent, head: p.silent.head.replace(rate(r.silent), share) };
  const grader = { ...p.grader, head: p.grader.head.replace(TRUST[r.grader.verdict], trust(TRUST[r.grader.verdict])) };
  const mistakes = r.models.find((m) => m.name === r.subject)!.examples.slice(0, 3);
  const setup = r.recommended ? { ...p.setup, head: green(p.setup.head) } : p.setup;
  return [
    "",
    title,
    "",
    ...headline(1, "Silent errors", silent).slice(0, -1),
    ...mistakes.map((m) => dim(`     ${m.id}  ${m.what}`)),
    "",
    ...headline(2, "Grader", grader),
    ...headline(3, "Recommended", setup),
    dim(top),
    ...rows,
    "",
    ...(p.steps.length ? ["If a wrong answer costs you", ...table(p.steps.map(([a, b]) => [`  ${a}`, b]), "left"), ""] : []),
    ...p.costs,
    "",
    ...p.notes.flatMap(wrap).map((l) => l.replace("   ", "")),
    "",
  ].join("\n");
}

export function markdown(r: Result, title: string): string {
  const p = parts(r);
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");
  const md = (rows: string[][]) => [rows[0], rows[0].map(() => "---"), ...rows.slice(1)].map((row) => `| ${row.map(cell).join(" | ")} |`);
  const failures = r.models.flatMap((m) => m.examples.map((e) => [m.name, e.id, e.what, ...(r.groundTruth ? [e.caught ? "yes" : "**no**"] : [])]));
  return [
    "# LLM correctness audit",
    "",
    title,
    "",
    ...[["Silent errors", p.silent], ["Grader", p.grader], ["Recommended", p.setup]].flatMap(([label, x], i) => {
      const { head, detail } = x as { head: string; detail: string };
      return [`## ${i + 1}. ${label}: ${head}`, "", detail, ""];
    }),
    "## Setups",
    "",
    ...md(p.setups),
    "",
    ...(p.steps.length ? [...md([["If a wrong answer costs you", "Run"], ...p.steps]), ""] : []),
    ...p.costs.flatMap((c) => [c, ""]),
    ...p.notes.map((n) => `- ${n}`),
    "",
    ...(failures.length ? ["## Wrong answers", "", ...md([["Model", "Example", ...(r.groundTruth ? ["What was wrong", "Caught by the grader"] : ["Grader's reason"])], ...failures]), ""] : []),
  ].join("\n");
}
