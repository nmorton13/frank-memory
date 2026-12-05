// Session digest prompts and parsing (pure; no Cloudflare bindings).
import { MEMORY_TYPES, isMemoryType, isSessionProvenance, type MemoryType, type SessionProvenance } from "./core";

export interface DigestCandidate {
  content: string;
  type: MemoryType;
  provenance: SessionProvenance;
  score: number;
}

/** Lean plain-English extract prompt for AREA_MODEL. */
export function sessionDigestPrompt(sessionText: string): string {
  const types = MEMORY_TYPES.join("|");
  return `You extract durable personal memory candidates from a short coding/chat session dump for a personal memory vault.

Keep only lasting facts, preferences, avoids, decisions (with reasons), project state, or notes that will still matter weeks from now in another app. Drop work logs, temporary progress, tool noise, secrets, and anything that needs this chat to make sense.

Session dump:
"""
${sessionText}
"""

Reply with ONLY a JSON array (no markdown). Each item:
{"content":"<one standalone fact, subject named explicitly, calendar dates when known>","type":"${types}","provenance":"explicit_user|observed_pattern|inferred|tool_result","score":<integer 0-8 durability>}

provenance meaning:
- explicit_user: the person clearly stated or decided this
- observed_pattern: a repeated behavior or preference you noticed
- inferred: a reasonable inference (not stated outright)
- tool_result: came from a tool/output, still durable

score: 0-3 = ephemeral (will be dropped), 4-5 = maybe useful, 6-8 = strongly durable.
Return [] if nothing durable is present.`;
}

/** Parse model JSON into validated digest candidates; drops score < 4 and malformed rows. */
export function parseDigestCandidates(raw: string): DigestCandidate[] {
  const text = raw.trim();
  if (!text) return [];
  let arr: unknown;
  try {
    const m = text.match(/\[[\s\S]*\]/);
    arr = JSON.parse(m ? m[0] : text);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out: DigestCandidate[] = [];
  for (const x of arr) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const content = typeof o.content === "string" ? o.content.trim() : "";
    if (!content) continue;
    const type: MemoryType = isMemoryType(o.type) ? o.type : "note";
    const provenance: SessionProvenance = isSessionProvenance(o.provenance) ? o.provenance : "inferred";
    const score = Number(o.score);
    if (!Number.isInteger(score) || score < 4 || score > 8) continue;
    out.push({ content, type, provenance, score });
  }
  return out;
}
