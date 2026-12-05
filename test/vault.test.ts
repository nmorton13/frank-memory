import { afterEach, describe, expect, it, vi } from "vitest";
import { AI_TIMEOUT_MS, MAX_IMPORT_ITEMS, MAX_IMPORT_TEXT, VECTORIZE_TIMEOUT_MS } from "../src/helpers";
import { createVault, vectorNear } from "./support/vault-harness";

const OLD = "2020-01-01T00:00:00.000Z";

describe("bulkRemember vs forget (review #2)", () => {
  it("does not bring back text forgotten while the import waited for embeddings", async () => {
    const h = createVault({ approvalMode: "auto" });
    const text = "Sam's sister lives in Lisbon";
    const paused = h.pauseNextEmbed();
    const importing = h.vault.bulkRemember({ items: [{ content: text }] });
    await paused.reached;

    const saved = await h.vault.remember({ content: text, actor: "ui", status: "active" });
    await h.vault.forget({ id: saved.id });
    paused.release();

    const res = await importing;
    expect(res).toMatchObject({ added: 0, excluded: 1 });
    expect(h.rows("content = ?", text)).toEqual([]);
  });

  it("does not insert a duplicate saved while the import waited", async () => {
    const h = createVault({ approvalMode: "auto" });
    const text = "Sam takes the 7:40 train";
    const paused = h.pauseNextEmbed();
    const importing = h.vault.bulkRemember({ items: [{ content: text }] });
    await paused.reached;
    await h.vault.remember({ content: text, actor: "ui", status: "active" });
    paused.release();

    const res = await importing;
    expect(res).toMatchObject({ added: 0, duplicates: 1 });
    expect(h.rows("content = ?", text)).toHaveLength(1);
  });
});

describe("undoBatch (review #6)", () => {
  async function importReplacement() {
    const h = createVault({ approvalMode: "review" });
    const oldText = "Sam's dentist is Dr. Ortiz";
    const newText = "Sam switched dentists to Dr. Patel";
    h.embedAs(newText, vectorNear(h.embeddingOf(oldText), 0.85));
    const a = await h.vault.remember({ content: oldText, actor: "ui", status: "active" });
    const imp = await h.vault.bulkRemember({ items: [{ content: newText }] });
    const b = h.rows("content = ?", newText)[0];
    expect(b.similar_to).toBe(a.id);
    expect((await h.vault.approve(b.id, "ui", { supersedeSimilar: true })).ok).toBe(true);
    expect(h.rows("id = ?", a.id)[0].status).toBe("superseded");
    return { h, aId: a.id as string, batchId: (imp as { batch_id: string }).batch_id };
  }

  it("restores the memory an approved import replaced", async () => {
    const { h, aId, batchId } = await importReplacement();
    const res = await h.vault.undoBatch(batchId);
    expect(res.restored).toBe(1);
    expect(h.rows("id = ?", aId)[0].status).toBe("active");
  });

  it("leaves the predecessor alone when something outside the batch also replaced it", async () => {
    const { h, aId, batchId } = await importReplacement();
    await h.vault.remember({ content: "Sam's dentist moved offices", actor: "ui", status: "active", supersedes: aId });
    const res = await h.vault.undoBatch(batchId);
    expect(res.restored).toBe(0);
    expect(h.rows("id = ?", aId)[0].status).toBe("superseded");
  });
});

describe("recall eligibility (review #7)", () => {
  it("finds an active keyword match behind 20+ stronger superseded ones", async () => {
    const h = createVault();
    for (let i = 0; i < 25; i++) await h.vault.remember({ content: `zebra zebra zebra ${i}`, actor: "ui", status: "active" });
    h.db.prepare(`UPDATE memories SET status = 'superseded'`).run();
    const active = await h.vault.remember({ content: "the zebra exhibit opens in May, according to the zoo newsletter", actor: "ui", status: "active" });

    const res = await h.vault.recall({ query: "zebra" });
    expect(res.results.map((r) => r.id)).toEqual([active.id]);
  });

  it("finds an active semantic match behind 20+ closer superseded ones", async () => {
    const h = createVault();
    const query = "where does Sam keep the spare key";
    const q = h.embeddingOf(query);
    for (let i = 0; i < 25; i++) {
      const text = `old note ${i}`;
      h.embedAs(text, vectorNear(q, 0.95, `s${i}`));
      await h.vault.remember({ content: text, actor: "ui", status: "active" });
    }
    h.db.prepare(`UPDATE memories SET status = 'superseded'`).run();
    const current = "under the blue flowerpot";
    h.embedAs(current, vectorNear(q, 0.8, "current"));
    const active = await h.vault.remember({ content: current, actor: "ui", status: "active" });

    const res = await h.vault.recall({ query });
    expect(res.results.map((r) => r.id)).toEqual([active.id]);
  });

  it("applies the type filter before the candidate cut-off", async () => {
    const h = createVault();
    for (let i = 0; i < 25; i++) await h.vault.remember({ content: `falcon falcon falcon ${i}`, type: "note", actor: "ui", status: "active" });
    const pref = await h.vault.remember({ content: "Sam prefers the falcon logo in dark blue over every other option we tried", type: "preference", actor: "ui", status: "active" });

    const res = await h.vault.recall({ query: "falcon", type: "preference" });
    expect(res.results.map((r) => r.id)).toEqual([pref.id]);
  });
});

describe("areas", () => {
  const ui = { actor: "ui", status: "active" } as const;
  async function twoAreas() {
    const h = createVault();
    const alpha = [], beta = [];
    for (const c of ["the build uses esbuild", "deploys go out on Fridays", "the logo is teal"])
      alpha.push((await h.vault.remember({ content: c, source: "cursor: repo alpha-site", ...ui })).id as string);
    for (const c of ["the router reboots at 3am", "the garage node uses wireless backhaul", "the IoT network is on channel 1"])
      beta.push((await h.vault.remember({ content: c, source: "claude-code: repo beta (via Claude Code)", ...ui })).id as string);
    const general = (await h.vault.remember({ content: "Sam lives in Lisbon", type: "fact", ...ui })).id as string;
    return { h, alpha, beta, general };
  }
  const areaOf = (h: ReturnType<typeof createVault>, id: string) => h.rows("id = ?", id)[0].area;

  it("creates an area once three memories come from the same repo, and labels all of them", async () => {
    const h = createVault();
    const a = await h.vault.remember({ content: "the build uses esbuild", source: "cursor: repo alpha-site", ...ui });
    const b = await h.vault.remember({ content: "deploys go out on Fridays", source: "cursor: repo alpha-site", ...ui });
    expect(areaOf(h, a.id as string)).toBeNull();
    const c = await h.vault.remember({ content: "the logo is teal", source: "cursor: repo Alpha_Site", ...ui });
    expect(c).toMatchObject({ area: "alpha-site" });
    for (const id of [a.id, b.id, c.id]) expect(areaOf(h, id as string)).toBe("alpha-site");
    expect((await h.vault.listAreas()).map((x) => x.name)).toEqual(["alpha-site"]);
  });

  it("leaves a memory that only names an area for the model to judge", async () => {
    const { h } = await twoAreas();
    const named = await h.vault.remember({ content: "Alpha Site launches in May", source: "claude chat", ...ui });
    expect(areaOf(h, named.id as string)).toBeNull();
    expect(h.areaJobs().map((j) => j.memory_id)).toContain(named.id);
  });

  it("never labels a preference by rule, but an agent can, and a replacement inherits its area", async () => {
    const { h, alpha } = await twoAreas();
    const pref = await h.vault.remember({ content: "Sam goes by Sam in alpha-site bylines", type: "preference", source: "cursor: repo alpha-site", ...ui });
    expect(areaOf(h, pref.id as string)).toBeNull();
    const chosen = await h.vault.remember({ content: "Sam wants teal buttons", type: "preference", area: "Alpha Site", ...ui });
    expect(areaOf(h, chosen.id as string)).toBe("alpha-site");
    const next = await h.vault.remember({ content: "deploys now go out on Thursdays", supersedes: alpha[1], ...ui });
    expect(areaOf(h, next.id as string)).toBe("alpha-site");
  });

  it("an area an agent names that doesn't exist yet counts toward creating it", async () => {
    const h = createVault();
    const ids = [];
    for (const c of ["tomatoes need staking", "basil goes by the door", "compost turns weekly"])
      ids.push((await h.vault.remember({ content: c, area: "Garden", ...ui })).id as string);
    for (const id of ids) expect(areaOf(h, id)).toBe("garden");
  });

  it("agent recall returns the question's whole area and all general memories, not other areas", async () => {
    const { h, alpha, beta, general } = await twoAreas();
    const res = await h.vault.recall({ query: "how does alpha-site build", complete: true });
    expect(res).toMatchObject({ area: "alpha-site", complete: ["alpha-site", "general"] });
    const ids = res.results.map((r) => r.id);
    expect(new Set(ids)).toEqual(new Set([...alpha, general]));
    expect(ids.some((id) => beta.includes(id))).toBe(false);
  });

  it("without an area in the question, returns general memories in full and other areas only when they match", async () => {
    const { h, beta, general } = await twoAreas();
    const res = await h.vault.recall({ query: "when does the router reboot", complete: true });
    expect(res).toMatchObject({ complete: ["general"] });
    expect(res).not.toHaveProperty("area");
    const ids = res.results.map((r) => r.id);
    expect(ids[0]).toBe(beta[0]);
    expect(ids).toContain(general);
  });

  it("ranks a match in the question's area above an equal match elsewhere", async () => {
    const { h } = await twoAreas();
    const inAlpha = await h.vault.remember({ content: "zebra stripes on the alpha-site banner", ...ui });
    const inBeta = await h.vault.remember({ content: "zebra stripes on the cable labels", source: "repo beta", ...ui });
    const res = await h.vault.recall({ query: "zebra stripes", area: "beta" });
    expect(res.results.map((r) => r.id).slice(0, 2)).toEqual([inBeta.id, inAlpha.id]);
  });

  it("searches instead of returning an area that is over budget (or > 20 memories), while keeping the area's preferences", async () => {
    const h = createVault();
    for (let i = 0; i < 6; i++)
      await h.vault.remember({ content: `${"Garden journal entry about tomatoes and weather. ".repeat(35)}${i}`, source: "repo garden", ...ui });
    const match = await h.vault.remember({ content: "the garden zebra statue is by the shed", source: "repo garden", ...ui });
    const res = await h.vault.recall({ query: "garden zebra", complete: true });
    expect(res).toMatchObject({ area: "garden", complete: ["general"] });
    expect(res.results[0].id).toBe(match.id);
    expect(res.results.length).toBeLessThanOrEqual(8);

    const pref = await h.vault.remember({ content: "Sam prefers heirloom seeds in the garden", type: "preference", area: "garden", ...ui });
    const withPref = await h.vault.recall({ query: "garden zebra", complete: true });
    expect(withPref).toMatchObject({ area: "garden", complete: ["garden preferences", "general"] });
    expect(withPref.results.map((r) => r.id)).toContain(pref.id);
  });

  it("returns the general preferences in full when all general memories don't fit", async () => {
    const h = createVault();
    const prefs = [];
    for (let i = 0; i < 3; i++) prefs.push((await h.vault.remember({ content: `Sam prefers option ${i}`, type: "preference", ...ui })).id);
    for (let i = 0; i < 8; i++)
      await h.vault.remember({ content: `${"Sam's long travel journal about trains and coffee. ".repeat(35)}${i}`, type: "note", ...ui });
    const res = await h.vault.recall({ query: "what does Sam prefer", complete: true });
    expect(res).toMatchObject({ complete: ["general preferences"] });
    expect(res.results.map((r) => r.id)).toEqual(expect.arrayContaining(prefs));
  });

  it("loads as many general preferences as fit when there are too many, confirmed ones first", async () => {
    const h = createVault({ approvalMode: "auto" });
    const confirmed = await h.vault.remember({ content: "Sam prefers rule zero: confirmed by Sam", type: "preference", ...ui });
    const later = [];
    for (let i = 1; i <= 44; i++) later.push((await h.vault.remember({ content: `Sam prefers rule ${i}`, type: "preference" })).id);
    // Distinct update times, oldest first, so "newest" is well defined.
    later.forEach((id, i) => h.db.prepare(`UPDATE memories SET updated_at = ? WHERE id = ?`).run(new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), id));
    h.db.prepare(`UPDATE memories SET updated_at = ? WHERE id = ?`).run("2025-01-01T00:00:00.000Z", confirmed.id);
    const res = await h.vault.recall({ query: "what does Sam prefer", complete: true });
    expect(res).toMatchObject({ partial: ["general preferences: 40 of 45 (confirmed first, then newest)"] });
    expect((res as { complete: string[] }).complete).not.toContain("general preferences");
    const ids = res.results.map((r) => r.id);
    expect(ids).toContain(confirmed.id);
    expect(ids).toEqual(expect.arrayContaining(later.slice(-39)));
    expect(ids).not.toContain(later[0]);
  });

  it("gives the general preferences larger limits than a whole area", async () => {
    const h = createVault();
    const prefs = [];
    // 25 preferences of ~300 chars: over the 20-memory and 2,000-token limits, within the preference limits.
    for (let i = 0; i < 25; i++)
      prefs.push((await h.vault.remember({ content: `Sam prefers rule ${i}: ${"keep replies short and plain. ".repeat(10)}`, type: "preference", ...ui })).id);
    const res = await h.vault.recall({ query: "what does Sam prefer", complete: true });
    expect(res).toMatchObject({ complete: ["general preferences"] });
    expect(res.results.map((r) => r.id)).toEqual(expect.arrayContaining(prefs));
  });

  it("dashboard search (without complete) only returns matches", async () => {
    const { h, beta } = await twoAreas();
    const res = await h.vault.recall({ query: "router reboots" });
    expect(res).not.toHaveProperty("complete");
    expect(res.results.map((r) => r.id)).toEqual([beta[0]]);
  });

  it("filters list_memories by area", async () => {
    const { h, beta, general } = await twoAreas();
    expect((await h.vault.listMemories({ area: "beta" })).memories.map((m) => m.id).sort()).toEqual([...beta].sort());
    expect((await h.vault.listMemories({ area: "general" })).memories.map((m) => m.id)).toEqual([general]);
  });

  it("labels existing memories when the areas migration first runs", async () => {
    const { h, alpha, beta, general } = await twoAreas();
    h.db.exec(`DROP INDEX idx_mem_area; ALTER TABLE memories DROP COLUMN area; ALTER TABLE memories DROP COLUMN area_source;
      ALTER TABLE memories DROP COLUMN area_hint; DELETE FROM areas`);
    const again = createVault({ db: h.db });
    expect((await again.vault.listAreas()).map((x) => x.name)).toEqual(["alpha-site", "beta"]);
    for (const id of alpha) expect(areaOf(again, id)).toBe("alpha-site");
    for (const id of beta) expect(areaOf(again, id)).toBe("beta");
    expect(areaOf(again, general)).toBeNull();
  });
});

