import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyse } from "../src/analyse.ts";
import { difference, formatCheck, matches, parseAnswer, plantMistake, wrappedJson } from "../src/compare.ts";
import { readRows } from "../src/input.ts";
import { defaultGrader, findModel } from "../src/providers.ts";
import { terminal } from "../src/report.ts";
import { type Run, answerId, knownGood, readVerdict } from "../src/run.ts";
import sample from "../src/sample.json";

describe("comparing answers", () => {
  it("ignores formatting but not differences that matter", () => {
    expect(matches({ total: 1234 }, parseAnswer('```json\n{"total": "$1,234.00", "extra": 1}\n```'))).toBe(true);
    expect(matches({ total: 1234 }, { total: 1235 })).toBe(false);
    expect(matches({ id: "0012" }, { id: "12" })).toBe(false);
    expect(matches({ total: 1 }, {})).toBe(false);
    expect(matches([1, 2], [1])).toBe(false);
  });

  it("finds the JSON in a reply that says more, unless there is a choice", () => {
    expect(wrappedJson('```json\n{"n": 7}\n```\n\nI left out one line, {unresolved}.')).toEqual({ n: 7 });
    expect(wrappedJson('The answer is {"n": 7}.')).toEqual({ n: 7 });
    expect(wrappedJson('```json\n{"n": 7}\n```\nor\n```json\n{"n": 8}\n```')).toBeUndefined();
    expect(wrappedJson('{"n": 7} or {"n": 8}')).toBeUndefined();
    expect(wrappedJson('{"n": 7}')).toBeUndefined();
    expect(wrappedJson('```json\n{"n": 7}\n```')).toBeUndefined();
    expect(wrappedJson("Paid in full [1].")).toBeUndefined();
  });

  it("names the fields that are wrong", () => {
    expect(difference({ a: 1, b: { c: "x" }, d: 2 }, { a: 1, b: { c: "y" } })).toBe("b: c: y, should be x; d: missing, should be 2");
    expect(difference("paid", "x".repeat(99))).toBe(`${"x".repeat(57)}..., should be paid`);
  });

  it("only passes filled answers with the usual fields", () => {
    const ok = formatCheck([{ a: 1 }, { a: 2 }, "sorry"]);
    expect([ok({ a: 9 }), ok("sorry"), ok("")]).toEqual([true, false, false]);
  });

  it("plants a real mistake wherever there is a digit or a yes/no", () => {
    for (let seed = 0; seed < 50; seed++) {
      const answer = { n: 105, id: "A-20", ok: true, name: "Bob" };
      expect(matches(answer, plantMistake(answer, seed))).toBe(false);
    }
    expect(plantMistake({ name: "Bob" }, 1)).toBeUndefined();
  });
});

describe("reading the file", () => {
  it("takes JSON or JSONL and explains what is wrong", () => {
    expect(readRows('[{"prompt":"a"}]')).toHaveLength(1);
    const [row] = readRows('{"messages":[{"role":"system","content":"s"},{"role":"user","content":"u"}]}\n');
    expect([row.system, row.messages.length]).toEqual(["s", 1]);
    expect(() => readRows('{"prompt":"a"}\nnope')).toThrow("Line 2");
    expect(() => readRows('{"text":"a"}')).toThrow("Example 1");
    expect(() => readRows('{"prompt":"a","expected":1}\n{"prompt":"b"}')).toThrow("1 of 2");
  });
});

it("finds prices under either spelling and asks for unknown ones", () => {
  expect(findModel("anthropic/claude-haiku-5.5", "openrouter", {}).price).toEqual([0.1, 0.5]);
  expect(findModel("openai:gpt-6.1-terra", "anthropic", {}).provider).toBe("openai");
  expect(() => findModel("mystery", "openai", {})).toThrow("--price mystery=");
});

