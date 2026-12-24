import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { analyse } from "./analyse.ts";
import { type Row, UserError, readRows } from "./input.ts";
import { DEFAULTS, KEYS, type Model, PRICES_AS_OF, type Provider, cached, caller, defaultGrader, findModel } from "./providers.ts";
import { markdown, terminal } from "./report.ts";
import { type Run, collect } from "./run.ts";
import { STARTER } from "./starter.ts";
import { version } from "../package.json";
import sample from "./sample.json";

const HELP = `sky-router-audit: find out how often your cheap model is silently wrong

  npx sky-router-audit --sample                 a recorded real audit, no API key needed
  npx sky-router-audit --init                   write a starter examples.jsonl to fill in
  npx sky-router-audit examples.jsonl --dry-run the plan and rough cost, no calls made
  npx sky-router-audit examples.jsonl           the audit

One example per line, like this:

  {"prompt": "Extract the total as JSON: ...", "expected": {"total": 120.5}}

Only "prompt" is required. Text only, so turn PDFs and images into text first. You can
add "id", "system", "output" (what your app returned), "expected" (the right answer) and
"usage" ({"input": 900, "output": 120} tokens).
"messages" works in place of "prompt". Use 40 to 60 examples.

Set one key: OPENROUTER_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY.

  --provider <name>      use only this one: openrouter, anthropic or openai
  --models <a,b,c>       models to compare, cheapest first; the last one redoes rejected answers
  --grader <model>       model that checks the answers; with both an Anthropic and an
                         OpenAI key, it comes from the other family by default
  --current <model>      the model that wrote "output"
  --mistake-cost <usd>   what one wrong answer costs you (default 0.50)
  --price <model=in,out> USD per million tokens, for a model without a known price
  --limit <n>            use only the first n examples
  --concurrency <n>      calls at once (default 4)
  --out <file>           also write a report, .md or .json; repeat for both
  --yes                  don't ask before spending
  --version              print the version
`;

const FLAGS = {
  sample: { type: "boolean" },
  init: { type: "boolean" },
  version: { type: "boolean", short: "v" },
  "dry-run": { type: "boolean" },
  provider: { type: "string" },
  models: { type: "string" },
  grader: { type: "string" },
  current: { type: "string" },
  "mistake-cost": { type: "string", default: "0.50" },
  price: { type: "string", multiple: true, default: [] as string[] },
  limit: { type: "string" },
  concurrency: { type: "string", default: "4" },
  out: { type: "string", multiple: true, default: [] as string[] },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
} as const;

function readFlags(args: string[]) {
  try {
    return parseArgs({ args, options: FLAGS, allowPositionals: true });
  } catch (e) {
    throw new UserError((e as Error).message);
  }
}

function positive(name: string, text: string, whole = false): number {
  const n = Number(text);
  if (!text.trim() || !Number.isFinite(n) || n < 0 || (whole && (n < 1 || !Number.isInteger(n)))) throw new UserError(`--${name} needs a ${whole ? "whole number above 0" : "number"}, not "${text}".`);
  return n;
}

function readPrices(all: readonly string[]): Record<string, [number, number]> {
  return Object.fromEntries(
    all.map((text) => {
      const [, name, input, output] = text.match(/^(.+)=([\d.]+),([\d.]+)$/) ?? [];
      if (!name || Number.isNaN(Number(input)) || Number.isNaN(Number(output))) throw new UserError(`--price should look like some-model=0.10,0.50, not "${text}".`);
      return [name, [Number(input), Number(output)]];
    }),
  );
}

/** Rough on purpose: four characters a token, and a guess at how much each model writes. */
function estimate(rows: Row[], candidates: Model[], grader: Model): number {
  const chars = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v ?? "")).length;
  const input = rows.reduce((s, r) => s + chars(r.system) + r.messages.reduce((t, m) => t + chars(m.content), 0), 0) / 4;
  const price = (m: Model, tokensIn: number, tokensOut: number) => (tokensIn * m.price[0] + tokensOut * m.price[1]) / 1e6;
  const n = rows.length;
  // At worst every answer is different, plus one planted mistake per example.
  const graded = candidates.length + 1 + (rows[0].output === undefined ? 0 : 1);
  return candidates.reduce((s, m) => s + price(m, input, 800 * n), 0) + graded * price(grader, input + 500 * n, 400 * n);
}