describe("background area labeling", () => {
  const ui = { actor: "ui", status: "active" } as const;
  const areaOf = (h: ReturnType<typeof createVault>, id: string) => (h.db.prepare(`SELECT area FROM memories WHERE id = ?`).get(id) as { area: string | null } | undefined)?.area;
  async function withAlpha() {
    const h = createVault();
    for (const c of ["the build uses esbuild", "deploys go out on Fridays", "the logo is teal"])
      await h.vault.remember({ content: c, source: "cursor: repo alpha-site", ...ui });
    await h.vault.alarm(); // writes and embeds the area's description
    return h;
  }
  const alphaVec = (h: ReturnType<typeof createVault>) => h.embeddingOf("alpha site: Work on this area");

  it("asks the model about memories the rules left general, and creates an area from its answers", async () => {
    const h = createVault();
    h.state.chat = (p) => (p.startsWith("These memories") ? "Home network gear" : '["Home Network"]');
    const ids = [];
    for (const c of ["the router reboots at 3am", "the garage node uses wireless backhaul", "the IoT Wi-Fi is on channel 1"])
      ids.push((await h.vault.remember({ content: c, ...ui })).id as string);
    expect(h.areaJobs()).toHaveLength(3);
    expect(h.state.alarmAt).not.toBeNull();
    await h.vault.alarm();
    for (const id of ids) expect(areaOf(h, id)).toBe("home-network");
    expect(h.areaJobs()).toEqual([]);
    await h.vault.alarm();
    expect(await h.vault.listAreas()).toEqual([expect.objectContaining({ name: "home-network", description: "Home network gear", memories: 3 })]);
  });

  it("keeps a preference the model calls general, without asking again", async () => {
    const h = await withAlpha();
    const pref = await h.vault.remember({ content: "Sam goes by Sammy, including in alpha-site bylines", type: "preference", source: "cursor: repo alpha-site", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, pref.id as string)).toBeNull();
    expect(h.state.prompts.at(-1)).toContain("type: preference");
    const calls = h.state.chatCalls;
    for (const c of ["one", "two", "three"]) await h.vault.remember({ content: `gamma note ${c}`, area: "gamma", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, pref.id as string)).toBeNull();
    expect(h.state.chatCalls).toBe(calls + 1); // only the new gamma area's description
  });

  it("gives a preference the area the model names only once it confirms the preference applies just there", async () => {
    const h = await withAlpha();
    let confirm = "Yes.";
    h.state.chat = () => '["alpha-site"]';
    h.state.confirm = () => confirm;
    const pref = await h.vault.remember({ content: "Sam wants every banner in teal", type: "preference", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, pref.id as string)).toBe("alpha-site");
    confirm = "No.";
    const general = await h.vault.remember({ content: "Sam prefers short names", type: "preference", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, general.id as string)).toBeNull();
  });

  it("keeps an area the owner picks while the model is still answering", async () => {
    const h = await withAlpha();
    const m = await h.vault.remember({ content: "the staging server needs a bigger disk", ...ui });
    h.state.chat = () => {
      h.db.prepare(`UPDATE memories SET area = 'alpha-site', area_source = 'owner' WHERE id = ?`).run(m.id as string);
      return '["Beta Lab"]';
    };
    await h.vault.alarm();
    expect(h.db.prepare(`SELECT area, area_source, area_hint FROM memories WHERE id = ?`).get(m.id as string))
      .toEqual({ area: "alpha-site", area_source: "owner", area_hint: null });
  });

  it("asks the model even when a memory is close to an area's description", async () => {
    const h = await withAlpha();
    const text = "the staging server needs a bigger disk";
    h.embedAs(text, vectorNear(alphaVec(h), 0.9, "disk"));
    h.state.chat = () => '["Beta Lab"]';
    const m = await h.vault.remember({ content: text, ...ui });
    await h.vault.alarm();
    expect(areaOf(h, m.id as string)).toBeNull();
    expect(h.db.prepare(`SELECT area_hint FROM memories WHERE id = ?`).get(m.id as string)).toEqual({ area_hint: "beta-lab" });
  });

  it("turns a suggested name that contains an area's name into an alias", async () => {
    const h = await withAlpha();
    h.state.chat = () => '["Alpha Site blog"]';
    const m = await h.vault.remember({ content: "the next post covers caching", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, m.id as string)).toBe("alpha-site");
    expect((await h.vault.listAreas())[0].aliases).toEqual(["alpha-site-blog"]);
  });

  it("leaves a memory general while the model is down, and labels it on a retry", async () => {
    const h = await withAlpha();
    h.state.chat = () => '["alpha-site"]';
    h.state.chatDown = true;
    const m = await h.vault.remember({ content: "the next post covers caching", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, m.id as string)).toBeNull();
    expect(h.areaJobs()).toEqual([expect.objectContaining({ attempts: 1, last_error: "AI unavailable" })]);
    h.state.chatDown = false;
    h.makeAreaJobsDue();
    await h.vault.alarm();
    expect(areaOf(h, m.id as string)).toBe("alpha-site");
  });

  it("clears a background label when the memory's text changes", async () => {
    const h = await withAlpha();
    h.state.chat = () => '["alpha-site"]';
    const m = await h.vault.remember({ content: "the next post covers caching", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, m.id as string)).toBe("alpha-site");
    await h.vault.updateMemory(m.id as string, { content: "Sam's cat is called Miso" });
    expect(areaOf(h, m.id as string)).toBeNull();
    expect(h.areaJobs()).toHaveLength(1);
  });

  it("leaves a memory general when the second check says it isn't about the area", async () => {
    const h = await withAlpha();
    h.state.chat = () => '["alpha-site"]';
    h.state.confirm = (p) => (p.includes("hometown") ? "No." : "Yes.");
    const town = await h.vault.remember({ content: "Sam's hometown is the alpha valley", ...ui });
    const site = await h.vault.remember({ content: "the checkout button is green", ...ui });
    await h.vault.alarm();
    expect(areaOf(h, town.id as string)).toBeNull();
    expect(areaOf(h, site.id as string)).toBe("alpha-site");
    expect(h.state.prompts.some((p) => p.startsWith("A personal memory vault sorts"))).toBe(true);
  });

  it("never counts a preference toward a new area", async () => {
    const h = createVault();
    h.state.chat = () => '["Running"]';
    for (const c of ["Sam prefers trail shoes", "Sam likes early runs", "Sam wants rest on Mondays"])
      await h.vault.remember({ content: c, type: "preference", ...ui });
    await h.vault.alarm();
    expect(await h.vault.listAreas()).toEqual([]);
  });

  it("never creates an area from a generic name", async () => {
    const h = createVault();
    h.state.chat = () => '["The Project"]';
    for (const c of ["one thing", "another thing", "a third thing"]) await h.vault.remember({ content: c, ...ui });
    await h.vault.alarm();
    expect(await h.vault.listAreas()).toEqual([]);
  });

  it("sends memories labeled by the old text-naming rule to the model on startup", async () => {
    const h = await withAlpha();
    const m = await h.vault.remember({ content: "the alpha-site banner is teal", ...ui });
    h.db.prepare(`UPDATE memories SET area = 'alpha-site', area_source = 'content' WHERE id = ?`).run(m.id as string);
    h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
    const again = createVault({ db: h.db });
    expect(areaOf(again, m.id as string)).toBeNull();
    expect(again.areaJobs().map((j) => j.memory_id)).toContain(m.id);
  });

  it("infers the question's area from its best matches and boosts in-area hits even when #1 was general", async () => {
    const h = await withAlpha();
    const generalHit = await h.vault.remember({ content: "zebra zebra stripes are Sam's favourite pattern", ...ui });
    const inArea: string[] = [];
    for (const c of ["zebra banner", "zebra footer", "zebra favicon"])
      inArea.push((await h.vault.remember({ content: `the ${c} is teal and has stripes`, source: "repo alpha-site", ...ui })).id as string);
    await h.vault.remember({ content: "the zebra cable behind the desk is grey and quite long", ...ui });
    const res = await h.vault.recall({ query: "zebra", complete: true });
    expect(res).toMatchObject({ area: "alpha-site", complete: ["alpha-site", "general"] });
    // Once alpha-site is inferred from the top 5, its matches receive AREA_BONUS and rank ahead of the general hit.
    expect(inArea).toContain(res.results[0].id);
    expect(res.results.map((r) => r.id)).toContain(generalHit.id);
    expect(await h.vault.recall({ query: "grey cable", complete: true })).toMatchObject({ complete: ["general"] });
  });

  it("labels non-preferences before preferences so a new area exists when its preferences are checked", async () => {
    const h = createVault();
    h.state.chat = (p) => (p.startsWith("These memories") ? "Bread and coffee" : '["cooking"]');
    h.state.confirm = () => "Yes.";
    // The preference is saved first, before "cooking" exists.
    const pref = await h.vault.remember({ content: "Sam prefers 78% hydration for country loaves", type: "preference", ...ui });
    for (let i = 0; i < 10; i++)
      await h.vault.remember({ content: `Sourdough bake note ${i}`, type: "fact", ...ui });
    // First alarm processes the 10 facts (creating "cooking"); second alarm processes the preference into "cooking".
    await h.vault.alarm();
    h.makeAreaJobsDue();
    await h.vault.alarm();
    expect(areaOf(h, pref.id as string)).toBe("cooking");
  });
});

