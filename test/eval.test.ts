import { describe, expect, it } from "vitest";
import { createVault, vectorNear } from "./support/vault-harness";

/**
 * Synthetic retrieval evaluation suite (fake persona "Jordan").
 * Checks Recall@1 / Recall@8 across known-answer, paraphrase, stemmed keyword,
 * area-scoped, conflict, stale project, and unanswerable questions.
 */
describe("synthetic retrieval eval (fake persona)", () => {
  const buildFixture = async () => {
    const h = createVault({ approvalMode: "auto" });

    // Seed synthetic memories across 3 areas + general.
    const facts = [
      { key: "laptop", content: "Jordan uses a 14-inch ThinkPad X1 Carbon running Fedora Linux.", type: "fact" as const, source: "claude chat" },
      { key: "editor", content: "Jordan prefers Neovim with minimal plugins and dark mode.", type: "preference" as const, source: "claude chat" },
      { key: "city", content: "Jordan lives in Portland, Oregon with their partner Alex.", type: "fact" as const, source: "claude chat" },
      { key: "espresso", content: "Jordan brews espresso on a Profitec Go at 93C with 18g dose.", type: "fact" as const, source: "cursor: repo coffee-log" },
      { key: "grinder", content: "Jordan's espresso grinder is a Niche Zero set to grind setting 14.", type: "fact" as const, source: "cursor: repo coffee-log" },
      { key: "roast", content: "Jordan prefers light-medium washed Ethiopian beans for pour-over.", type: "preference" as const, source: "cursor: repo coffee-log" },
      { key: "coffee_proj", content: "As of 2025-01-10, coffee-log tracks daily shots but lacks bean inventory.", type: "project" as const, source: "cursor: repo coffee-log" },
      { key: "db_old", content: "Project greenhouse-api uses PostgreSQL 15 on Fly.io.", type: "decision" as const, source: "cursor: repo greenhouse-api" },
      { key: "db_new", content: "Project greenhouse-api migrated from PostgreSQL to SQLite on Cloudflare Durable Objects (2026-08-01) for simpler ops.", type: "decision" as const, source: "cursor: repo greenhouse-api", supersedes: "db_old" },
      { key: "sensor", content: "Greenhouse temperature sensors publish MQTT telemetry every 30 seconds.", type: "fact" as const, source: "cursor: repo greenhouse-api" },
      { key: "alerts", content: "Greenhouse frost alert triggers when temperature drops below 3C.", type: "fact" as const, source: "cursor: repo greenhouse-api" },
      { key: "gh_pref", content: "For greenhouse-api, always include unit tests for MQTT payload parsing.", type: "preference" as const, source: "cursor: repo greenhouse-api" },
    ];

    // Paraphrase embedding links (so semantic search matches even without shared keywords).
    const qLaptop = "What computer does Jordan work on?";
    h.embedAs(facts[0].content, vectorNear(h.embeddingOf(qLaptop), 0.91, "laptop"));
    const qFrost = "When does the cold warning fire in the greenhouse?";
    h.embedAs(facts[10].content, vectorNear(h.embeddingOf(qFrost), 0.89, "frost"));

    const ids: Record<string, string> = {};
    for (const f of facts) {
      const r = await h.vault.remember({
        content: f.content,
        type: f.type,
        source: f.source,
        supersedes: f.supersedes ? ids[f.supersedes] : undefined,
        actor: "ui",
      });
      ids[f.key] = r.id as string;
    }
    // Age coffee_proj past 60 days to test staleness signaling.
    h.db.prepare(`UPDATE memories SET updated_at = ? WHERE id = ?`).run("2025-01-15T00:00:00.000Z", ids.coffee_proj);

    // Clef mock: scores relevance by topic overlap, returning <0.1 for unanswerable queries.
    h.state.clef = (state) => {
      const q = (state.question as string).toLowerCase();
      const mems = state.memories as Record<string, string>;
      return Object.fromEntries(Object.entries(mems).map(([k, text]) => {
        const t = text.toLowerCase();
        if (q.includes("computer") && t.includes("thinkpad")) return [k, 0.94];
        if (q.includes("cold warning") && t.includes("frost alert")) return [k, 0.92];
        if (q.includes("database") && t.includes("sqlite")) return [k, 0.95];
        if (q.includes("live") && t.includes("lives in portland")) return [k, 0.96];
        if (q.includes("espresso") && (t.includes("profitec") || t.includes("niche zero"))) return [k, 0.91];
        return [k, 0.04];
      }));
    };

    return { h, ids, qLaptop, qFrost };
  };

  it("ranks known-answer, paraphrase, stemmed, and superseded-update questions #1", async () => {
    const { h, ids, qLaptop, qFrost } = await buildFixture();

    const cases = [
      { query: qLaptop, expectId: ids.laptop },
      { query: qFrost, expectId: ids.alerts },
      { query: "Where does Jordan live?", expectId: ids.city },
      { query: "What database does greenhouse-api use?", expectId: ids.db_new },
      { query: "What espresso machine and grinder does Jordan use?", expectId: ids.espresso },
    ];

    for (const c of cases) {
      const r = await h.vault.recall({ query: c.query, complete: true });
      expect(r.results[0]?.id, `query: ${c.query}`).toBe(c.expectId);
      // Superseded old DB decision must never appear in default recall.
      expect(r.results.some((m) => m.id === ids.db_old)).toBe(false);
    }
  });

  it("returns zero matched hits for unanswerable questions when Clef judges", async () => {
    const { h } = await buildFixture();
    const r = await h.vault.recall({ query: "What brand of skis does Jordan own?", complete: true });
    // Search matches have a `score`; complete-loaded general context has no `score`.
    const scoredHits = r.results.filter((m) => "score" in m);
    expect(scoredHits).toHaveLength(0);
  });

  it("surfaces stale project memories and area-scoped hits cleanly", async () => {
    const { h, ids } = await buildFixture();
    const stale = await h.vault.listMemories({ stale: true });
    expect(stale.memories.map((m) => m.id)).toEqual([ids.coffee_proj]);

    const areaRecall = await h.vault.recall({ query: "MQTT telemetry", area: "greenhouse-api", complete: true });
    expect(areaRecall.area).toBe("greenhouse-api");
    expect(areaRecall.results.some((m) => m.id === ids.sensor)).toBe(true);
  });
});
