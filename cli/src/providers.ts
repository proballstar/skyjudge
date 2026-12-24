import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Message, type Usage, UserError } from "./input.ts";

export type Provider = "anthropic" | "openai" | "openrouter";

export interface Model {
  provider: Provider;
  id: string;
  /** USD per million tokens. */
  price: [input: number, output: number];
  /** Batch price as a share of the normal price. */
  batch: number;
}

export interface Reply {
  text: string;
  usage: Usage;
}

export type Call = (model: Model, system: string | undefined, messages: Message[]) => Promise<Reply>;

export const PRICES_AS_OF = "23 December 2026";
/** List prices by model name, without the maker's prefix. OpenRouter charged the same on that date. */
const PRICES: Record<string, { price: [number, number]; batch?: number }> = {
  "claude-haiku-5-5": { price: [0.1, 0.5] },
  "claude-sonnet-5-6": { price: [2, 10] },
  "claude-opus-5-6": { price: [4, 20] },
  "gpt-6-luna": { price: [0.1, 0.5] },
  "gpt-6.1-terra": { price: [1, 5] },
  "gpt-6.1-sol": { price: [2, 10] },
  "grok-4.7": { price: [2, 6], batch: 0.8 },
};

export const KEYS: Record<Provider, string> = {
  openrouter: "OPENROUTER_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

/** Cheap, mid-tier, frontier; and the grader. */
export const DEFAULTS: Record<Provider, { models: string[]; grader: string }> = {
  openrouter: { models: ["anthropic/claude-haiku-5.5", "x-ai/grok-4.7", "anthropic/claude-opus-5.6"], grader: "openai/gpt-6.1-terra" },
  anthropic: { models: ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"], grader: "claude-sonnet-5-6" },
  openai: { models: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.1-sol"], grader: "gpt-6.1-terra" },
};

/**
 * The default grader. With both an Anthropic and an OpenAI key, it comes from the family that is not being audited.
 * `chosen` means the user named the provider, so nothing may go to another one.
 */
export function defaultGrader(provider: Provider, candidates: Model[], chosen: boolean, env: NodeJS.ProcessEnv): string {
  const own = DEFAULTS[provider].grader;
  if (provider === "openrouter" || chosen) return own;
  const other = provider === "anthropic" ? "openai" : "anthropic";
  if (!env[KEYS[provider]] || !env[KEYS[other]] || candidates.some((c) => c.provider !== provider)) return own;
  return `${other}:${DEFAULTS[other].grader}`;
}

/** "claude-haiku-5-5", or "openai:gpt-6.1-terra" to use another provider than the default. */
export function findModel(name: string, fallback: Provider, prices: Record<string, [number, number]>): Model {
  const prefix = name.match(/^(anthropic|openai|openrouter):(.+)$/);
  const provider = (prefix?.[1] as Provider) ?? fallback;
  const id = prefix?.[2] ?? name;
  const bare = id.replace(/^.*\//, "");
  const known = PRICES[bare] ?? PRICES[bare.startsWith("claude") ? bare.replace(/\./g, "-") : bare];
  const price = prices[name] ?? prices[id] ?? known?.price;
  if (!price) throw new UserError(`I don't know the price of ${name}. Add --price ${name}=<input>,<output> in USD per million tokens.`);
  return { provider, id, price, batch: known?.batch ?? 0.5 };
}

const MAX_OUTPUT = 16000;

function request(model: Model, system: string | undefined, messages: Message[], env: NodeJS.ProcessEnv): { url: string; headers: Record<string, string>; body: object } {
  const key = env[KEYS[model.provider]] ?? "";
  if (model.provider === "anthropic") {
    return {
      url: `${env.ANTHROPIC_BASE_URL || "https://api.anthropic.com"}/v1/messages`,
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: { model: model.id, max_tokens: MAX_OUTPUT, ...(system && { system }), messages, output_config: { effort: "low" } },
    };
  }
  const openai = model.provider === "openai";
  return {
    url: `${openai ? env.OPENAI_BASE_URL || "https://api.openai.com/v1" : "https://openrouter.ai/api/v1"}/chat/completions`,
    headers: { authorization: `Bearer ${key}` },
    body: {
      model: model.id,
      [openai ? "max_completion_tokens" : "max_tokens"]: MAX_OUTPUT,
      reasoning_effort: "low",
      messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
    },
  };
}

/** An answer that was refused or cut short comes back empty, so it counts as a failure of the model. */
function readReply(model: Model, data: any): Reply {
  if (model.provider === "anthropic") {
    const done = data.stop_reason === "end_turn" || data.stop_reason === "stop_sequence";
    return {
      text: done ? data.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("") : "",
      usage: {
        input: data.usage.input_tokens + (data.usage.cache_creation_input_tokens ?? 0) + (data.usage.cache_read_input_tokens ?? 0),
        output: data.usage.output_tokens,
      },
    };
  }
  const choice = data.choices[0];
  return {
    text: choice.finish_reason === "stop" ? (choice.message.content ?? "") : "",
    usage: { input: data.usage.prompt_tokens, output: data.usage.completion_tokens },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function caller(env: NodeJS.ProcessEnv, wait = sleep): Call {
  return async (model, system, messages) => {
    const { url, headers, body } = request(model, system, messages, env);
    for (let attempt = 0; ; attempt++) {
      let problem: string;
      let pause = 1000 * 2 ** attempt;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(180_000),
        });
        if (res.ok) {
          const data = await res.json();
          // OpenRouter can report an upstream failure with a 200.
          if (!data.error && data.usage) return readReply(model, data);
          problem = data.error?.message ?? "the reply had no usage counts";
        } else {
          const text = await res.text();
          problem = `${res.status} ${text.slice(0, 300)}`;
          if (res.status < 500 && ![408, 409, 429].includes(res.status)) {
            throw new UserError(`${model.id} refused the request: ${problem}`);
          }
          pause = Math.max(pause, 1000 * (Number(res.headers.get("retry-after")) || 0));
        }
      } catch (e) {
        if (e instanceof UserError) throw e;
        problem = (e as Error).message;
      }
      if (attempt === 4) throw new UserError(`${model.id} kept failing: ${problem}`);
      await wait(Math.min(pause, 60_000));
    }
  };
}

/** Keeps finished calls on disk, so a run that stops halfway does not pay twice. */
export function cached(call: Call, dir: string): Call {
  const file = join(dir, "cache.jsonl");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, ".gitignore"), "*\n");
  }
  const seen = new Map<string, Reply>();
  for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
    try {
      const { key, reply } = JSON.parse(line);
      seen.set(key, reply);
    } catch {
      // A blank line, or one cut off when an earlier run was stopped.
    }
  }
  return async (model, system, messages) => {
    const key = createHash("sha256").update(JSON.stringify([model.provider, model.id, system, messages])).digest("hex");
    const old = seen.get(key);
    if (old) return old;
    const reply = await call(model, system, messages);
    seen.set(key, reply);
    appendFileSync(file, `\n${JSON.stringify({ key, reply })}`, { mode: 0o600 });
    return reply;
  };
}