describe("areas in the dashboard", () => {
  const ui = { actor: "ui", status: "active" } as const;
  const row = (h: ReturnType<typeof createVault>, id: string) =>
    h.db.prepare(`SELECT area, area_source, area_hint FROM memories WHERE id = ?`).get(id) as { area: string | null; area_source: string | null; area_hint: string | null };
  async function withAlpha() {
    const h = createVault();
    const ids = [];
    for (const c of ["the build uses esbuild", "deploys go out on Fridays", "the logo is teal"])
      ids.push((await h.vault.remember({ content: c, source: "cursor: repo alpha-site", ...ui })).id as string);
    await h.vault.alarm();
    return { h, ids };
  }

  it("the owner's area choice sticks, and a new name creates the area", async () => {
    const { h, ids } = await withAlpha();
    expect(await h.vault.setMemoryArea(ids[0], "Garden Plans")).toMatchObject({ ok: true, area: "garden-plans" });
    expect(row(h, ids[0])).toMatchObject({ area: "garden-plans", area_source: "owner" });
    for (const c of ["one", "two", "three"]) await h.vault.remember({ content: `beta note ${c}`, source: "repo beta", ...ui });
    await h.vault.updateMemory(ids[0], { content: "the build uses esbuild 0.25" });
    expect(row(h, ids[0]).area).toBe("garden-plans");
    expect(await h.vault.setMemoryArea(ids[1], "general")).toMatchObject({ ok: true, area: null });
    expect(row(h, ids[1])).toMatchObject({ area: null, area_source: "owner" });
    expect(h.areaJobs().map((j) => j.memory_id)).not.toContain(ids[1]);
    expect(await h.vault.setMemoryArea(ids[2], "the project")).toMatchObject({ ok: false });
  });

  it("merging moves the memories and keeps the old name as an alias", async () => {
    const { h, ids } = await withAlpha();
    for (const c of ["one", "two", "three"]) await h.vault.remember({ content: `alpha blog post ${c}`, source: "repo alpha-blog", ...ui });
    expect(await h.vault.mergeArea("alpha-blog", "alpha-site")).toMatchObject({ ok: true, into: "alpha-site", memories: 3, renamed: false });
    const areas = await h.vault.listAreas();
    expect(areas).toEqual([expect.objectContaining({ name: "alpha-site", aliases: ["alpha-blog"], memories: 6 })]);
    const later = await h.vault.remember({ content: "alpha blog post four", source: "repo alpha-blog", ...ui });
    expect(row(h, later.id as string).area).toBe("alpha-site");
    expect(row(h, ids[0]).area).toBe("alpha-site");
  });

  it("renaming keeps the description and makes both names searchable", async () => {
    const { h, ids } = await withAlpha();
    expect(await h.vault.mergeArea("alpha-site", "Marketing Site")).toMatchObject({ ok: true, into: "marketing-site", renamed: true });
    expect(await h.vault.listAreas()).toEqual([expect.objectContaining({ name: "marketing-site", aliases: ["alpha-site"], description: "Work on this area" })]);
    expect(row(h, ids[0]).area).toBe("marketing-site");
    const hits = (await h.vault.recall({ query: "marketing" })).results.map((r) => r.id);
    expect(new Set(hits)).toEqual(new Set(ids));
  });

  it("finds a memory by its area's alias even when its text doesn't say it", async () => {
    const { h, ids } = await withAlpha();
    h.state.chat = () => '["alpha-site storefront"]';
    await h.vault.remember({ content: "the checkout button is green", ...ui });
    await h.vault.alarm();
    const res = await h.vault.recall({ query: "storefront" });
    expect(res.results.map((r) => r.id)).toEqual(expect.arrayContaining(ids));
  });

  it("removing an area makes its memories general and stops it coming back", async () => {
    const { h, ids } = await withAlpha();
    h.state.chat = () => '["alpha-site"]';
    expect(await h.vault.removeArea("alpha-site")).toMatchObject({ ok: true, memories: 3 });
    expect(await h.vault.listAreas()).toEqual([]);
    expect(await h.vault.removedAreas()).toEqual(["alpha-site"]);
    for (const id of ids) expect(row(h, id).area).toBeNull();
    await h.vault.remember({ content: "the favicon is teal too", source: "repo alpha-site", ...ui });
    await h.vault.alarm();
    expect(await h.vault.listAreas()).toEqual([]);
    for (const id of ids) expect(row(h, id).area).toBeNull();
    await h.vault.unblockArea("alpha-site");
    await h.vault.remember({ content: "the footer is teal", source: "repo alpha-site", ...ui });
    expect((await h.vault.listAreas()).map((a) => a.name)).toEqual(["alpha-site"]);
  });

  it("undoes a background labeling run, and the restored labels stick", async () => {
    const { h } = await withAlpha();
    h.state.chat = () => '["alpha-site"]';
    const a = await h.vault.remember({ content: "the checkout button is green", ...ui });
    const b = await h.vault.remember({ content: "the cart icon is a bag", ...ui });
    await h.vault.alarm();
    expect(row(h, a.id as string).area).toBe("alpha-site");
    const run = (await h.vault.areaRuns()).find((r) => String(r.run).startsWith("background-"))!;
    expect(run).toMatchObject({ changes: 2, undone: 0 });
    expect(await h.vault.undoAreaRun(run.run as string)).toMatchObject({ ok: true, restored: 2 });
    for (const id of [a.id, b.id]) expect(row(h, id as string)).toMatchObject({ area: null, area_source: "owner" });
    expect((await h.vault.areaRuns()).find((r) => r.run === run.run)).toMatchObject({ undone: 2 });
    await h.vault.alarm();
    expect(row(h, a.id as string).area).toBeNull();
  });

  it("backs up and restores areas and labels", async () => {
    const { h, ids } = await withAlpha();
    await h.vault.setMemoryArea(ids[0], "general");
    const file = JSON.parse(JSON.stringify(await h.vault.backup()));
    const dst = createVault();
    expect(await dst.vault.restore(file)).toMatchObject({ ok: true });
    expect(await dst.vault.listAreas()).toEqual([expect.objectContaining({ name: "alpha-site", description: "Work on this area", memories: 2 })]);
    expect(row(dst, ids[0])).toMatchObject({ area: null, area_source: "owner" });
    expect((await dst.vault.recall({ query: "alpha" })).results.map((r) => r.id)).toEqual(expect.arrayContaining([ids[1], ids[2]]));

    const old = { ...file, areas: undefined, memories: file.memories.map(({ area, area_source, area_hint, ...m }: any) => m) };
    const fresh = createVault();
    expect(await fresh.vault.restore(old)).toMatchObject({ ok: true });
    expect((await fresh.vault.listAreas()).map((a) => a.name)).toEqual(["alpha-site"]);
  });
});

describe("forget by phrase (review #9, #10)", () => {
  it("reports the total and deletes in bounded, previewed steps", async () => {
    const h = createVault();
    for (let i = 0; i < 60; i++) await h.vault.remember({ content: `Project Falcon detail number ${i}`, actor: "ui", status: "active" });

    const preview = await h.vault.forget({ query: "project falcon", dry_run: true });
    expect(preview.total_matches).toBe(60);
    expect(preview.would_forget).toHaveLength(50);
    expect(preview.remaining_after).toBe(10);

    const first = await h.vault.forget({ query: "project falcon" });
    expect(first.forgotten).toBe(50);
    expect(first.remaining).toBe(10);
    expect(first.ids).toEqual(preview.would_forget!.map((m) => m.id));

    const second = await h.vault.forget({ query: "project falcon" });
    expect(second.forgotten).toBe(10);
    expect(second.remaining).toBe(0);
    expect(h.rows()).toEqual([]);
  });

  it("accepts a full-sentence phrase longer than the LIKE pattern limit", async () => {
    const h = createVault();
    const sentence = "Sam's old apartment on Fulton Street had a leaky radiator in the bedroom";
    await h.vault.remember({ content: `${sentence}.`, actor: "ui", status: "active" });
    const res = await h.vault.forget({ query: sentence });
    expect(res.forgotten).toBe(1);
  });

  it("lists by a long phrase too", async () => {
    const h = createVault();
    const sentence = "Sam's old apartment on Fulton Street had a leaky radiator in the bedroom";
    await h.vault.remember({ content: sentence, actor: "ui", status: "active" });
    expect((await h.vault.listMemories({ q: sentence.toUpperCase() })).total).toBe(1);
  });

  it("treats % and _ in the phrase literally", async () => {
    const h = createVault();
    await h.vault.remember({ content: "growth was 50% this year", actor: "ui", status: "active" });
    await h.vault.remember({ content: "growth was 50 this year", actor: "ui", status: "active" });
    expect((await h.vault.listMemories({ q: "50%" })).total).toBe(1);
  });
});

describe("cleanup (review #10)", () => {
  it("deletes more expired superseded memories than the bound-parameter limit", async () => {
    const h = createVault();
    for (let i = 0; i < 150; i++) await h.vault.remember({ content: `history ${i}`, actor: "ui", status: "active" });
    h.db.prepare(`UPDATE memories SET status = 'superseded', updated_at = ?`).run(OLD);
    const keep = await h.vault.remember({ content: "still current", actor: "ui", status: "active" });

    const res = await h.vault.cleanup();
    expect(res.superseded).toBe(150);
    expect(h.rows().map((r) => r.id)).toEqual([keep.id]);
    expect([...h.vectors.keys()]).toEqual([keep.id]);
  });
});

describe("supersede with wording that already exists (review #8)", () => {
  const A = "Sam's standup is at 9:30";
  const B = "Sam's standup is at 10:00";

  it("auto mode: applies the replacement to the existing memory", async () => {
    const h = createVault({ approvalMode: "auto" });
    const a = await h.vault.remember({ content: A });
    const b = await h.vault.remember({ content: B });
    const res = await h.vault.remember({ content: A, supersedes: b.id });
    expect(res).toMatchObject({ ok: true, duplicate: true, id: a.id, supersedes: b.id });
    expect(h.rows("id = ?", b.id)[0].status).toBe("superseded");
    expect(h.rows("id = ?", a.id)[0].status).toBe("active");
  });

  it("review mode: waits for approval, then merges into the existing memory", async () => {
    const h = createVault({ approvalMode: "review" });
    const a = await h.vault.remember({ content: A, actor: "ui", status: "active" });
    const b = await h.vault.remember({ content: B, actor: "ui", status: "active" });
    const res = await h.vault.remember({ content: A, supersedes: b.id });
    expect(res).toMatchObject({ ok: true, status: "proposed", supersedes: b.id });
    expect(h.rows("id = ?", b.id)[0].status).toBe("active");

    expect(await h.vault.approve(res.id as string)).toMatchObject({ ok: true, merged_into: a.id });
    expect(h.rows("id = ?", b.id)[0].status).toBe("superseded");
    expect(h.rows("content = ?", A)).toEqual([expect.objectContaining({ id: a.id, status: "active" })]);
  });

  it("propose_memory never applies the replacement right away", async () => {
    const h = createVault({ approvalMode: "auto" });
    await h.vault.remember({ content: A });
    const b = await h.vault.remember({ content: B });
    const res = await h.vault.remember({ content: A, supersedes: b.id, status: "proposed" });
    expect(res.status).toBe("proposed");
    expect(h.rows("id = ?", b.id)[0].status).toBe("active");
  });

  it("links the replacement to an identical pending proposal", async () => {
    const h = createVault({ approvalMode: "review" });
    const b = await h.vault.remember({ content: B, actor: "ui", status: "active" });
    const a = await h.vault.remember({ content: A });
    const res = await h.vault.remember({ content: A, supersedes: b.id });
    expect(res).toMatchObject({ duplicate: true, id: a.id, status: "proposed", supersedes: b.id });
    await h.vault.approve(a.id as string);
    expect(h.rows("id = ?", b.id)[0].status).toBe("superseded");
  });

  it("restating superseded wording makes it current again (auto mode)", async () => {
    const h = createVault({ approvalMode: "auto" });
    const a = await h.vault.remember({ content: A });
    const b = await h.vault.remember({ content: B, supersedes: a.id });
    expect(h.rows("id = ?", a.id)[0].status).toBe("superseded");

    const res = await h.vault.remember({ content: A });
    expect(res).toMatchObject({ ok: true, status: "active", supersedes: b.id });
    expect(res.id).not.toBe(a.id);
    expect(h.rows("id = ?", b.id)[0].status).toBe("superseded");
    expect((await h.vault.recall({ query: "standup" })).results.map((r) => r.id)).toEqual([res.id]);
  });

  it("restating superseded wording follows the replacement chain and needs approval in review mode", async () => {
    const h = createVault({ approvalMode: "review" });
    const a = await h.vault.remember({ content: A, actor: "ui", status: "active" });
    const b = await h.vault.remember({ content: B, actor: "ui", status: "active", supersedes: a.id });
    const c = await h.vault.remember({ content: "Sam's standup is at 10:15", actor: "ui", status: "active", supersedes: b.id });

    const res = await h.vault.remember({ content: A });
    expect(res).toMatchObject({ status: "proposed", supersedes: c.id });
    expect(h.rows("id = ?", c.id)[0].status).toBe("active");
    await h.vault.approve(res.id as string);
    expect(h.rows("id = ?", c.id)[0].status).toBe("superseded");
    expect(h.rows("id = ?", res.id)[0].status).toBe("active");
  });

  it("a plain repeat of current wording is still a no-op", async () => {
    const h = createVault({ approvalMode: "auto" });
    const a = await h.vault.remember({ content: A });
    expect(await h.vault.remember({ content: A })).toMatchObject({ duplicate: true, id: a.id });
    expect(h.rows()).toHaveLength(1);
  });
});