it("takes the grader from the other family when both keys are set", () => {
  const both = { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b" };
  const claude = [findModel("claude-haiku-5-5", "anthropic", {})];
  const gpt = [findModel("gpt-6-luna", "openai", {})];
  expect(defaultGrader("anthropic", claude, false, both)).toBe("openai:gpt-6.1-terra");
  expect(defaultGrader("openai", gpt, false, both)).toBe("anthropic:claude-sonnet-5-6");
  // One key, a provider chosen by the user, or candidates that already mix: stay put.
  expect(defaultGrader("anthropic", claude, false, { ANTHROPIC_API_KEY: "a" })).toBe("claude-sonnet-5-6");
  expect(defaultGrader("anthropic", claude, true, both)).toBe("claude-sonnet-5-6");
  expect(defaultGrader("anthropic", [...claude, ...gpt], false, both)).toBe("claude-sonnet-5-6");
});

it("reads verdicts with text around them and rejects anything else", () => {
  expect(readVerdict('Sure: {"pass": false, "reason": "x"}')).toEqual({ pass: false, reason: "x" });
  expect(readVerdict("PASS")).toBeUndefined();
});

/** Ten rows, answers given per model, with a grader that rejects what `reject` says. */
function makeRun(answers: Record<string, unknown[]>, reject: (i: number, a: unknown) => boolean, extra: Partial<Run> = {}): Run {
  const n = Object.values(answers)[0].length;
  const cost = { price: [1, 1] as [number, number], batch: 0.5 };
  const models = Object.entries(answers).map(([name, list], m) => ({ name, maker: name, answers: list, cost: { ...cost, usage: { input: 1000 * 10 ** m, output: 0 } } }));
  const rows = Array.from({ length: n }, (_, i) => ({ id: String(i) }));
  return {
    rows,
    models,
    frontier: models[models.length - 1].name,
    grader: { name: "judge", ...cost, usage: { input: 500, output: 0 }, calls: n },
    verdicts: Object.fromEntries(models.flatMap((m) => m.answers.map((a, i) => [answerId(String(i), a), { pass: !reject(i, a) }]))),
    planted: rows.map(({ id }) => ({ id, pass: false })),
    ...extra,
  };
}
const right = Array.from({ length: 20 }, (_, i) => i);

describe("the analysis", () => {
  it("reproduces the recorded invoice audit", () => {
    const r = analyse(sample as unknown as Run, 0.5);
    expect(r.silent).toMatchObject({ count: 7, of: 60 });
    expect(r.grader).toMatchObject({ verdict: "trust", falseRejections: { count: 1, of: 60 } });
    expect(r.recommended).toMatchObject({ model: "claude-haiku-5.5", liveCheck: true });
    expect(1000 * r.recommended!.spend).toBeCloseTo(10.68, 2);
    expect(r.steps[1].from).toBeCloseTo(0.0795, 4);
    expect(analyse(sample as unknown as Run, 0.01).recommended).toMatchObject({ liveCheck: false });
  });

  it("keeps a final word with its neighbour when both fit", () => {
    const r = analyse(sample as unknown as Run, 0.5);
    const report = terminal(r, "t", false);
    expect(report).toContain("and catches\n   planted mistakes.\n");
    expect(report).toContain("Change that\n   with --mistake-cost.\n");

    r.grader.why = "x".repeat(77);
    expect(terminal(r, "t", false)).toContain(`planted\n   mistakes.\n   ${r.grader.why}\n`);
  });

  it("adds colour without changing the text", () => {
    const r = analyse(sample as unknown as Run, 0.5);
    const coloured = terminal(r, "t", true);
    expect(coloured).toContain("\x1b[31m7 of 60\x1b[39m");
    expect(coloured).toContain("\x1b[32mclaude-haiku-5.5 + check + redo\x1b[39m");
    expect(coloured.replace(/\x1b\[\d+m/g, "")).toBe(terminal(r, "t", false));
  });

  it("notices a grader that rejects right answers, and stops recommending", () => {
    const r = analyse(makeRun({ cheap: right, big: right }, (i) => i < 6), 0.5);
    expect(r.grader).toMatchObject({ verdict: "no", falseRejections: { count: 6, of: 20 } });
    expect(r.recommended).toBeUndefined();
  });

  it("still recommends a model without a check when right answers are given", () => {
    const run = makeRun({ cheap: right, big: right }, (i) => i < 6);
    run.rows = run.rows.map((row, i) => ({ ...row, expected: i }));
    expect(analyse(run, 0.5)).toMatchObject({ silent: { count: 0 }, recommended: { model: "cheap", liveCheck: false } });
  });

  it("says a small audit is too small, not that the grader is bad", () => {
    const run = makeRun({ cheap: right, big: right }, () => true);
    run.planted = run.planted.slice(0, 3);
    expect(analyse(run, 0.5)).toMatchObject({ grader: { verdict: "untested", why: expect.stringContaining('add "expected"') }, recommended: undefined });
    run.rows = run.rows.map((row, i) => ({ ...row, expected: i }));
    const r = analyse(run, 0.5);
    expect(r.grader.why).not.toContain("expected");
    expect(r.recommended).toMatchObject({ liveCheck: false });
    expect(terminal(r, "t", false)).toContain("Not enough examples to tell");
  });

  it("calls a task open-ended when the models never agree", () => {
    const r = analyse(makeRun({ cheap: right.map((i) => `a ${i}`), big: right.map((i) => `b ${i}`) }, () => false), 0.5);
    expect(r.grader.why).toContain("open-ended");
  });

  it("does not count a model agreeing with its own logs", () => {
    const run = makeRun({ logs: right, cheap: right }, () => false);
    run.models[0].maker = "cheap";
    expect(knownGood(run)).toHaveLength(0);
  });

  it("raises error rates when the grader misses planted mistakes", () => {
    const answers = { cheap: right.map((i) => (i < 5 ? 99 : i)), mid: right, big: right };
    const strict = makeRun(answers, (i, a) => a !== i);
    const lax = { ...strict, planted: strict.planted.map((p, i) => ({ ...p, pass: i < 2 })) };
    const rate = (run: Run) => analyse(run, 0.5).setups.find((s) => s.model === "cheap" && s.liveCheck)!.errorRate;
    expect(rate(lax)).toBeGreaterThan(rate(strict));
  });
});

describe("the built command", () => {
  const dir = mkdtempSync(join(tmpdir(), "sky-router-audit-"));
  const seen: { url: string; headers: Record<string, unknown>; body: any }[] = [];
  let server: Server;
  let base = "";

  beforeAll(async () => {
    await build({ configFile: "cli/vite.config.ts", logLevel: "silent", build: { outDir: join(dir, "dist"), emptyOutDir: true } });
    server = createServer((req, res) => {
      let text = "";
      req.on("data", (d) => (text += d));
      req.on("end", () => {
        const body = JSON.parse(text);
        seen.push({ url: req.url!, headers: req.headers, body });
        if (seen.length === 1) return res.writeHead(429, { "retry-after": "0" }).end("slow down");
        const anthropic = req.url === "/v1/messages";
        const prompt: string = body.messages.at(-1).content;
        const n = Number(prompt.match(/double (\d+)/)![1]);
        const answer = prompt.match(/<answer>\n(.*)\n<\/answer>/)?.[1];
        // The cheap model gets every fifth one wrong.
        const reply = answer ? JSON.stringify({ pass: JSON.parse(answer).result === 2 * n }) : JSON.stringify({ result: 2 * n + (/haiku|luna/.test(body.model) && n % 5 === 0 ? 1 : 0) });
        // The cheap Claude model likes to explain itself.
        const said = !answer && /haiku/.test(body.model) ? `\`\`\`json\n${reply}\n\`\`\`\n\nI doubled it.` : reply;
        res.end(
          JSON.stringify(
            anthropic
              ? { stop_reason: "end_turn", content: [{ type: "text", text: said }], usage: { input_tokens: 100, output_tokens: 20 } }
              : { choices: [{ finish_reason: "stop", message: { content: reply } }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
          ),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    writeFileSync(join(dir, "in.jsonl"), Array.from({ length: 40 }, (_, i) => JSON.stringify({ prompt: `double ${i + 10}` })).join("\n"));
  });
  afterAll(() => server.close());

  const cli = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, [join(dir, "dist/cli.js"), ...args], { cwd: dir, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => done({ code, out }));
    });

  it("writes a starter file that plans as it is, and never overwrites one", async () => {
    expect((await cli(["--version"])).out).toMatch(/^\d+\.\d+\.\d+\n$/);
    expect(await cli(["--init", "start.jsonl"])).toMatchObject({ code: 0 });
    const plan = await cli(["start.jsonl", "--dry-run"]);
    expect(plan.out).toContain("3 examples");
    expect(plan.out).toContain("assumes OpenRouter");
    writeFileSync(join(dir, "mine.jsonl"), "keep me");
    expect(await cli(["--init", "mine.jsonl"])).toMatchObject({ code: 1, out: expect.stringContaining("already exists") });
    expect(readFileSync(join(dir, "mine.jsonl"), "utf8")).toBe("keep me");
  });

  it("shows what went wrong in the sample report", async () => {
    await cli(["--sample", "--out", "sample.md"]);
    const report = readFileSync(join(dir, "sample.md"), "utf8");
    expect(report.match(/^\| \S+ \| inv-\d+ \| .+, should be .+ \| (yes|\*\*no\*\*) \|$/gm)).toHaveLength(8);
    expect(report).toContain("Checking live makes every request wait");
  });

  it("shows the sample and plans a run without a key or any calls", async () => {
    expect((await cli(["--dry-run"])).out).toContain("12% of claude-haiku-5.5 answers are wrong but look fine");
    const plan = await cli(["in.jsonl", "--dry-run"]);
    expect(plan.out).toContain("no calls made");
    expect(seen).toHaveLength(0);
    expect(await cli(["in.jsonl", "--yes"])).toMatchObject({ code: 1, out: expect.stringContaining("OPENROUTER_API_KEY") });
    expect(await cli(["in.jsonl"], { OPENAI_API_KEY: "k" })).toMatchObject({ code: 1, out: expect.stringContaining("--yes") });
  });

  it("sends grading to OpenAI and answering to Anthropic when both keys are set", async () => {
    seen.length = 0;
    const env = { ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: base, OPENAI_API_KEY: "k", OPENAI_BASE_URL: `${base}/v1` };
    const plan = await cli(["in.jsonl", "--dry-run"], env);
    expect(plan.out).toContain("Sent to  anthropic, openai, with your keys");
    expect(await cli(["in.jsonl", "--yes", "--limit", "20"], env)).toMatchObject({ code: 0 });
    const grading = (s: (typeof seen)[number]) => s.body.messages.at(-1).content.includes("<answer>");
    expect(seen.some(grading)).toBe(true);
    expect(seen.every((s) => (s.url === "/v1/messages") === !grading(s))).toBe(true);
  });

  it.each([
    ["ANTHROPIC", "", "claude-haiku-5-5", "claude-sonnet-5-6", "/v1/messages"],
    ["OPENAI", "/v1", "gpt-6-luna", "gpt-6.1-terra", "/v1/chat/completions"],
  ])("audits through %s, retries, writes reports and reruns for free", async (name, path, cheap, mid, url) => {
    seen.length = 0;
    const env = { [`${name}_API_KEY`]: "test-key", [`${name}_BASE_URL`]: base + path };
    const { code, out } = await cli(["in.jsonl", "--yes", "--out", "r.json", "--out", "r.md"], env);
    expect(out).toContain(`20% of ${cheap} answers are wrong but look fine`);
    expect(code).toBe(0);
    expect(out.includes("text around its JSON in 40 of 40")).toBe(name === "ANTHROPIC");
    const r = JSON.parse(readFileSync(join(dir, "r.json"), "utf8"));
    expect(r.grader).toMatchObject({ verdict: "trust", falseRejections: { count: 0, of: 40 }, missedMistakes: { count: 0 } });
    // The mid-tier model makes no mistakes here and costs less than checking the cheap one.
    expect(r.recommended).toMatchObject({ model: mid, liveCheck: false });
    expect(readFileSync(join(dir, "r.md"), "utf8")).not.toContain("double ");
    expect(seen.every((s) => s.url === url)).toBe(true);
    expect(seen[0].body).not.toHaveProperty("temperature");
    const calls = seen.length;
    await cli(["in.jsonl", "--yes"], env);
    expect(seen).toHaveLength(calls);
  });
});
