import { describe, expect, it } from "vitest";
import { parseDigestCandidates, SESSION_CONFLICT_SIM, SESSION_DROP_SIM, SESSION_STAGE_SIM, MAX_SESSION_LEN } from "../src/helpers";
import { createVault, vectorNear } from "./support/vault-harness";

describe("parseDigestCandidates", () => {
  it("keeps score>=4 and drops low scores / bad rows", () => {
    const raw = JSON.stringify([
      { content: "Sam prefers short answers.", type: "preference", provenance: "explicit_user", score: 7 },
      { content: "Ran the tests today.", type: "note", provenance: "inferred", score: 2 },
      { content: "", type: "fact", provenance: "inferred", score: 8 },
      { content: "Sam uses SQLite for frank-memory.", type: "fact", provenance: "observed_pattern", score: 5 },
    ]);
    const got = parseDigestCandidates(raw);
    expect(got).toHaveLength(2);
    expect(got[0].provenance).toBe("explicit_user");
    expect(got[1].score).toBe(5);
  });

  it("extracts JSON array from fenced model output", () => {
    const got = parseDigestCandidates('Here you go:\n```json\n[{"content":"Sam lives in Chicago.","type":"fact","provenance":"explicit_user","score":6}]\n```');
    expect(got).toHaveLength(1);
    expect(got[0].content).toContain("Chicago");
  });
});