describe("secret and length checks on every stored field (review #14)", () => {
  const KEY = "sk-proj-abcdefghijklmnopqrstuvwx";

  it("rejects a remember whose source looks like a secret", async () => {
    const h = createVault();
    const res = await h.vault.remember({ content: "Sam uses Linear", source: `script ${KEY}` });
    expect(res).toMatchObject({ ok: false, status: "rejected" });
    expect(h.rows()).toEqual([]);
  });

  it("rejects over-long content, source, and source_date", async () => {
    const h = createVault();
    expect((await h.vault.remember({ content: "c".repeat(2001) })).ok).toBe(false);
    expect((await h.vault.remember({ content: "x is y", source: "s".repeat(301) })).ok).toBe(false);
    expect((await h.vault.remember({ content: "x is y", source_date: "d".repeat(41) })).ok).toBe(false);
    const saved = await h.vault.remember({ content: "Sam uses Linear" });
    expect((await h.vault.updateMemory(saved.id as string, { content: "c".repeat(2001) })).ok).toBe(false);
    // An older memory over the limit can still change type.
    h.db.prepare(`UPDATE memories SET content = ? WHERE id = ?`).run("Sam's old note. ".repeat(200), saved.id);
    expect(await h.vault.updateMemory(saved.id as string, { type: "decision" })).toMatchObject({ ok: true });
  });

  it("skips import items with secret or over-long metadata, and rejects a secret batch source", async () => {
    const h = createVault();
    const res = await h.vault.bulkRemember({ items: [
      { content: "Sam likes tea", source: `token: ${KEY}` },
      { content: "Sam likes jazz", source_date: "d".repeat(41) },
      { content: "Sam likes chess" },
    ] });
    expect(res).toMatchObject({ added: 1, secrets_skipped: 1, invalid: 1 });
    expect((await h.vault.bulkRemember({ items: ["Sam likes tea"], source: `bearer ${KEY}` })).ok).toBe(false);
  });

  it("rejects guide text with a secret or over the length limit, but accepts the default guide", async () => {
    const h = createVault();
    const { content } = await h.vault.getOperatingGuide();
    expect((await h.vault.updateOperatingGuide(`${content}\nAPI key: ${KEY}`)).ok).toBe(false);
    expect((await h.vault.updateOperatingGuide("g".repeat(50_001))).ok).toBe(false);
    expect((await h.vault.updateOperatingGuide(`${content}\n`)).ok).toBe(true);
  });
});

describe("search index stays in sync (review #4)", () => {
  it("an edit during an AI outage doesn't keep searching by the old meaning, and is indexed once AI is back", async () => {
    const h = createVault({ approvalMode: "auto" });
    const oldText = "Sam's gym is Crunch on 5th Ave";
    const newText = "Sam cancelled the gym and runs in the park";
    const m = await h.vault.remember({ content: oldText });

    h.state.aiDown = true;
    const res = await h.vault.updateMemory(m.id as string, { content: newText });
    expect(res).toMatchObject({ ok: true, index_pending: 1 });
    expect(h.jobs()).toEqual([expect.objectContaining({ memory_id: m.id, attempts: 1, last_error: "embedding unavailable" })]);
    expect(h.state.alarmAt).not.toBeNull();

    // Vectorize still holds the old vector; it must not make the memory match the old meaning.
    h.state.aiDown = false;
    h.embedAs("crunch membership", h.embeddingOf(oldText));
    expect((await h.vault.recall({ query: "crunch membership" })).results).toEqual([]);

    h.makeJobsDue();
    await h.vault.alarm();
    expect(h.jobs()).toEqual([]);
    expect(h.vectors.get(m.id as string)).toEqual(h.embeddingOf(newText));
    h.embedAs("where does Sam exercise", h.embeddingOf(newText));
    expect((await h.vault.recall({ query: "where does Sam exercise" })).results.map((r) => r.id)).toEqual([m.id]);
  });

  it("a slow embedding for older content can't overwrite a newer edit", async () => {
    const h = createVault({ approvalMode: "auto" });
    const first = "Sam's team is Platform";
    const second = "Sam moved to the Payments team";
    const paused = h.pauseNextEmbed();
    const saving = h.vault.remember({ content: first });
    await paused.reached;
    const id = h.rows("content = ?", first)[0].id;
    await h.vault.updateMemory(id, { content: second });
    paused.release();
    await saving;

    // The first write's embedding was for content that no longer exists, so it wasn't stored...
    expect(h.db.prepare(`SELECT coalesce(embedded_hash = content_hash, 0) AS current FROM memories WHERE id = ?`).get(id)).toMatchObject({ current: 0 });
    // ...and the job is still queued, so the alarm puts the right vector in place.
    expect(h.jobs().map((j) => j.memory_id)).toEqual([id]);
    await h.vault.alarm();
    expect(h.vectors.get(id)).toEqual(h.embeddingOf(second));
    expect(h.jobs()).toEqual([]);
  });

  it("retries failed Vectorize writes and deletes from the queue", async () => {
    const h = createVault({ approvalMode: "auto" });
    const keep = await h.vault.remember({ content: "Sam's cat is called Miso" });
    const gone = await h.vault.remember({ content: "Sam's old landline number is retired" });

    h.state.vectorizeDown = true;
    const added = await h.vault.remember({ content: "Sam's dog is called Tofu" });
    await h.vault.forget({ id: gone.id as string });
    expect(added).toMatchObject({ index_pending: 1 });
    expect(h.vectors.has(added.id as string)).toBe(false);
    expect(h.vectors.has(gone.id as string)).toBe(true);
    expect((await h.vault.getSettings()).index).toMatchObject({ pending: 2, failing: 2 });

    h.state.vectorizeDown = false;
    await h.vault.alarm(); // not due yet: backoff
    expect(h.jobs()).toHaveLength(2);
    h.makeJobsDue();
    await h.vault.alarm();
    expect(h.jobs()).toEqual([]);
    expect([...h.vectors.keys()].sort()).toEqual([keep.id, added.id].sort());
  });

  it("status changes reuse the stored embedding instead of calling AI again", async () => {
    const h = createVault({ approvalMode: "review" });
    const m = await h.vault.remember({ content: "Sam prefers aisle seats" });
    const calls = h.state.aiCalls;
    await h.vault.approve(m.id as string);
    await h.vault.reject(m.id as string);
    expect(h.state.aiCalls).toBe(calls);
    expect(h.vectors.has(m.id as string)).toBe(false);
  });

  it("rebuildIndex restores a wiped Vectorize from SQLite without re-embedding", async () => {
    const h = createVault({ approvalMode: "auto" });
    for (let i = 0; i < 3; i++) await h.vault.remember({ content: `Sam fact number ${i}` });
    const ids = h.rows().map((r) => r.id).sort();
    h.vectors.clear();
    const calls = h.state.aiCalls;

    expect(await h.vault.rebuildIndex()).toMatchObject({ ok: true, queued: 3 });
    await h.vault.alarm();
    expect([...h.vectors.keys()].sort()).toEqual(ids);
    expect(h.state.aiCalls).toBe(calls);

    await h.vault.rebuildIndex({ reembed: true });
    await h.vault.alarm();
    expect(h.state.aiCalls).toBeGreaterThan(calls);
  });

  it("runs the daily cleanup only when it's due", async () => {
    const h = createVault();
    const m = await h.vault.remember({ content: "old history", actor: "ui", status: "active" });
    h.db.prepare(`UPDATE memories SET status = 'superseded', updated_at = '2020-01-01T00:00:00.000Z'`).run();
    h.db.prepare(`UPDATE settings SET value = ? WHERE key = 'next_cleanup_at'`).run(String(Date.now() + 3_600_000));
    await h.vault.alarm();
    expect(h.rows("id = ?", m.id)).toHaveLength(1);

    h.db.prepare(`UPDATE settings SET value = '0' WHERE key = 'next_cleanup_at'`).run();
    await h.vault.alarm();
    expect(h.rows("id = ?", m.id)).toEqual([]);
    expect(Number((h.db.prepare(`SELECT value FROM settings WHERE key = 'next_cleanup_at'`).get() as any).value)).toBeGreaterThan(Date.now());
  });
});

describe("v4 migration on an existing vault", () => {
  it("trusts existing embeddings and queues rows that never got one", async () => {
    const old = createVault({ approvalMode: "auto" });
    const embedded = await old.vault.remember({ content: "Sam lives in Denver" });
    old.state.aiDown = true;
    const missing = await old.vault.remember({ content: "Sam's partner is Alex" });
    // Turn the database back into its pre-v4 shape.
    old.db.exec(`DROP TABLE jobs; ALTER TABLE memories DROP COLUMN embedded_hash;`);

    const h = createVault({ db: old.db });
    expect(h.db.prepare(`SELECT id, embedded_hash = content_hash AS current FROM memories ORDER BY id`).all())
      .toEqual(expect.arrayContaining([{ id: embedded.id, current: 1 }, { id: missing.id, current: null }]));
    expect(h.jobs().map((j) => j.memory_id)).toEqual([missing.id]);
    await h.vault.alarm();
    expect(h.vectors.has(missing.id as string)).toBe(true);
    expect(h.jobs()).toEqual([]);
  });

  it("v14 migration moves legacy index_jobs, area_jobs, and merge_jobs into unified jobs and drops old tables", () => {
    const old = createVault({ approvalMode: "auto" });
    old.db.exec(`
      DROP TABLE jobs;
      CREATE TABLE index_jobs (memory_id TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 1, reembed INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, last_error TEXT);
      CREATE TABLE area_jobs (memory_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, last_error TEXT);
      CREATE TABLE merge_jobs (memory_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, last_error TEXT);
      INSERT INTO index_jobs VALUES ('mem_i', 2, 1, 1, '2026-01-01T00:00:00Z', 'idx err');
      INSERT INTO area_jobs VALUES ('mem_a', 'ha', 2, '2026-01-02T00:00:00Z', 'area err');
      INSERT INTO merge_jobs VALUES ('mem_m', 'hm', 3, '2026-01-03T00:00:00Z', 'merge err');
    `);
    const h = createVault({ db: old.db });
    const tables = new Set((h.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name));
    expect(tables.has("jobs")).toBe(true);
    expect(tables.has("index_jobs")).toBe(false);
    expect(tables.has("area_jobs")).toBe(false);
    expect(tables.has("merge_jobs")).toBe(false);
    expect(h.jobs()).toEqual([{ memory_id: "mem_i", attempts: 1, last_error: "idx err" }]);
    expect(h.areaJobs()).toEqual([{ memory_id: "mem_a", attempts: 2, last_error: "area err" }]);
    expect(h.mergeJobs()).toEqual([{ memory_id: "mem_m", attempts: 3, last_error: "merge err" }]);
  });
});

