# sky-router-audit

Find out how often your cheap model is silently wrong.

It runs 40 to 60 of your own requests through a cheap, a mid-tier and a frontier model, has a separate model check every answer, tests that checker too, and tells you which setup costs least once mistakes are counted.

It runs on your machine with your own API key. Your examples go to the model providers whose keys you set and nowhere else.

## Try it

No key needed. This replays a recorded audit of 60 questions about 35 real scanned invoices:

```sh
npx sky-router-audit --sample
```

```
1. Silent errors: 12% of claude-haiku-5.5 answers are wrong but look fine
   7 of 60 pass a format check and are still wrong (likely 6% to 22%).
     inv-013  period_spots: 14, should be 13; period_total: 2310, should be 2190
     inv-015  period_spots: 20, should be 18; period_total: 32000, should be 28800
     inv-026  period_spots: 13, should be 12; period_total: 2220, should be 2100

2. Grader: 2% false rejections. Trust it
   gpt-6.1-terra rejected 1 of 60 right answers and missed 1 of 60 planted
   mistakes.

3. Recommended: claude-haiku-5.5 + gpt-6.1-terra check + claude-opus-5.6 redo, $10.68 per 1,000

Setup                             Per 1,000     Wrong   Per 1,000 with mistakes
claude-haiku-5.5 alone                $1.55   7 of 60                    $63.03
claude-haiku-5.5 + check + redo      $10.68   0 of 60                    $14.78
claude-opus-5.6 alone                $31.60   0 of 60                    $35.70

If a wrong answer costs you
  Under $0.08     claude-haiku-5.5 alone
  $0.08 or more   claude-haiku-5.5 + check + redo
```

(Shortened. Needs Node 20.12 or later.)

## Audit your own

`npx sky-router-audit --init` writes a starter `examples.jsonl`. Replace its lines with your own requests, one per line:

```json
{"prompt": "Extract the total and due date as JSON: ...", "expected": {"total": 120.5, "due": "2026-03-01"}}
```

```sh
export OPENROUTER_API_KEY=...   # or ANTHROPIC_API_KEY, or OPENAI_API_KEY
npx sky-router-audit examples.jsonl --dry-run   # the plan and rough cost, no calls
npx sky-router-audit examples.jsonl --out report.md --out report.json
```

It shows the rough cost and asks before it spends anything.

### Mixing model families

The model that answers and the one that checks can come from different makers.

- **OpenRouter key:** compares Anthropic and xAI models, with an OpenAI checker.
- **Anthropic and OpenAI keys:** compares Anthropic models, with an OpenAI checker. Your examples then go to both.
- **One of those keys, or `--provider`:** everything stays with that provider.

To choose yourself, put the provider in front of the model: `--grader openai:gpt-6.1-terra`.

Mixing gives you more prices to pick from, and stops a model grading its own answers. It did not make checking more accurate in our tests, where how strict the checker was mattered more.

### Fields

| Field | |
|---|---|
| `prompt` or `messages` | Required. The full request, text only. |
| `system` | System prompt. |
| `output` | What your app returned. The first headline is then about your app. |
| `expected` | The right answer. The most reliable option: errors are then counted against it, not by a model. |
| `usage` | `{"input": 900, "output": 120}` tokens. With `--current <model>`, prices your current setup. |

Give each optional field for every example or for none. `npx sky-router-audit --help` lists the options.

## What the three numbers mean

1. **Silent errors.** Answers that would pass a format check (filled in, valid JSON, the usual fields) and are still wrong.
2. **Grader false rejections.** How often the checker rejects right answers. "Right" means matching `expected`, or, without it, that at least two different models gave the same answer. The tool also changes a digit in known-good answers to see if the checker notices. Above 10% on either, it tells you not to trust the checker and won't recommend relying on it.
3. **Recommended setup.** The lowest total of model spend plus mistakes, at your `--mistake-cost`. "Check + redo" means a second model checks every answer live and the frontier model redoes the rejected ones.

## Limits

- It suits tasks with a right answer: extraction, parsing, classification, tool arguments. It is not for open-ended writing. In our own test a grader rejected 29 of 202 good support replies.
- 60 examples give a range, not a precise rate. The range is shown.
- Several models can agree on the same wrong answer. `expected` avoids this.
- Costs use list prices from 23 December 2026 and real token counts. Override them with `--price model=input,output`.
- If a model puts other text around its JSON, only the JSON is judged and the report says how often it happened. A strict parser would reject those replies.
- Batch prices are shown for comparison. The tool itself makes normal calls.
- Text only. Turn PDFs and scans into text first. Tool definitions can't be sent either: describe the tool in the prompt and ask for its arguments as JSON.
- Response time is not measured. Checking live adds a second model call to every request and a third to rejected ones, so it suits background work better than a user who is waiting.

Replies are kept in `.sky-router-audit/` in the current folder, so a rerun is free. Reports leave out your prompts, but they do quote values from wrong answers and from `expected`.

## Working on it

From the repository root, after `npm install`: `npm run audit:cli -- --sample` builds and runs it, and `npm test` covers it.

## Licence

MIT
