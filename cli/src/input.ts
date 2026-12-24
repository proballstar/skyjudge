/** Reads the user's file: a JSON array, or one JSON object per line. */
export interface Message {
  role: string;
  content: string;
}

export interface Row {
  id: string;
  system?: string;
  messages: Message[];
  /** What the app's current model answered, if logged. */
  output?: unknown;
  /** The right answer, if known. */
  expected?: unknown;
  /** Tokens the current model used, if logged. */
  usage?: Usage;
}

export interface Usage {
  input: number;
  output: number;
}

/** A problem the user can fix. Shown without a stack trace. */
export class UserError extends Error {}

function parse(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch (e) {
      throw new UserError(`The file is not valid JSON: ${(e as Error).message}`);
    }
  }
  return trimmed.split("\n").flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      throw new UserError(`Line ${i + 1} is not valid JSON.`);
    }
  });
}

export function readRows(text: string): Row[] {
  const rows = parse(text).map((raw, i): Row => {
    const r = raw as Record<string, unknown>;
    const where = `Example ${i + 1}`;
    if (!r || typeof r !== "object") throw new UserError(`${where} is not an object.`);
    let messages: Message[];
    if (typeof r.prompt === "string" && r.prompt) messages = [{ role: "user", content: r.prompt }];
    else if (Array.isArray(r.messages) && r.messages.length) messages = r.messages as Message[];
    else throw new UserError(`${where} needs a "prompt" (text) or "messages" (a list).`);
    if (messages.some((m) => typeof m?.content !== "string" || typeof m.role !== "string")) {
      throw new UserError(`${where}: only text messages are supported.`);
    }
    // Anthropic takes the system prompt separately, so keep it apart for everyone.
    const system = [r.system, ...messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.content)].filter((s) => typeof s === "string" && s).join("\n\n");
    const usage = r.usage as Usage | undefined;
    if (usage && !(usage.input >= 0 && usage.output >= 0)) throw new UserError(`${where}: "usage" needs "input" and "output" token counts.`);
    return {
      id: String(r.id ?? i + 1),
      system: system || undefined,
      messages: messages.filter((m) => m.role !== "system" && m.role !== "developer"),
      output: r.output,
      expected: r.expected,
      usage,
    };
  });
  if (!rows.length) throw new UserError("The file has no examples.");
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new UserError("Two examples have the same id.");
  for (const field of ["output", "expected"] as const) {
    const n = rows.filter((r) => r[field] !== undefined).length;
    if (n && n < rows.length) throw new UserError(`${n} of ${rows.length} examples have "${field}". Give it for all of them or none.`);
  }
  return rows;
}