describe("merging repeats in the background", () => {
  /** An auto-mode vault where `b` is saved as a close neighbour of `a` (cosine `sim`). */
  async function pair(a: string, b: string, opts: { sim?: number; typeB?: string; actorB?: string } = {}) {
    const h = createVault({ approvalMode: "auto" });
    h.embedAs(b, vectorNear(h.embeddingOf(a), opts.sim ?? 0.85));
    const ma = await h.vault.remember({ content: a, type: "fact" });
    const mb = await h.vault.remember({ content: b, type: opts.typeB ?? "fact", ...(opts.actorB ? { actor: opts.actorB, status: "active" } : {}) });
    return { h, a: ma.id as string, b: mb.id as string };
  }
  const status = (h: ReturnType<typeof createVault>, id: string) => h.rows("id = ?", id)[0]?.status;
  /** Merge-model answers: same fact, the fuller one keeps everything (or not), the written merge, the final check. */
  const answers = (o: { same?: string; check?: (replacement: string) => string; merged?: string }) => (p: string) =>
    p.startsWith("A personal memory vault sometimes") ? o.same ?? "Yes."
    : p.startsWith("A personal memory vault wants") ? (o.check ?? (() => "Nothing differs.\nNOTHING MISSING"))(p.split('Replacement: """')[1].split('"""')[0])
    : o.merged ?? "";

  it("keeps the fuller memory when it already holds everything", async () => {
    const { h, a, b } = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz, on Main Street in Denver");
    h.state.merge = answers({});
    await h.vault.alarm();
    expect([status(h, a), status(h, b)]).toEqual(["superseded", "active"]);
    expect(await h.vault.listMerges()).toMatchObject([{ kept: true, into: { id: b }, from: [{ id: a }] }]);
  });

  /** A final check that, like the real one, only passes text keeping both facts. */
  const keepsBoth = (r: string) => (r.includes("designer") && r.includes("2020") ? "NOTHING MISSING" : "- the other fact\nSOMETHING MISSING");

  it("writes one memory that replaces both, and undo brings both back", async () => {
    const { h, a, b } = await pair("Sam works at Acme as a designer", "Sam has been at Acme since 2020");
    h.state.merge = answers({ merged: '"Sam has worked at Acme as a designer since 2020."', check: keepsBoth });
    await h.vault.alarm();
    const merged = h.rows("status = 'active'");
    expect(merged.map((m) => m.content)).toEqual(["Sam has worked at Acme as a designer since 2020."]);
    expect([status(h, a), status(h, b)]).toEqual(["superseded", "superseded"]);
    expect(merged[0]).toMatchObject({ supersedes: a });
    expect(await h.vault.getMemory(merged[0].id)).toMatchObject({ source: `merged from ${a} and ${b}` });
    expect(h.vectors.has(merged[0].id)).toBe(true);

    const [m] = await h.vault.listMerges();
    expect(await h.vault.undoMerge(m.id)).toMatchObject({ ok: true, restored: 2 });
    expect([status(h, a), status(h, b)]).toEqual(["active", "active"]);
    expect(h.rows("id = ?", merged[0].id)).toEqual([]);
    expect(h.vectors.has(merged[0].id)).toBe(false);
    expect(await h.vault.undoMerge(m.id)).toMatchObject({ ok: false });
    // The pair was checked, so it is not merged again.
    await h.vault.remember({ content: "Sam works at Acme as a designer", type: "fact", supersedes: undefined });
    await h.vault.alarm();
    expect([status(h, a), status(h, b)]).toEqual(["active", "active"]);
  });

  it("undoing an import also removes what merging wrote from it, and brings back what it was merged with", async () => {
    const h = createVault({ approvalMode: "auto" });
    const text = "Sam has been at Acme since 2020";
    h.embedAs(text, vectorNear(h.embeddingOf("Sam works at Acme as a designer"), 0.85));
    const a = (await h.vault.remember({ content: "Sam works at Acme as a designer", type: "fact" })).id as string;
    const imp = await h.vault.bulkRemember({ items: [{ content: text, type: "fact" }] }) as { batch_id: string };
    const b = h.rows("content = ?", text)[0].id as string;
    h.state.merge = answers({ merged: '"Sam has worked at Acme as a designer since 2020."', check: keepsBoth });
    await h.vault.alarm();
    expect([status(h, a), status(h, b)]).toEqual(["superseded", "superseded"]);

    expect(await h.vault.undoBatch(imp.batch_id)).toMatchObject({ removed: 2, restored: 1 });
    expect(h.rows("1 = 1").map((m) => [m.id, m.status])).toEqual([[a, "active"]]);
  });

  it("keeps both when the model says they are different, or a merge loses a detail or fails the check", async () => {
    const no = await pair("Sam's garage node is at .166", "Sam's basement node is at .165");
    await no.h.vault.alarm(); // default answer: No
    expect([status(no.h, no.a), status(no.h, no.b)]).toEqual(["active", "active"]);

    const lossy = await pair("Sam works at Acme as a designer", "Sam has been at Acme since 2020");
    lossy.h.state.merge = answers({ merged: "Sam works at Acme as a designer.", check: keepsBoth });
    await lossy.h.vault.alarm();
    expect([status(lossy.h, lossy.a), status(lossy.h, lossy.b)]).toEqual(["active", "active"]);

    const failed = await pair("Sam works at Acme as a designer", "Sam has been at Acme since 2020");
    failed.h.state.merge = answers({ merged: "Sam has worked at Acme as a designer since 2020.", check: () => "- \"designer\" changed\nSOMETHING MISSING" });
    await failed.h.vault.alarm();
    expect([status(failed.h, failed.a), status(failed.h, failed.b)]).toEqual(["active", "active"]);
    expect(await failed.h.vault.listMerges()).toEqual([]);
  });

  it("never merges across types or memories the owner wrote or edited, and asks nothing for distant pairs", async () => {
    const types = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz on Main Street", { typeB: "note" });
    const owner = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz on Main Street", { actorB: "ui" });
    const far = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz on Main Street", { sim: 0.5 });
    const edited = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz on Main Street");
    await edited.h.vault.updateMemory(edited.b, { content: "Sam's dentist is Dr. Ortiz on Main St" });
    for (const t of [types, owner, far, edited]) {
      t.h.state.merge = answers({});
      await t.h.vault.alarm();
      expect(t.h.state.prompts.filter((p) => p.startsWith("A personal memory vault sometimes"))).toEqual([]);
      expect(t.h.rows("status = 'superseded'")).toEqual([]);
    }
  });

  it("never merges a pair Clef finds contradicting, even if the merge model says yes", async () => {
    const changed = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz, on Main Street in Denver");
    changed.h.state.merge = answers({});
    changed.h.state.clef = (_s, questions) => Object.fromEntries(Object.keys(questions).map((k) => [k, 0.97]));
    await changed.h.vault.alarm();
    expect([status(changed.h, changed.a), status(changed.h, changed.b)]).toEqual(["active", "active"]);
    expect(changed.h.db.prepare(`SELECT details FROM audit WHERE action = 'merge_refused'`).all()).toHaveLength(1);

    const agree = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz, on Main Street in Denver");
    agree.h.state.merge = answers({});
    agree.h.state.clef = (_s, questions) => Object.fromEntries(Object.keys(questions).map((k) => [k, 0.02]));
    await agree.h.vault.alarm();
    expect([status(agree.h, agree.a), status(agree.h, agree.b)]).toEqual(["superseded", "active"]);
  });

  it("retries when the model is down and waits for a memory's embedding", async () => {
    const { h, b } = await pair("Sam's dentist is Dr. Ortiz", "Sam's dentist is Dr. Ortiz on Main Street");
    h.state.merge = () => { throw new Error("merge model unavailable"); };
    await h.vault.alarm();
    expect(h.mergeJobs()).toEqual(expect.arrayContaining([expect.objectContaining({ memory_id: b, attempts: 1 })]));

    const late = createVault({ approvalMode: "auto" });
    late.state.aiDown = true;
    const m = await late.vault.remember({ content: "Sam's dentist is Dr. Ortiz", type: "fact" });
    late.state.aiDown = false;
    late.state.vectorizeDown = true; // the alarm can't index it yet
    await late.vault.alarm();
    expect(late.mergeJobs()).toEqual([expect.objectContaining({ memory_id: m.id, last_error: "waiting for its embedding or area" })]);
  });
});

describe("Clef judges agent recall", () => {
  const ui = { actor: "ui", status: "active" } as const;
  /** Clef answers: the probability that a memory helps, by a word in its text. */
  const judge = (h: ReturnType<typeof createVault>, byWord: Record<string, number>) => {
    h.state.clef = (state) => Object.fromEntries(Object.entries(state.memories as Record<string, string>)
      .map(([k, text]) => [k, Object.entries(byWord).find(([w]) => text.includes(w))?.[1] ?? 0.02]));
  };

  it("finds a memory search scores too low, and drops ones that don't help", async () => {
    const h = createVault();
    const mac = await h.vault.remember({ content: "Sam's computer is a MacBook with 48 GB of memory", ...ui });
    await h.vault.remember({ content: "Sam's router is in the hallway", ...ui });
    judge(h, { MacBook: 0.98 });
    const res = await h.vault.recall({ query: "What laptop do I use?", complete: true });
    expect(res).toMatchObject({ judged: true });
    expect(res.results[0]).toMatchObject({ id: mac.id, relevance: 0.98, score: 0.98 });
    // Only the MacBook is a match; the router comes back only with the rest of general, unscored.
    expect(res.results.filter((r) => "score" in r).map((r) => r.id)).toEqual([mac.id]);
  });

  it("returns no matches when nothing helps (general preferences still load)", async () => {
    const h = createVault();
    await h.vault.remember({ content: "Sam's router is in the hallway", ...ui });
    const pref = await h.vault.remember({ content: "Sam prefers short answers", type: "preference", ...ui });
    judge(h, {});
    const res = await h.vault.recall({ query: "router hallway", complete: true });
    expect(res.results.filter((r) => "score" in r)).toEqual([]);
    expect(res.results.map((r) => r.id)).toContain(pref.id);
  });

  it("falls back to scoring when Clef is unavailable, and dashboard search never asks it", async () => {
    const h = createVault();
    const m = await h.vault.remember({ content: "Sam's router is in the hallway", ...ui });
    const res = await h.vault.recall({ query: "router hallway", complete: true });
    expect(res).not.toHaveProperty("judged");
    expect(res.results[0].id).toBe(m.id);
    judge(h, { router: 0.9 });
    const calls = h.state.clefCalls;
    await h.vault.recall({ query: "router hallway" });
    expect(h.state.clefCalls).toBe(calls);
  });
});

describe("Clef checks import conflicts", () => {
  async function similarImport(conflict: number | null) {
    const h = createVault({ approvalMode: "auto" });
    const oldText = "Sam's internet is 1 Gbps fiber", newText = "Sam's internet is 2 Gbps fiber";
    h.embedAs(newText, vectorNear(h.embeddingOf(oldText), 0.85));
    await h.vault.remember({ content: oldText });
    if (conflict !== null) h.state.clef = (_state, questions) => Object.fromEntries(Object.keys(questions).map((k) => [k, conflict]));
    return h.vault.bulkRemember({ items: [newText] });
  }

  it("flags a similar item only when Clef finds a contradiction", async () => {
    expect(await similarImport(0.97)).toMatchObject({ possible_conflicts: 1 });
    expect(await similarImport(0.02)).toMatchObject({ possible_conflicts: 0, active: 1 });
    // Without Clef, similar items stay flagged.
    expect(await similarImport(null)).toMatchObject({ possible_conflicts: 1 });
  });
});

describe("v9 migration: stemmed keyword search", () => {
  it("rebuilds an unstemmed index so other word forms match", async () => {
    const old = createVault({ approvalMode: "auto" });
    const m = await old.vault.remember({ content: "Sam lives in Denver with Robin" });
    // Turn the keyword index back into its pre-v9 shape (no stemming).
    old.db.exec(`DROP TRIGGER memories_ai; DROP TRIGGER memories_ad; DROP TRIGGER memories_au; DROP TABLE memories_fts;
      CREATE VIRTUAL TABLE memories_fts USING fts5(content, area_terms, content='memories', content_rowid='rowid');
      INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');`);
    old.state.aiDown = true;
    expect((await old.vault.recall({ query: "live" })).results).toEqual([]);

    const h = createVault({ db: old.db });
    h.state.aiDown = true;
    expect(await h.vault.recall({ query: "live" })).toMatchObject({ mode: "keyword-only", results: [{ id: m.id }] });
    // New writes are indexed stemmed too.
    const n = await h.vault.remember({ content: "Sam's parents visited in June" });
    expect((await h.vault.recall({ query: "parent visit" })).results.map((r) => r.id)).toEqual([n.id]);
  });
});

