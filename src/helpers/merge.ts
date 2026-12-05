// Background repeat-merging prompts/guards and write-time quality checks.

/**
 * Model that decides whether two memories repeat the same fact and writes the merged memory. Larger than AREA_MODEL
 * because it is asked rarely (only for close pairs) and a wrong merge costs more.
 */
export const MERGE_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
/** Pairs at least this similar are checked. */
export const MERGE_MIN_SIM = 0.68;

export function sameFactPrompt(type: string, a: string, b: string): string {
  return `A personal memory vault sometimes stores the same fact twice in different words, for example because two AI assistants each saved it. Decide whether these two memories (both of type ${type}) are such a repeat.

A: """${a}"""
B: """${b}"""

Answer Yes only if A and B are about the same single thing and repeat at least part of what they say about it: the same fact told twice, or one a fuller version of the other.
Answer No if:
- each covers a different part of the subject, so both could stand alone (two devices, a job and separate work done in that job, a router's model and its DNS setting, a project and its code's status);
- they are two separate rules or preferences, even on a related topic;
- they are two decisions or choices, even about the same system, unless one plainly restates the other;
- one gives a reason, date or detail the other lacks and would lose if only the other were kept;
- they disagree about anything (a date, number, name, amount or choice);
- you are unsure.
Answer Yes or No.`;
}

export function mergePrompt(a: string, b: string): string {
  return `These two memories from a personal memory vault say the same thing in different words:

A: """${a}"""
B: """${b}"""

Write one memory that replaces both: standalone, in the same style, keeping every detail from either one and adding nothing. Answer with only the memory.`;
}

export function mergeCheckPrompt(a: string, b: string, replacement: string): string {
  return `A personal memory vault wants to replace two memories with one.

A: """${a}"""
B: """${b}"""
Replacement: """${replacement}"""

Compare them word by word. Briefly list every fact, reason, name, number, limit, exception or scope word (such as "public", "only", "never", "all") from A or B that is missing or changed in the replacement, and anything it adds that is in neither. A different wording for the same meaning is fine.
End with a last line that is exactly NOTHING MISSING or SOMETHING MISSING.`;
}

/** True when the final merge check ended with its NOTHING MISSING verdict. */
export function isNothingMissing(answer: string): boolean {
  const last = answer.trim().split("\n").pop() ?? "";
  return /^\W*nothing missing\W*$/i.test(last);
}

export function isYes(answer: string): boolean {
  return /^\W*yes\b/i.test(answer);
}

/** A written merge without wrapping quotes. */
export function cleanMerged(text: string): string {
  return text.trim().replace(/^("""|"|“)/, "").replace(/("""|"|”)$/, "").trim();
}

/** Words that set a rule's scope or turn it around; a merge must keep each one either memory has. */
const SCOPE_WORDS = ["public", "private", "only", "never", "always", "all", "every", "no", "not", "none", "except", "unless", "without", "must", "hard"];

/** URLs, numbers, capitalized words (names) and scope words of `from` that `into` lacks. */
export function lostDetails(from: string, into: string): string[] {
  const have = into.toLowerCase();
  const words = new Set(have.match(/[\p{L}\p{N}']+/gu) ?? []);
  const details = (from.match(/https?:\/\/\S+|\p{Lu}[\p{L}\p{N}.'’-]*|\d[\d.,:%$KkMm–-]*/gu) ?? [])
    .map((t) => t.toLowerCase().replace(/[.,;:)\]"'”]+$/, "").replace(/['’]s$/, ""))
    .filter((t) => t.length > 1);
  const scope = (from.toLowerCase().match(/[\p{L}']+/gu) ?? []).filter((w) => SCOPE_WORDS.includes(w) && !words.has(w));
  return [...new Set([...details.filter((d) => !have.includes(d)), ...scope])];
}

// ---------- write-time quality check ----------
export const QUALITY_MODEL = MERGE_MODEL;
/** A write waits this long for the check, then stores the memory as written. */
export const QUALITY_TIMEOUT_MS = 8_000;

export function qualityPrompt(m: { content: string; type: string }, owner: string): string {
  return `An AI assistant wants to save this memory to ${owner}'s long-term memory vault. Every assistant ${owner} uses will read it later, in other chats, weeks from now, with none of this chat's context.

Memory (type: ${m.type}):
"""
${m.content}
"""

Answer "reject" if any of these is true:
1. It is mainly a log of work just done: what was changed, committed, deployed, tested or fixed, with commit hashes, version ids, file names or test counts. The code repository and its history already record that.
2. It is temporary progress or a to-do: "now running tests", "next step: deploy", "remember to email Y", "waiting for the build".
3. It is small talk, or about this chat itself rather than about ${owner}, their life, people, systems or projects.
4. A reader weeks from now couldn't tell what it is about: its subject is a pronoun ("He prefers…", "They decided…") or "the user", "this", "the project", "the app" with no name anywhere in it, or it uses a relative date such as "yesterday", "today", "last week" or "next Thursday" instead of a calendar date. (A recurring day such as "every Sunday" is fine.)

Otherwise answer "keep". Keep these even when they mention commits, versions or dates: where a project stands (what is live, what is unfinished, what was chosen), a decision and its reason, a test result that explains a decision, a setup or configuration fact, a preference or a correction. Words like "maybe" or "considering" are fine: they record that ${owner} is unsure. When unsure, keep.

Answer in exactly this form, with nothing before it:
VERDICT: keep or reject
REASON: one short sentence; for reject, say what to change so it is worth keeping`;
}

/** A memory that opens with a pronoun and names nothing ("He prefers dark mode in every editor."). */
export function namesNoOne(content: string): boolean {
  const m = content.match(/^\s*(he|she|they|it|this|that|these|those|we)\b/i);
  return !!m && !/\p{Lu}/u.test(content.slice(m.index! + m[0].length));
}

/** The check's verdict from its answer, or null when the answer is unusable (the memory is then stored as written). */
export function parseQuality(answer: string): { verdict: "keep" } | { verdict: "reject"; reason: string } | null {
  const verdict = answer.match(/^\W*VERDICT:\W*(keep|reject)\b/im)?.[1].toLowerCase();
  const reason = (answer.match(/^\W*REASON:[*\s]*(.+)$/im)?.[1] ?? "").trim().slice(0, 300);
  if (verdict === "keep") return { verdict: "keep" };
  return verdict === "reject" && reason ? { verdict: "reject", reason } : null;
}