async function main() {
  const { values: flags, positionals } = readFlags(process.argv.slice(2));
  const [file] = positionals;
  if (flags.version) return console.log(version);
  if (flags.init) {
    const target = file ?? "examples.jsonl";
    if (existsSync(target)) throw new UserError(`${target} already exists, so nothing was written.`);
    writeFileSync(target, STARTER);
    return console.log(`Wrote ${target} with 3 made-up examples. Replace them with 40 to 60 of your own requests, then see the plan:\n\n  npx sky-router-audit ${target} --dry-run\n`);
  }
  if (positionals.length > 1) throw new UserError("Give one file at a time.");
  if (flags.help || (!file && !flags.sample && !flags["dry-run"])) return console.log(HELP);
  for (const out of flags.out) if (![".md", ".json"].includes(extname(out))) throw new UserError(`--out needs a .md or .json file, not "${out}".`);
  const mistakeCost = positive("mistake-cost", flags["mistake-cost"]);
  const concurrency = positive("concurrency", flags.concurrency, true);

  const finish = (run: Run, title: string) => {
    const result = analyse(run, mistakeCost);
    console.log(terminal(result, title, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR));
    for (const out of flags.out) {
      writeFileSync(out, extname(out) === ".json" ? `${JSON.stringify(result, null, 2)}\n` : markdown(result, title));
      console.log(`Wrote ${out}`);
    }
  };

  if (!file || flags.sample) {
    if (file) throw new UserError("--sample uses its own data. Leave out the file, or leave out --sample.");
    finish(sample as unknown as Run, "Recorded sample: 60 questions about 35 real scanned invoices. No calls made.");
    console.log("Grok's output token count is a guess; the others come from real runs, at list prices.\nTry your own: npx sky-router-audit --init writes a starter examples.jsonl.\n");
    return;
  }

  if (!existsSync(file)) throw new UserError(`There is no file at ${file}.`);
  let rows = readRows(readFileSync(file, "utf8"));
  if (flags.limit) rows = rows.slice(0, positive("limit", flags.limit, true));
  if (flags.provider && !(flags.provider in KEYS)) throw new UserError(`--provider must be openrouter, anthropic or openai, not "${flags.provider}".`);
  const found = (Object.keys(KEYS) as Provider[]).find((p) => process.env[KEYS[p]]);
  const provider = (flags.provider as Provider | undefined) ?? found ?? "openrouter";
  const prices = readPrices(flags.price);
  const model = (name: string) => findModel(name.trim(), provider, prices);
  const current = flags.current ? model(flags.current) : undefined;
  if (current && rows[0].output === undefined) throw new UserError("--current names the model behind \"output\", but the examples have no \"output\".");
  const names = flags.models?.split(",").filter((s) => s.trim()) ?? DEFAULTS[provider].models;
  if (!names.length) throw new UserError("--models needs at least one model.");
  let candidates = names.map(model);
  if (new Set(candidates.map((c) => c.id)).size < candidates.length) throw new UserError("--models lists the same model twice.");
  // Logged outputs with token counts already answer for the current model, so don't pay to run it again.
  if (current && rows.every((r) => r.usage)) candidates = candidates.filter((c, i) => c.id !== current.id || i === candidates.length - 1);
  const grader = model(flags.grader ?? defaultGrader(provider, candidates, Boolean(flags.provider), process.env));

  const sentTo = [...new Set([...candidates, grader].map((m) => m.provider))];
  const cost = estimate(rows, candidates, grader);
  console.log(`
${rows.length} examples${rows.length < 40 ? " (40 to 60 gives a firmer result)" : ""}, ${rows[0].expected === undefined ? "no expected answers, so the grader decides what is right" : "with expected answers"}
Models   ${candidates.map((c) => c.id).join(", ")}
Grader   ${grader.id}
Sent to  ${sentTo.join(", ")}, with your ${sentTo.length > 1 ? "keys" : "key"}. Nothing goes anywhere else.
Cost     roughly $${cost.toFixed(2)} (list prices of ${PRICES_AS_OF}; long reasoning can cost a few times more)
`);
  if (flags["dry-run"]) {
    if (!found && !flags.provider) console.log("No API key is set, so this plan assumes OpenRouter. For the others, add --provider anthropic or --provider openai.");
    return console.log("Dry run: no calls made.\n");
  }

  const missing = sentTo.map((p) => KEYS[p]).filter((k) => !process.env[k]);
  if (missing.length) throw new UserError(`Set ${!found && !flags.provider ? `one of ${Object.values(KEYS).join(", ")}` : missing.join(" and ")} first. To see a finished audit without a key, use --sample.`);
  if (!flags.yes) {
    if (!process.stdin.isTTY) throw new UserError("Add --yes to run without being asked.");
    const ask = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await ask.question("Run it? [y/N] ");
    ask.close();
    if (!/^y(es)?$/i.test(answer.trim())) return console.log("Nothing was sent.");
  }
  const tty = process.stderr.isTTY;
  const run = await collect({
    rows,
    candidates,
    grader,
    current,
    concurrency,
    call: cached(caller(process.env), ".sky-router-audit"),
    progress: (text) => tty && process.stderr.write(`\r\x1b[K${text}`),
  });
  if (tty) process.stderr.write("\r\x1b[K");
  finish(run, `${rows.length} examples from ${file}`);
  console.log("Model replies are kept in .sky-router-audit/ so a rerun is free. Delete it when you're done.\n");
}

main().catch((e) => {
  console.error(e instanceof UserError ? `\n${e.message}\n` : e);
  process.exitCode = 1;
});
