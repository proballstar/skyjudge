/** Reading, comparing and deliberately breaking model answers. */

/** JSON if the text is JSON (with or without a code fence), otherwise the trimmed text. */
export function parseAnswer(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim().replace(/^```\w*\s*\n([\s\S]*?)\n?```$/, "$1").trim();
  if (/^[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

const NUMBER = /^[$€£]?-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;

/**
 * The JSON inside a reply that also has other text around it: its only code block, or its only {...}.
 * Undefined when there is no such JSON, or more than one, since then nothing says which is the answer.
 */
export function wrappedJson(text: string): unknown {
  if (typeof parseAnswer(text) !== "string") return undefined;
  const blocks = [...text.matchAll(/```\w*[ \t]*\n([\s\S]*?)\n?[ \t]*```/g)].map((m) => m[1].trim());
  const found = blocks.length ? blocks : [text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  if (found.length !== 1 || !/^[[{]/.test(found[0])) return undefined;
  try {
    return JSON.parse(found[0]);
  } catch {
    return undefined;
  }
}

/** 1234, "1,234.00" and "$1234" are the same. "0012" stays text: it is an ID, not a number. */
function scalar(v: unknown): string {
  if (typeof v !== "string") return JSON.stringify(v ?? null);
  const text = v.trim().replace(/\s+/g, " ");
  const digits = text.replace(/[$€£,]/g, "");
  return NUMBER.test(text) && !/^-?0\d/.test(digits) ? String(Number(digits)) : JSON.stringify(text.toLowerCase());
}

/** One spelling per answer, so formatting differences do not count as different answers. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return scalar(v);
}

/** Every expected field must match. Extra fields in the answer are ignored. */
export function matches(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matches(e, actual[i]));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([k, e]) => k in actual && matches(e, (actual as Record<string, unknown>)[k]));
  }
  return canonical(expected) === canonical(actual);
}

const short = (v: unknown) => {
  const text = (typeof v === "string" ? v : JSON.stringify(v ?? null)).replace(/\s+/g, " ");
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

/** What a wrong answer got wrong, field by field: "total: 9170, should be 9675". */
export function difference(expected: unknown, actual: unknown): string {
  const plain = (v: unknown) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (!plain(expected) || !plain(actual)) return `${short(actual)}, should be ${short(expected)}`;
  return Object.entries(expected as object)
    .filter(([k, e]) => !(k in (actual as object)) || !matches(e, (actual as Record<string, unknown>)[k]))
    .map(([k, e]) => (k in (actual as object) ? `${k}: ${difference(e, (actual as Record<string, unknown>)[k])}` : `${k}: missing, should be ${short(e)}`))
    .join("; ");
}

const shape = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort().join("\n") : undefined);

/**
 * The check most apps already have: is it there, and is it JSON with the usual fields?
 * The usual fields are the most common set across all answers.
 */
export function formatCheck(all: unknown[]): (answer: unknown) => boolean {
  const counts = new Map<string, number>();
  for (const s of all.map(shape)) if (s !== undefined) counts.set(s, (counts.get(s) ?? 0) + 1);
  const [usual, times] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  const filled = (v: unknown) => v !== undefined && v !== null && v !== "";
  return times * 2 > all.length ? (v) => shape(v) === usual : filled;
}

type Path = (string | number)[];

function leaves(v: unknown, at: Path = []): { at: Path; value: unknown }[] {
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => leaves(x, [...at, Array.isArray(v) ? Number(k) : k]));
  return [{ at, value: v }];
}

function set(v: unknown, at: Path, value: unknown): unknown {
  if (!at.length) return value;
  const copy = (Array.isArray(v) ? [...v] : { ...(v as object) }) as Record<string | number, unknown>;
  copy[at[0]] = set(copy[at[0]], at.slice(1), value);
  return copy;
}

/** A copy of a right answer with one digit changed (or one true/false flipped). Undefined if it has neither. */
export function plantMistake(answer: unknown, seed: number): unknown {
  const spots = leaves(answer).filter(({ value }) => typeof value === "boolean" || (/\d/.test(String(value)) && ["number", "string"].includes(typeof value)));
  if (!spots.length) return undefined;
  const { at, value } = spots[seed % spots.length];
  if (typeof value === "boolean") return set(answer, at, !value);
  const text = String(value);
  const digits = [...text.matchAll(/\d/g)].map((m) => m.index);
  // Never the first digit of several: that would be too easy to spot.
  const i = digits.length > 1 ? digits[1 + (seed % (digits.length - 1))] : digits[0];
  const wrong = text.slice(0, i) + ((Number(text[i]) + 1 + (seed % 3)) % 10) + text.slice(i + 1);
  return set(answer, at, typeof value === "number" ? Number(wrong) : wrong);
}