describe("full backup and restore (review #5)", () => {
  /** A vault with history in it: replacements, an import that replaced something, a forget, a rejection, guide versions. */
  async function richVault() {
    const h = createVault({ approvalMode: "review" });
    const oldDentist = "Sam's dentist is Dr. Ortiz";
    const newDentist = "Sam switched dentists to Dr. Patel";
    h.embedAs(newDentist, vectorNear(h.embeddingOf(oldDentist), 0.85));
    const a = await h.vault.remember({ content: oldDentist, actor: "ui", status: "active" });
    const imp = await h.vault.bulkRemember({ items: [{ content: newDentist, source_date: "2026-09-01" }, "Sam drinks oolong"] });
    const b = h.rows("content = ?", newDentist)[0];
    await h.vault.approve(b.id, "ui", { supersedeSimilar: true });
    const x = await h.vault.remember({ content: "Sam's locker code is in 1Password" });
    await h.vault.reject(x.id as string);
    const gone = await h.vault.remember({ content: "Sam's ex lives on Elm St", actor: "ui", status: "active" });
    await h.vault.forget({ id: gone.id as string });
    await h.vault.updateOperatingGuide("# Custom guide\nBe brief.");
    await h.vault.setRetention({ superseded_days: 90 });
    await h.vault.setApprovalMode("auto");
    return { h, aId: a.id as string, bId: b.id as string, batchId: (imp as { batch_id: string }).batch_id, rejectedText: "Sam's locker code is in 1Password", forgottenText: "Sam's ex lives on Elm St" };
  }
  const dump = (h: ReturnType<typeof createVault>) => ({
    memories: h.db.prepare(`SELECT id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to FROM memories ORDER BY id`).all(),
    exclusions: h.db.prepare(`SELECT id, pattern_hash, description, created_at FROM exclusions ORDER BY id`).all(),
    batches: h.db.prepare(`SELECT * FROM batches ORDER BY id`).all(),
    guide: h.db.prepare(`SELECT content, version, updated_at FROM operating_guide`).all(),
    guide_history: h.db.prepare(`SELECT version, content, updated_at, actor FROM guide_history ORDER BY id`).all(),
    settings: h.db.prepare(`SELECT key, value FROM settings WHERE key != 'next_cleanup_at' ORDER BY key`).all(),
  });

  it("round-trips every table, keeps ids and lifecycle, and rebuilds the index without re-embedding", async () => {
    const src = await richVault();
    const file = JSON.parse(JSON.stringify(await src.h.vault.backup()));
    const auditBefore = (src.h.db.prepare(`SELECT COUNT(*) AS n FROM audit`).get() as any).n;

    const dst = createVault();
    const res = await dst.vault.restore(file);
    expect(res).toMatchObject({ ok: true, replaced: 0, reembed: 0 });
    expect(dump(dst)).toEqual(dump(src.h));
    expect((dst.db.prepare(`SELECT COUNT(*) AS n FROM audit`).get() as any).n).toBe(auditBefore + 1);

    const calls = dst.state.aiCalls;
    await dst.vault.alarm();
    expect(dst.state.aiCalls).toBe(calls);
    const live = dst.rows("status != 'rejected'").map((r) => r.id).sort();
    expect([...dst.vectors.keys()].sort()).toEqual(live);

    // The restored vault behaves like the original.
    expect((await dst.vault.remember({ content: src.forgottenText })).status).toBe("excluded");
    expect((await dst.vault.undoBatch(src.batchId)).restored).toBe(1);
    expect(dst.rows("id = ?", src.aId)[0].status).toBe("active");
  });

  it("refuses to restore over a vault with memories unless told to replace it", async () => {
    const src = await richVault();
    const file = JSON.parse(JSON.stringify(await src.h.vault.backup()));
    const dst = createVault({ approvalMode: "auto" });
    const mine = await dst.vault.remember({ content: "something only in the target vault" });

    expect(await dst.vault.restore(file)).toMatchObject({ ok: false, not_empty: true });
    expect(dst.rows("id = ?", mine.id)).toHaveLength(1);

    expect(await dst.vault.restore(file, { replace: true })).toMatchObject({ ok: true, replaced: 1 });
    expect(dst.rows("id = ?", mine.id)).toEqual([]);
    expect(dump(dst)).toEqual(dump(src.h));
    await dst.vault.alarm();
    expect(dst.vectors.has(mine.id as string)).toBe(false);
  });

  it("re-embeds memories whose embedding is missing, for other content, or from another model", async () => {
    const src = await richVault();
    const file = JSON.parse(JSON.stringify(await src.h.vault.backup()));
    const live = file.memories.filter((m: any) => m.status !== "rejected");
    live[0].content += " (edited by hand)";
    live[1].embedding = null;

    const dst = createVault();
    expect(await dst.vault.restore(file)).toMatchObject({ ok: true, reembed: 2 });
    expect(dst.rows("id = ?", live[0].id)[0].content).toMatch(/edited by hand/);

    const other = createVault();
    expect(await other.vault.restore({ ...JSON.parse(JSON.stringify(await src.h.vault.backup())), embed_model: "@cf/other/model" }))
      .toMatchObject({ ok: true, reembed: live.length });
  });

  it("backs up without embeddings on request, and that still restores", async () => {
    const src = await richVault();
    const file = JSON.parse(JSON.stringify(await src.h.vault.backup({ embeddings: false })));
    expect(file.memories.every((m: any) => m.embedding === null)).toBe(true);
    const dst = createVault();
    expect(await dst.vault.restore(file)).toMatchObject({ ok: true });
    await dst.vault.alarm();
    expect(dst.vectors.size).toBe(dst.rows("status != 'rejected'").length);
  });

  it("rejects malformed backups and rolls back a restore that fails part-way", async () => {
    const src = await richVault();
    const good = JSON.parse(JSON.stringify(await src.h.vault.backup()));
    const dst = createVault({ approvalMode: "auto" });

    expect(await dst.vault.restore({ format: "something-else" })).toMatchObject({ ok: false });
    expect(await dst.vault.restore({ ...good, version: 99 })).toMatchObject({ ok: false, error: expect.stringMatching(/version 99/) });
    expect(await dst.vault.restore({ ...good, memories: [{ ...good.memories[0], status: "deleted" }] })).toMatchObject({ ok: false, error: "memories[0] is malformed" });
    expect(await dst.vault.restore({ ...good, memories: [good.memories[0], good.memories[0]] })).toMatchObject({ ok: false, error: expect.stringMatching(/duplicate memory id/) });
    expect(await dst.vault.restore({ ...good, memories: [{ ...good.memories[0], id: "x');alert(1);('" }] })).toMatchObject({ ok: false, error: "memories[0] is malformed" });
    const area = { name: "x');alert(1);('", aliases: [], description: "", created_by: "owner", created_at: good.exported_at };
    expect(await dst.vault.restore({ ...good, areas: [area] })).toMatchObject({ ok: false, error: "areas[0] is malformed" });
    expect(await dst.vault.restore({ ...good, settings: { ...good.settings, blocked_areas: JSON.stringify(["x');alert(1);('"]) } }))
      .toMatchObject({ ok: false, error: "settings.blocked_areas is malformed" });

    const mine = await dst.vault.remember({ content: "kept when a restore fails" });
    const before = dump(dst);
    const broken = { ...good, exclusions: [...good.exclusions, good.exclusions[0]] }; // primary-key clash mid-transaction
    expect(await dst.vault.restore(broken, { replace: true })).toMatchObject({ ok: false, error: expect.stringMatching(/nothing was changed/) });
    expect(dump(dst)).toEqual(before);
    expect(dst.rows("id = ?", mine.id)).toHaveLength(1);
  });
});

describe("import limits (review #12)", () => {
  it("refuses more than the item limit, from items or from split text, and stores nothing", async () => {
    const h = createVault({ approvalMode: "auto" });
    const many = Array.from({ length: MAX_IMPORT_ITEMS + 1 }, (_, i) => `Sam fact number ${i}`);
    expect(await h.vault.bulkRemember({ items: many.map((content) => ({ content })) })).toMatchObject({ ok: false, error: expect.stringContaining("too many items") });
    expect(await h.vault.bulkRemember({ text: many.join("\n---\n") })).toMatchObject({ ok: false, error: expect.stringContaining("too many items") });
    expect(h.rows()).toHaveLength(0);
  });

  it("refuses text over the character limit", async () => {
    const h = createVault({ approvalMode: "auto" });
    expect(await h.vault.bulkRemember({ text: "x".repeat(MAX_IMPORT_TEXT + 1) })).toMatchObject({ ok: false, error: expect.stringContaining("text too long") });
  });

  it("accepts an import at the item limit", async () => {
    const h = createVault({ approvalMode: "auto" });
    const items = Array.from({ length: MAX_IMPORT_ITEMS }, (_, i) => ({ content: `Sam fact number ${i}` }));
    expect(await h.vault.bulkRemember({ items })).toMatchObject({ ok: true });
  });
});