describe("session learning vault", () => {
  it("rejects secret-looking session dumps", async () => {
    const { vault } = createVault();
    const r = await vault.logSession({ content: "api_key = sk-ant-api03-abcdefghijklmnopqrstuvwxyz", actor: "test" });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("rejected");
    const listed = await vault.listSessions();
    expect(listed.sessions).toHaveLength(0);
  });

  it("logs a session and digests novel candidates into staging", async () => {
    const h = createVault({ approvalMode: "review" });
    h.state.digest = () => JSON.stringify([
      { content: "Sam chose SQLite for frank-memory because it needs no server.", type: "decision", provenance: "explicit_user", score: 5 },
      { content: "Noise that should drop", type: "note", provenance: "inferred", score: 1 },
    ]);
    const r = await h.vault.logSession({ content: "- Chose SQLite\n- Discussed hosting", source: "test session", actor: "test" });
    expect(r.ok).toBe(true);
    expect(r.session_id).toMatch(/^sess_/);
    expect(h.sessionDigestJobs().length).toBe(1);

    h.makeSessionDigestJobsDue();
    // Avoid area-labeling stealing the !labeled tick: no area jobs pending after sync.
    await h.vault.alarm();
    // If labeling ran first tick, run again until digest completes.
    for (let i = 0; i < 5 && h.sessionDigestJobs().length; i++) {
      h.makeSessionDigestJobsDue();
      h.makeAreaJobsDue();
      // Force no pending area work by clearing area jobs so !labeled path runs digest.
      h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
      await h.vault.alarm();
    }

    const sess = await h.vault.listSessions();
    expect(sess.sessions[0].status).toBe("digested");
    const staged = await h.vault.listStaged();
    // score 5 explicit_user does not auto-promote (needs >=6); stays staged
    expect(staged.staged.some((s: any) => String(s.content).includes("SQLite"))).toBe(true);

    // Staged rows must not appear in recall / FTS memories.
    const recall = await h.vault.recall({ query: "SQLite frank-memory", limit: 10 });
    expect(recall.results.every((m: any) => !String(m.id).startsWith("stg_"))).toBe(true);
    const mems = h.db.prepare(`SELECT id FROM memories WHERE content LIKE '%SQLite%'`).all() as any[];
    expect(mems).toHaveLength(0);
  });

  it("promotes explicit_user with score>=6 straight to proposed Inbox", async () => {
    const h = createVault({ approvalMode: "review" });
    h.state.digest = () => JSON.stringify([
      { content: "Sam prefers dark mode in every editor.", type: "preference", provenance: "explicit_user", score: 7 },
    ]);
    await h.vault.logSession({ content: "User: I prefer dark mode everywhere.", actor: "test" });
    for (let i = 0; i < 5; i++) {
      h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
      h.makeSessionDigestJobsDue();
      await h.vault.alarm();
      const st = await h.vault.listStaged();
      if (!(await h.vault.listSessions()).sessions.some((s: any) => s.status === "pending")) break;
      if ((await h.vault.listMemories({ status: "proposed" })).total > 0) break;
      void st;
    }
    const proposed = await h.vault.listMemories({ status: "proposed" });
    expect(proposed.total).toBeGreaterThanOrEqual(1);
    expect(proposed.memories[0].provenance).toBe("explicit_user");
    expect(proposed.memories[0].seen_count).toBe(1);
    expect((await h.vault.listStaged()).staged).toHaveLength(0);
  });

  it("bumps seen_count on differently worded staged near-dups (cosine ≥ 0.85) and promotes at 2", async () => {
    const h = createVault({ approvalMode: "review" });
    const first = "Sam likes short, direct answers in chat.";
    const second = "Sam prefers brief direct replies when chatting.";
    const base = h.embeddingOf(first);
    h.embedAs(first, base);
    h.embedAs(second, vectorNear(base, 0.88, "stage-near"));

    h.state.digest = () => JSON.stringify([
      { content: first, type: "preference", provenance: "observed_pattern", score: 5 },
    ]);
    await h.vault.logSession({ content: "recap 1: short answers", actor: "test" });
    for (let i = 0; i < 5; i++) {
      h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
      h.makeSessionDigestJobsDue();
      await h.vault.alarm();
      if ((await h.vault.listSessions()).sessions.every((s: any) => s.status !== "pending")) break;
    }
    let staged = await h.vault.listStaged();
    expect(staged.staged).toHaveLength(1);
    expect(Number(staged.staged[0].seen_count)).toBe(1);
    const stagedId = String(staged.staged[0].id);

    h.state.digest = () => JSON.stringify([
      { content: second, type: "preference", provenance: "observed_pattern", score: 5 },
    ]);
    await h.vault.logSession({ content: "recap 2: brief replies", actor: "test" });
    for (let i = 0; i < 5; i++) {
      h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
      h.makeSessionDigestJobsDue();
      await h.vault.alarm();
      const pending = (await h.vault.listSessions()).sessions.some((s: any) => s.status === "pending");
      if (!pending) break;
    }

    // Cosine match should have bumped the same staged row to seen=2 and promoted it.
    staged = await h.vault.listStaged();
    expect(staged.staged).toHaveLength(0);
    const proposed = await h.vault.listMemories({ status: "proposed" });
    expect(proposed.total).toBe(1);
    expect(Number(proposed.memories[0].seen_count)).toBe(2);
    expect(proposed.memories[0].content).toBe(second);
    // Only one staged id ever existed (near-dup, not a second row).
    const audits = h.db.prepare(`SELECT details FROM audit WHERE action = 'session_stage'`).all() as any[];
    expect(audits.some((a) => String(a.details).includes(stagedId))).toBe(true);
    expect(SESSION_STAGE_SIM).toBe(0.85);
  });

  it("drops near-identical active memories at surprisal threshold without conflict", async () => {
    const h = createVault({ approvalMode: "auto" });
    const text = "Sam uses frank-memory as the shared vault across agents.";
    const active = await h.vault.remember({ content: text, type: "fact", actor: "ui", status: "active" });
    expect(active.ok).toBe(true);
    const base = h.embeddingOf(text);
    const near = "Sam uses frank-memory as the shared vault for all agents.";
    h.embedAs(near, vectorNear(base, 0.94, "near"));
    h.state.digest = () => JSON.stringify([
      { content: near, type: "fact", provenance: "inferred", score: 6 },
    ]);
    h.state.clef = () => ({ p0: 0.01 }); // no contradiction
    await h.vault.logSession({ content: "recap: " + near, actor: "test" });
    for (let i = 0; i < 5; i++) {
      h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
      h.makeSessionDigestJobsDue();
      await h.vault.alarm();
      if ((await h.vault.listSessions()).sessions[0]?.status === "digested") break;
    }
    expect((await h.vault.listStaged()).staged).toHaveLength(0);
    expect((await h.vault.listMemories({ status: "proposed" })).total).toBe(0);
    expect(SESSION_DROP_SIM).toBe(0.9);
  });

  it("fast-tracks contradictions against active memories as proposed + similar_to", async () => {
    const h = createVault({ approvalMode: "review" });
    const old = "Sam's home uplink is 1 Gbps fiber.";
    const neu = "Sam's home uplink is 2 Gbps fiber.";
    await h.vault.remember({ content: old, type: "fact", actor: "ui", status: "active" });
    const base = h.embeddingOf(old);
    h.embedAs(neu, vectorNear(base, 0.85, "conflict"));
    h.state.digest = () => JSON.stringify([
      { content: neu, type: "fact", provenance: "explicit_user", score: 7 },
    ]);
    h.state.clef = () => ({ p0: 0.97 });
    await h.vault.logSession({ content: "User said uplink is now 2 Gbps.", actor: "test" });
    for (let i = 0; i < 5; i++) {
      h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
      h.makeSessionDigestJobsDue();
      await h.vault.alarm();
      if ((await h.vault.listMemories({ status: "proposed" })).total > 0) break;
    }
    const proposed = await h.vault.listMemories({ status: "proposed" });
    expect(proposed.total).toBe(1);
    expect(proposed.memories[0].similar_to).toBeTruthy();
    expect(proposed.memories[0].content).toContain("2 Gbps");
    expect(SESSION_CONFLICT_SIM).toBe(0.8);
  });

  it("hard-deletes expired staged candidates without writing exclusions", async () => {
    const h = createVault();
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    h.db.prepare(`INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, embedding, created_at, updated_at)
      VALUES ('stg_old', 'Ephemeral one-off', 'note', 'inferred', 4, 1, NULL, 'hash_old', NULL, ?, ?)`).run(old, old);
    const r = await h.vault.cleanup("test", Date.now());
    expect(r.staged).toBe(1);
    expect((await h.vault.listStaged()).staged).toHaveLength(0);
    const excl = h.db.prepare(`SELECT COUNT(*) AS n FROM exclusions`).get() as any;
    expect(Number(excl.n)).toBe(0);
  });

  it("rejects oversized session bodies", async () => {
    const { vault } = createVault();
    const r = await vault.logSession({ content: "x".repeat(MAX_SESSION_LEN + 1), actor: "test" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/too long/);
  });

  it("purges matching staged candidates when forget is called", async () => {
    const h = createVault({ approvalMode: "auto" });
    const nowIso = new Date().toISOString();
    const m = await h.vault.remember({ content: "Sam keeps a spare key under the porch.", type: "fact", actor: "ui" });
    const hash = (h.db.prepare(`SELECT content_hash FROM memories WHERE id = ?`).get(m.id) as any).content_hash;
    h.db.prepare(`INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, embedding, created_at, updated_at)
      VALUES ('stg_1', 'Sam keeps a spare key under the porch.', 'fact', 'inferred', 5, 1, NULL, ?, NULL, ?, ?)`).run(hash, nowIso, nowIso);
    h.db.prepare(`INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, embedding, created_at, updated_at)
      VALUES ('stg_2', 'Sam has a secret phrase unicorn-banana.', 'note', 'inferred', 5, 1, NULL, 'hash_other', NULL, ?, ?)`).run(nowIso, nowIso);

    await h.vault.forget({ id: m.id, actor: "ui" });
    expect((await h.vault.listStaged()).staged.map((s: any) => s.id)).toEqual(["stg_2"]);

    await h.vault.forget({ query: "unicorn-banana", actor: "ui" });
    expect((await h.vault.listStaged()).staged).toHaveLength(0);
  });
});