describe("time limits on Workers AI and Vectorize (review #13)", () => {
  afterEach(() => { vi.useRealTimers(); });
  /** Let real async work (hashing) run until `ready()`, then jump the fake clock past the time limit. */
  async function expire(ready: () => boolean, ms: number) {
    while (!ready()) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(ms);
  }

  it("recall falls back to keyword search when embedding hangs", async () => {
    const h = createVault({ approvalMode: "auto" });
    await h.vault.remember({ content: "Sam's favourite tea is genmaicha" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.state.aiHang = true;
    const calls = h.state.aiCalls;
    const p = h.vault.recall({ query: "genmaicha" });
    await expire(() => h.state.aiCalls > calls, AI_TIMEOUT_MS);
    expect(await p).toMatchObject({ mode: "keyword-only", results: [expect.objectContaining({ content: "Sam's favourite tea is genmaicha" })] });
  });

  it("recall still answers when a Vectorize query hangs", async () => {
    const h = createVault({ approvalMode: "auto" });
    await h.vault.remember({ content: "Sam's favourite tea is genmaicha" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.state.vectorizeHang = true;
    const p = h.vault.recall({ query: "genmaicha" });
    await vi.advanceTimersByTimeAsync(VECTORIZE_TIMEOUT_MS);
    expect(await p).toMatchObject({ mode: "keyword-only", results: [expect.objectContaining({ content: "Sam's favourite tea is genmaicha" })] });
  });

  it("a hung embedding during a save leaves the memory queued for indexing", async () => {
    const h = createVault({ approvalMode: "auto" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.state.aiHang = true;
    const p = h.vault.remember({ content: "Sam's partner is Alex" });
    await expire(() => h.state.aiCalls > 0, AI_TIMEOUT_MS);
    expect(await p).toMatchObject({ ok: true, status: "active" });
    expect(h.jobs()).toEqual([expect.objectContaining({ attempts: 1, last_error: "embedding unavailable" })]);
  });
});

describe("newer default guide notice", () => {
  it("is off for a vault on the shipped default, on for an older saved guide, and off again after a dashboard save", async () => {
    const h = createVault();
    expect(await h.vault.newerDefaultGuide()).toBe(false);

    // A vault whose guide was saved before the code shipped a new default.
    h.db.prepare(`UPDATE operating_guide SET content = ?`).run("# Older default guide");
    expect(await h.vault.newerDefaultGuide()).toBe(true);

    // The owner reviews it and saves their own wording: the current default counts as seen.
    await h.vault.updateOperatingGuide("# My own guide", "ui");
    expect(await h.vault.newerDefaultGuide()).toBe(false);

    // A later deploy ships yet another default.
    h.db.prepare(`UPDATE settings SET value = 'hash-of-an-older-default' WHERE key = 'guide_default_seen'`).run();
    expect(await h.vault.newerDefaultGuide()).toBe(true);
  });
});

describe("write-time quality check", () => {
  const reject = "VERDICT: reject\nREASON: It is mainly a log of work just done";

  it("turns away what the check rejects, with the reason, and stores nothing", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.quality = () => reject;
    const res = await h.vault.remember({ content: "Ran the tests: all 120 pass.", actor: "mcp:Claude" });
    expect(res).toMatchObject({
      ok: false, status: "not_stored", reason: "It is mainly a log of work just done",
      error: expect.stringMatching(/^Not stored: It is mainly a log of work just done\. Save the lasting part.*If Sam explicitly asked/),
    });
    expect(h.rows()).toEqual([]);
  });

  it("stores what the check keeps", async () => {
    const h = createVault({ approvalMode: "auto" });
    const res = await h.vault.remember({ content: "Sam prefers short answers in chat.", actor: "mcp:Claude" });
    expect(res).toMatchObject({ ok: true, status: "active" });
    expect(h.state.qualityCalls).toBe(1);
    expect(h.state.prompts).toEqual([]); // the check doesn't count as an area or merge prompt
  });

  it("skips the check for the owner, for memories the owner asked for, and for wording already stored", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.quality = () => reject;
    expect(await h.vault.remember({ content: "Deployed version 5e1f2a7c.", actor: "ui" })).toMatchObject({ ok: true });
    expect(await h.vault.remember({ content: "Committed 4f2a91c.", actor: "mcp:Claude", owner_requested: true })).toMatchObject({ ok: true });
    expect(await h.vault.remember({ content: "Deployed version 5e1f2a7c.", actor: "mcp:Claude" })).toMatchObject({ ok: true, duplicate: true });
    expect(h.state.qualityCalls).toBe(0);
  });

  it("turns away a memory that opens with a pronoun and names no one, without asking the model", async () => {
    const h = createVault({ approvalMode: "auto" });
    const res = await h.vault.remember({ content: "He prefers dark mode in every editor.", actor: "mcp:Claude" });
    expect(res).toMatchObject({ ok: false, status: "not_stored" });
    expect(h.state.qualityCalls).toBe(0);
    expect(await h.vault.remember({ content: "He is Sam's brother Theo.", actor: "mcp:Claude" })).toMatchObject({ ok: true });
  });

  it("stores the memory as written when the check is down or its answer is unusable", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.qualityDown = true;
    expect(await h.vault.remember({ content: "Sam's sister lives in Lisbon.", actor: "mcp:Claude" })).toMatchObject({ ok: true });
    h.state.qualityDown = false;
    h.state.quality = () => "I think this memory is fine.";
    expect(await h.vault.remember({ content: "Sam takes the 7:40 train.", actor: "mcp:Claude" })).toMatchObject({ ok: true });
    h.state.quality = () => "VERDICT: reject"; // no reason to pass on
    expect(await h.vault.remember({ content: "Sam's cat is named Miso.", actor: "mcp:Claude" })).toMatchObject({ ok: true });
  });
});

describe("v11 migration: repeated (via App) suffixes", () => {
  it("cuts a repeated suffix to one and leaves different apps alone", async () => {
    const old = createVault({ approvalMode: "auto" });
    const a = await old.vault.remember({ content: "Sam uses Vim.", source: "claude-code: repo x (via Claude Code) (via Claude Code)", actor: "ui" });
    const b = await old.vault.remember({ content: "Sam uses Zsh.", source: "Hermes memory (via Hermes Agent) (via Claude Code)", actor: "ui" });
    const h = createVault({ db: old.db });
    expect(await h.vault.getMemory(a.id as string)).toMatchObject({ source: "claude-code: repo x (via Claude Code)" });
    expect(await h.vault.getMemory(b.id as string)).toMatchObject({ source: "Hermes memory (via Hermes Agent) (via Claude Code)" });
  });
});

describe("living area summaries", () => {
  it("generates a summary in the background for large areas, returns it on over-budget recall, and preserves it in backup/restore", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.summary = () => "- Router runs pfSense on VLAN 10\n- Wi-Fi uses UniFi APs";
    // Create 22 memories in home-network so it exceeds AREA_ALL_MAX_MEMORIES (20).
    for (let i = 0; i < 22; i++) {
      await h.vault.remember({ content: `Home network detail #${i}: VLAN ${i + 10} routes switch traffic on subnet 10.0.${i}.0/24.`, type: "fact", source: "cursor: repo home-network", actor: "ui" });
    }
    // Drain area_jobs if any, then run alarm to generate the summary.
    await h.vault.alarm();
    const areas = await h.vault.listAreas();
    const hn = areas.find((a) => a.name === "home-network");
    expect(hn?.summary).toContain("Router runs pfSense");
    expect(hn?.summary_dirty).toBe(false);

    // Over-budget recall returns area_summary alongside search hits.
    const r = await h.vault.recall({ query: "VLAN switch traffic", area: "home-network", complete: true }) as {
      complete?: string[]; area_summary?: { area: string; summary: string; updated_at: string | null };
    };
    expect(r.complete).not.toContain("home-network");
    expect(r.area_summary).toMatchObject({ area: "home-network", summary: "- Router runs pfSense on VLAN 10\n- Wi-Fi uses UniFi APs" });

    // On-demand refresh updates the summary.
    h.state.summary = () => "- Updated network summary";
    const ref = await h.vault.refreshAreaSummary("home-network");
    expect(ref).toMatchObject({ ok: true, summary: "- Updated network summary" });

    // Backup & restore preserves the summary.
    const bak = await h.vault.backup();
    const h2 = createVault();
    expect(await h2.vault.restore(bak)).toMatchObject({ ok: true });
    expect((await h2.vault.listAreas()).find((a) => a.name === "home-network")?.summary).toBe("- Updated network summary");
  });
});

describe("stale project memories, conflict resolution, history chain, and exclusion removal", () => {
  it("lists stale project memories and touchMemory marks them current without re-embedding", async () => {
    const h = createVault({ approvalMode: "auto" });
    const p = await h.vault.remember({ content: "Project Apollo is in beta testing.", type: "project", actor: "ui" });
    const f = await h.vault.remember({ content: "Sam drinks pour-over coffee.", type: "fact", actor: "ui" });
    const oldTs = "2024-01-01T00:00:00.000Z";
    h.db.prepare(`UPDATE memories SET updated_at = ? WHERE id IN (?, ?)`).run(oldTs, p.id, f.id);

    expect((await h.vault.listMemories({ stale: true })).memories.map((m) => m.id)).toEqual([p.id]);
    expect((await h.vault.getSettings()).stale_projects).toBe(1);

    const aiBefore = h.state.aiCalls;
    expect(await h.vault.touchMemory(p.id as string)).toMatchObject({ ok: true });
    expect(h.state.aiCalls).toBe(aiBefore);
    expect((await h.vault.listMemories({ stale: true })).memories).toHaveLength(0);
    expect((await h.vault.getSettings()).stale_projects).toBe(0);
  });

  it("resolves active conflicts via keep_this, keep_other, and dismiss", async () => {
    const h = createVault({ approvalMode: "auto" });
    const a = await h.vault.remember({ content: "ISP speed is 1 Gbps.", type: "fact", actor: "ui" });
    const b = await h.vault.remember({ content: "ISP speed is 2 Gbps.", type: "fact", actor: "ui" });
    h.db.prepare(`UPDATE memories SET similar_to = ? WHERE id = ?`).run(a.id, b.id);

    expect((await h.vault.listMemories({ conflicts: true })).memories.map((m) => m.id)).toEqual([b.id]);
    expect((await h.vault.getSettings()).conflicts).toBe(1);

    // Dismiss clears the flag without superseding either.
    expect(await h.vault.resolveConflict(b.id as string, "dismiss")).toMatchObject({ ok: true, action: "dismiss" });
    expect((await h.vault.listMemories({ conflicts: true })).memories).toHaveLength(0);

    // Re-flag and keep_this: supersedes a.
    h.db.prepare(`UPDATE memories SET similar_to = ? WHERE id = ?`).run(a.id, b.id);
    expect(await h.vault.resolveConflict(b.id as string, "keep_this")).toMatchObject({ ok: true, kept: b.id, superseded: a.id });
    expect((await h.vault.getMemory(a.id as string))?.status).toBe("superseded");
    expect((await h.vault.getMemory(b.id as string))?.status).toBe("active");

    // Create another conflict and keep_other: supersedes the newer one.
    const c = await h.vault.remember({ content: "ISP speed is 500 Mbps.", type: "fact", actor: "ui" });
    h.db.prepare(`UPDATE memories SET similar_to = ? WHERE id = ?`).run(b.id, c.id);
    expect(await h.vault.resolveConflict(c.id as string, "keep_other")).toMatchObject({ ok: true, kept: b.id, superseded: c.id });
    expect((await h.vault.getMemory(c.id as string))?.status).toBe("superseded");
  });

  it("walks replacement chains in getHistory and allows deleting exclusions", async () => {
    const h = createVault({ approvalMode: "auto" });
    const v1 = await h.vault.remember({ content: "App uses SQLite v1.", type: "decision", actor: "ui" });
    const v2 = await h.vault.remember({ content: "App uses SQLite v2.", type: "decision", supersedes: v1.id as string, actor: "ui" });
    const v3 = await h.vault.remember({ content: "App uses SQLite v3.", type: "decision", supersedes: v2.id as string, actor: "ui" });

    const hist = await h.vault.getHistory(v2.id as string);
    expect(hist.ok).toBe(true);
    expect((hist as { chain: { id: string }[] }).chain.map((m) => m.id)).toEqual([v1.id, v2.id, v3.id]);

    // Forget + delete exclusion allows re-saving.
    const f = await h.vault.remember({ content: "Temporary secret-free test fact.", type: "fact", actor: "ui" });
    await h.vault.forget({ id: f.id as string, actor: "ui" });
    const excls = await h.vault.listExclusions() as { id: string }[];
    expect(excls).toHaveLength(1);
    expect(await h.vault.remember({ content: "Temporary secret-free test fact.", type: "fact", actor: "ui" })).toMatchObject({ ok: false });

    expect(await h.vault.deleteExclusion(excls[0].id)).toMatchObject({ ok: true });
    expect(await h.vault.remember({ content: "Temporary secret-free test fact.", type: "fact", actor: "ui" })).toMatchObject({ ok: true });
  });

  it("area-scoped second search pass finds in-area keyword matches even when >20 other memories match globally", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.aiDown = true; // keyword-only mode
    for (let i = 0; i < 25; i++) {
      await h.vault.remember({ content: `Deploy pipeline deploy deploy check #${i} in other repo.`, type: "note", source: "cursor: repo other-app", actor: "ui" });
    }
    for (let i = 0; i < 3; i++) {
      await h.vault.remember({ content: `Frank memory item ${i} about workers.`, type: "note", source: "cursor: repo frank-memory", actor: "ui" });
    }
    const target = await h.vault.remember({ content: "Frank memory deploy uses wrangler.", type: "note", source: "cursor: repo frank-memory", actor: "ui" });
    const r = await h.vault.recall({ query: "deploy", area: "frank-memory" });
    expect(r.results.some((m) => m.id === target.id)).toBe(true);
  });
});

describe("outcome feedback, evergreen staleness, avoid type, doctor, and recall explain", () => {
  it("tracks harmful/helpful outcomes, demotes flagged memories, and refreshes project staleness on helpful", async () => {
    const h = createVault({ approvalMode: "auto" });
    const good = await h.vault.remember({ content: "Deploy target uses Cloudflare Workers prod.", type: "fact", actor: "ui" });
    const bad = await h.vault.remember({ content: "Deploy target uses Cloudflare Workers staging.", type: "fact", actor: "ui" });

    // Flag bad as harmful
    const r = await h.vault.reportOutcome(bad.id as string, "harmful", { reason: "Staging was removed", actor: "mcp:Claude" });
    expect(r).toMatchObject({ ok: true, harmful_count: 1, flagged_reason: "Staging was removed" });
    expect((await h.vault.listMemories({ flagged: true })).memories.map((m) => m.id)).toEqual([bad.id]);
    expect((await h.vault.getSettings()).flagged).toBe(1);

    // Recall demotes the flagged memory below the unflagged one
    const rec = await h.vault.recall({ query: "Cloudflare Workers deploy target", explain: true });
    expect(rec.results[0].id).toBe(good.id);
    const badHit = rec.results.find((m) => m.id === bad.id) as { harmful_penalty?: number; why?: { harmful_penalty?: number } } | undefined;
    expect(badHit?.harmful_penalty).toBeGreaterThan(0);
    expect(badHit?.why?.harmful_penalty).toBeGreaterThan(0);

    // Owner dismisses flag
    expect(await h.vault.reportOutcome(bad.id as string, "clear", { actor: "ui" })).toMatchObject({ ok: true, harmful_count: 0 });
    expect((await h.vault.listMemories({ flagged: true })).memories).toHaveLength(0);

    // Helpful outcome refreshes stale project memory
    const proj = await h.vault.remember({ content: "Migration project is in phase 2.", type: "project", actor: "ui" });
    h.db.prepare(`UPDATE memories SET updated_at = '2025-01-01T00:00:00.000Z' WHERE id = ?`).run(proj.id);
    expect((await h.vault.listMemories({ stale: true })).memories.map((m) => m.id)).toEqual([proj.id]);
    await h.vault.reportOutcome(proj.id as string, "helpful", { actor: "mcp:Claude" });
    expect((await h.vault.listMemories({ stale: true })).memories).toHaveLength(0);
  });

  it("supports evergreen project memories and configurable project_stale_days", async () => {
    const h = createVault({ approvalMode: "auto" });
    const p1 = await h.vault.remember({ content: "NAS runs TrueNAS on 4 bays.", type: "project", actor: "ui" });
    const p2 = await h.vault.remember({ content: "NAS backup script is halfway written.", type: "project", actor: "ui" });
    h.db.prepare(`UPDATE memories SET updated_at = '2025-01-01T00:00:00.000Z'`).run();

    expect((await h.vault.listMemories({ stale: true })).total).toBe(2);
    await h.vault.setEvergreen(p1.id as string, true, "ui");
    expect((await h.vault.listMemories({ stale: true })).memories.map((m) => m.id)).toEqual([p2.id]);

    // Disabling staleness (0) clears stale list
    expect(await h.vault.setProjectStaleDays(0, "ui")).toMatchObject({ ok: true, project_stale_days: 0 });
    expect((await h.vault.listMemories({ stale: true })).total).toBe(0);
    expect((await h.vault.getSettings()).stale_projects).toBe(0);
  });

  it("stores 'avoid' anti-patterns and includes them in large-area recall fallback + explain output", async () => {
    const h = createVault({ approvalMode: "auto" });
    for (let i = 0; i < 22; i++) {
      await h.vault.remember({ content: `Rocket note ${i} about propulsion tuning.`, type: "note", area: "rocket", actor: "ui" });
    }
    const avoid = await h.vault.remember({ content: "Never run rocket tests without cooling enabled.", type: "avoid", area: "rocket", actor: "ui" });
    expect(avoid).toMatchObject({ ok: true });

    const r = await h.vault.recall({ query: "rocket launch checklist", area: "rocket", complete: true, explain: true });
    expect(r.results.some((m) => m.id === avoid.id)).toBe(true);
    expect((r as { total_est_tokens?: number }).total_est_tokens).toBeGreaterThan(0);
    const avoidRow = r.results.find((m) => m.id === avoid.id) as { why?: { bucket: string; est_tokens: number } };
    expect(avoidRow.why?.est_tokens).toBeGreaterThan(0);
  });

  it("doctor detects embedding drift and failing jobs, and repairDoctor queues fixes", async () => {
    const h = createVault({ approvalMode: "auto" });
    const m = await h.vault.remember({ content: "Doctor health test memory.", type: "fact", actor: "ui" });
    // Simulate embedding drift + failing job
    h.db.prepare(`UPDATE memories SET embedded_hash = 'stale-hash' WHERE id = ?`).run(m.id);
    h.db.prepare(`INSERT OR REPLACE INTO jobs(kind, target_id, seq, reembed, attempts, next_at, last_error) VALUES ('index', ?, 1, 0, 3, '2026-01-01T00:00:00Z', 'boom')`).run(m.id);

    const before = await h.vault.doctor();
    expect(before.ok).toBe(false);
    expect(before.embedding_drift).toBe(1);
    expect(before.index.failing).toBe(1);

    expect(await h.vault.repairDoctor("retry_jobs", "ui")).toMatchObject({ ok: true, action: "retry_jobs", reset: { index: 1 } });
    expect(await h.vault.repairDoctor("reembed_missing", "ui")).toMatchObject({ ok: true, action: "reembed_missing", queued: 1 });
  });

  it("preserves outcome counts, evergreen, avoid type, and project_stale_days across backup & restore", async () => {
    const h = createVault({ approvalMode: "auto" });
    const a = await h.vault.remember({ content: "Never force-push main.", type: "avoid", actor: "ui" });
    const p = await h.vault.remember({ content: "Core architecture is Cloudflare Workers.", type: "project", actor: "ui" });
    await h.vault.reportOutcome(a.id as string, "helpful", { actor: "mcp:Claude" });
    await h.vault.reportOutcome(p.id as string, "harmful", { reason: "Needs check", actor: "mcp:Claude" });
    await h.vault.setEvergreen(p.id as string, true, "ui");
    await h.vault.setProjectStaleDays(90, "ui");

    const snap = await h.vault.backup();
    const h2 = createVault({ approvalMode: "auto" });
    const res = await h2.vault.restore(snap);
    expect(res).toMatchObject({ ok: true });

    const a2 = await h2.vault.getMemory(a.id as string);
    const p2 = await h2.vault.getMemory(p.id as string);
    expect(a2).toMatchObject({ type: "avoid", helpful_count: 1, harmful_count: 0, evergreen: 0 });
    expect(p2).toMatchObject({ type: "project", harmful_count: 1, flagged_reason: "Needs check", evergreen: 1 });
    expect((await h2.vault.getSettings()).project_stale_days).toBe(90);
  });
});

describe("lightweight cross-area entity tags", () => {
  it("extracts tags in background, filters by tag, and cleans up memory_tags on delete", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.tag = (p) => (p.includes("Mac Mini") ? '["Mac Mini", "Tailscale", "project"]' : "[]");
    const m = await h.vault.remember({ content: "Sam runs Tailscale exit node on the Mac Mini", type: "fact", actor: "ui" });
    expect(h.tagJobs().map((j) => j.memory_id)).toContain(m.id);

    // First alarm clears area job; next alarm runs tag job (tagging waits until area labeling settles)
    h.makeAreaJobsDue();
    await h.vault.alarm();
    h.makeTagJobsDue();
    await h.vault.alarm();
    expect(h.tagJobs()).toEqual([]);

    const saved = await h.vault.getMemory(m.id as string);
    expect(saved?.tags).toEqual(["mac-mini", "tailscale"]);
    expect((await h.vault.listMemories({ tag: "Mac Mini" })).memories.map((x) => x.id)).toEqual([m.id]);

    await h.vault.deleteMemory(m.id as string, "ui");
    expect(h.db.prepare(`SELECT * FROM memory_tags WHERE memory_id = ?`).all(m.id as string)).toEqual([]);
  });

  it("pulls cross-area 1-hop tag-linked memories into Clef judging pool during recall", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.tag = (p) => (p.includes("basement box") ? '["mac-mini"]' : "[]");

    // Two memories in different areas that share the entity tag "mac-mini"
    const inProj = await h.vault.remember({ content: "frank-memory backup script syncs to the basement box nightly", area: "frank-memory", actor: "ui" });
    const inHome = await h.vault.remember({ content: "Tailscale exit node runs on the basement box", area: "home-network", actor: "ui" });
    // Force an unrelated embedding on the home-network memory so semantic search won't hit it for a frank-memory query
    h.makeTagJobsDue();
    await h.vault.alarm();

    const judgedContents: string[] = [];
    h.state.clef = (state) => {
      const out: Record<string, number> = {};
      for (const [k, text] of Object.entries<string>(state.memories)) {
        judgedContents.push(text);
        out[k] = text.includes("basement box") ? 0.92 : 0.05;
      }
      return out;
    };

    // Query names frank-memory (not Tailscale/exit node); inProj matches by keyword, and 1-hop tag "mac-mini" pulls inHome into Clef
    const res = await h.vault.recall({ query: "frank-memory backup script", complete: true, explain: true });
    expect(judgedContents).toContain("Tailscale exit node runs on the basement box");
    const homeHit = res.results.find((r) => r.id === inHome.id) as any;
    expect(homeHit).toBeDefined();
    expect(homeHit.matched).toContain("tag");
    expect(res.results.find((r) => r.id === inProj.id)).toBeDefined();
  });

  it("preserves tags across backup & restore and accepts older backups without tags", async () => {
    const h = createVault({ approvalMode: "auto" });
    h.state.tag = () => '["mac-mini", "tailscale"]';
    const m = await h.vault.remember({ content: "Mac Mini runs Tailscale.", actor: "ui" });
    h.makeAreaJobsDue();
    await h.vault.alarm();
    h.makeTagJobsDue();
    await h.vault.alarm();

    const snap = await h.vault.backup();
    expect(snap.memories.find((x) => x.id === m.id)?.tags).toEqual(["mac-mini", "tailscale"]);

    // Restore with tags intact
    const h2 = createVault({ approvalMode: "auto" });
    expect((await h2.vault.restore(snap)).ok).toBe(true);
    expect((await h2.vault.getMemory(m.id as string))?.tags).toEqual(["mac-mini", "tailscale"]);
    expect((await h2.vault.listMemories({ tag: "tailscale" })).memories.map((x) => x.id)).toEqual([m.id]);

    // Older v1 backup without tags field still restores cleanly
    const legacy = JSON.parse(JSON.stringify(snap));
    delete legacy.memories[0].tags;
    const h3 = createVault({ approvalMode: "auto" });
    expect((await h3.vault.restore(legacy)).ok).toBe(true);
    expect((await h3.vault.getMemory(m.id as string))?.tags).toEqual([]);
  });

  it("excludes other-repo general preferences from general_prefs during area-scoped recall", async () => {
    const h = createVault({ approvalMode: "auto" });
    // Create >20 general facts so recall falls back to general_prefs instead of loading all general memories
    for (let i = 0; i < 22; i++) {
      await h.vault.remember({ content: `General background note ${i} about Sam's hobbies.`, type: "fact", actor: "ui" });
    }
    const trueGen = await h.vault.remember({ content: "Sam prefers concise technical explanations.", type: "preference", source: "claude chat", actor: "ui" });
    const otherRepo = await h.vault.remember({ content: "Seedship economy rules should be discoverable.", type: "preference", source: "claude-code: repo seedship (via Claude)", actor: "ui" });
    const inArea = await h.vault.remember({ content: "frank-memory uses Cloudflare Workers.", type: "fact", actor: "ui" });
    await h.vault.setMemoryArea(inArea.id as string, "frank-memory", "ui");

    const res = await h.vault.recall({ query: "frank-memory", area: "frank-memory", complete: true });
    const ids = res.results.map((r) => r.id);
    expect(ids).toContain(inArea.id);
    expect(ids).toContain(trueGen.id);
    expect(ids).not.toContain(otherRepo.id);
  });
});

describe("characterization: healthStatus, listBatches, export", () => {
  it("reports healthy status and lists import batches", async () => {
    const h = createVault({ approvalMode: "auto" });
    const imp = await h.vault.bulkRemember({
      items: [{ content: "Sam uses Cloudflare Workers for frank-memory.", type: "fact" }],
      source: "import test",
      actor: "ui",
    });
    expect(imp.ok).toBe(true);
    const health = await h.vault.healthStatus();
    expect(health.ok).toBe(true);
    expect(health.counts.active).toBe(1);
    const batches = await h.vault.listBatches();
    expect(batches.length).toBe(1);
    expect(batches[0].id).toBe((imp as { batch_id?: string }).batch_id);
  });

  it("exports markdown and json with active memories", async () => {
    const h = createVault({ approvalMode: "auto" });
    await h.vault.remember({ content: "Sam prefers SQLite for small services.", type: "preference", actor: "ui" });
    const md = await h.vault.export("md");
    expect(md).toContain("Sam prefers SQLite for small services.");
    const exported = JSON.parse(await h.vault.export("json"));
    expect(exported.memories.length).toBe(1);
    expect(exported.memories[0].content).toBe("Sam prefers SQLite for small services.");
    expect(Array.isArray(exported.memories[0].tags)).toBe(true);
  });

  it("hydrates tags as arrays on getHistory after-nodes and rejects malformed backup inputs cleanly", async () => {
    const h = createVault({ approvalMode: "auto" });
    const v1 = await h.vault.remember({ content: "Sam uses Node 20 for local dev.", type: "fact", actor: "ui" });
    const v2 = await h.vault.remember({ content: "Sam uses Node 22 for local dev.", type: "fact", supersedes: v1.id as string, actor: "ui" });
    const hist = await h.vault.getHistory(v1.id as string);
    expect(hist.ok).toBe(true);
    expect((hist as any).chain.length).toBe(2);
    expect(Array.isArray((hist as any).chain[1].tags)).toBe(true);
    expect((hist as any).chain[1].id).toBe(v2.id);

    const b = await h.vault.backup();
    const badBase64 = { ...b, memories: b.memories.map((m) => ({ ...m, embedding: "!!!not-base64!!!" })) };
    const r1 = await h.vault.restore(badBase64, { replace: true });
    expect(r1.ok).toBe(false);

    const arraySettings = { ...b, settings: ["not", "an", "object"] };
    const r2 = await h.vault.restore(arraySettings, { replace: true });
    expect(r2.ok).toBe(false);

    const badSession = {
      ...b,
      sessions: [{ id: "sess_1", content: "hi", source: null, content_hash: "abc", status: "bogus", created_at: "2026-01-01T00:00:00.000Z", digested_at: null }],
    };
    const r3 = await h.vault.restore(badSession, { replace: true });
    expect(r3.ok).toBe(false);
  });
});
