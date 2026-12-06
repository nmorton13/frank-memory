import { describe, expect, it, vi } from "vitest";
import { findSkillMatch, normalizeSkillSlug, normalizeSkillSourceUrl, parseSkillMarkdown } from "../src/helpers";
import { createVault } from "./support/vault-harness";
import { createWorker } from "./support/worker-harness";

async function mcpRpc(w: ReturnType<typeof createWorker>, token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await w.call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  // Streamable HTTP may return SSE (`data: {...}`) or plain JSON.
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : text);
}

describe("skills helpers", () => {
  it("normalizes slugs cleanly", () => {
    expect(normalizeSkillSlug("Reframe")).toBe("reframe");
    expect(normalizeSkillSlug("  Compound Writing! ")).toBe("compound-writing");
    expect(normalizeSkillSlug("foo_bar--baz")).toBe("foo-bar-baz");
    expect(normalizeSkillSlug("   ")).toBeNull();
    expect(normalizeSkillSlug("a".repeat(61))).toBeNull();
  });

  it("parses SKILL.md YAML frontmatter including folded blocks and fallbacks", () => {
    const md = `---
name: reframe
description: >
  Turn vague prompts into precise technical domain vocabulary
  and cross-domain analogies.
---

# Reframe

Analyze raw artifacts first.`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.slug).toBe("reframe");
    expect(parsed.name).toBe("reframe");
    expect(parsed.description).toBe("Turn vague prompts into precise technical domain vocabulary and cross-domain analogies.");
    expect(parsed.content).toContain("# Reframe");
    expect(parsed.content).not.toContain("---");

    const plain = parseSkillMarkdown("# Compound Writing\n\nEdit essays in focused passes.\n\n## Pass 1\nCut fluff.", "compound-writing");
    expect(plain.slug).toBe("compound-writing");
    expect(plain.name).toBe("Compound Writing");
    expect(plain.description).toBe("Edit essays in focused passes.");
  });

  it("normalizes GitHub blob URLs to raw.githubusercontent.com and blocks private hosts", () => {
    const ok = normalizeSkillSourceUrl("https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md");
    expect("error" in ok).toBe(false);
    if (!("error" in ok)) {
      expect(ok.fetchUrl).toBe("https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/reframe/SKILL.md");
      expect(ok.fallbackSlug).toBe("reframe");
    }
    expect("error" in normalizeSkillSourceUrl("http://github.com/a/b/blob/main/SKILL.md")).toBe(true);
    expect("error" in normalizeSkillSourceUrl("https://localhost/SKILL.md")).toBe(true);
    expect("error" in normalizeSkillSourceUrl("https://192.168.1.1/SKILL.md")).toBe(true);
    expect("error" in normalizeSkillSourceUrl("https://169.254.169.254/latest/meta-data")).toBe(true);
  });

  it("matches skills by exact slug or returns fuzzy suggestions", () => {
    const list = [
      { slug: "reframe", name: "Reframe", description: "Domain vocabulary for vague prompts" },
      { slug: "compound-writing", name: "Compound Writing", description: "Multi-pass editorial workflow" },
    ];
    expect(findSkillMatch(list, "reframe").exact?.slug).toBe("reframe");
    expect(findSkillMatch(list, "Compound Writing").exact?.slug).toBe("compound-writing");
    const fuzzy = findSkillMatch(list, "compound");
    expect(fuzzy.exact).toBeUndefined();
    expect(fuzzy.suggestions[0]?.slug).toBe("compound-writing");
  });
});

describe("skills vault storage, proposal workflow, and backup", () => {
  it("supports owner CRUD, toggle, and duplicate slug protection", async () => {
    const { vault } = createVault();
    const created = await vault.createSkill({
      slug: "reframe",
      name: "Reframe",
      description: "Map vague ideas to expert vocabulary",
      content: "## Step 1\nRead raw artifacts first.",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.skill.status).toBe("active");
    expect(created.skill.enabled).toBe(true);

    const dup = await vault.createSkill({
      slug: "reframe", name: "Reframe 2", description: "Dup", content: "Body",
    });
    expect(dup.ok).toBe(false);

    const toggled = await vault.updateSkill(created.skill.id, { enabled: false });
    expect(toggled.ok).toBe(true);
    expect(await vault.listActiveSkills()).toHaveLength(0);

    const del = await vault.deleteSkill(created.skill.id);
    expect(del.ok).toBe(true);
    expect(await vault.listSkills()).toHaveLength(0);
  });

  it("always stores proposeSkill as proposed even in auto mode and rejects secrets", async () => {
    const { vault } = createVault({ approvalMode: "auto" });
    const bad = await vault.proposeSkill({
      slug: "leaked",
      description: "Bad skill",
      content: "Use token sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
    }, "mcp:Claude");
    expect(bad.ok).toBe(false);
    expect("rejected" in bad && bad.rejected).toBe("secret");

    const prop = await vault.proposeSkill({
      slug: "compound-writing",
      name: "Compound Writing",
      description: "Multi-pass essay editing workflow",
      content: "## Pass 1\nSharpen thesis.",
      reason: "Emerged during our newsletter editing session",
    }, "mcp:Claude");
    expect(prop.ok).toBe(true);
    if (!prop.ok) return;
    expect(prop.status).toBe("proposed");
    // Must not appear in active skills until approved
    expect(await vault.listActiveSkills()).toHaveLength(0);
    const settings = await vault.getSettings();
    expect(settings.proposed_skills).toBe(1);
    expect(settings.active_skills).toBe(0);

    const approved = await vault.approveSkill(prop.skill.id, { description: "Edited description" });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.replaced).toBe(false);
    expect(approved.skill.status).toBe("active");
    expect(approved.skill.description).toBe("Edited description");
    expect(await vault.listActiveSkills()).toHaveLength(1);
  });

  it("lets agents propose an update to an existing active skill and replaces it on approve", async () => {
    const { vault } = createVault({ approvalMode: "auto" });
    await vault.createSkill({
      slug: "reframe", name: "Reframe", description: "v1 desc", content: "v1 body",
    });

    const prop = await vault.proposeSkill({
      slug: "reframe", name: "Reframe", description: "v2 desc", content: "v2 body", reason: "Added analogies step",
    }, "mcp:Codex");
    expect(prop.ok).toBe(true);
    if (!prop.ok) return;
    expect(prop.updates_active).toBe(true);

    const proposedList = await vault.listSkills({ status: "proposed" });
    expect(proposedList).toHaveLength(1);
    expect(proposedList[0].existing_active?.description).toBe("v1 desc");

    const approved = await vault.approveSkill(prop.skill.id);
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.replaced).toBe(true);
    expect(approved.skill.content).toBe("v2 body");
    expect(await vault.listSkills({ status: "proposed" })).toHaveLength(0);
    expect(await vault.listActiveSkills()).toHaveLength(1);
  });

  it("keeps a disabled skill disabled when it is replaced or an agent update is approved", async () => {
    const { vault } = createVault();
    const c = await vault.createSkill({ slug: "reframe", description: "v1", content: "v1 body" });
    if (!c.ok) return;
    await vault.updateSkill(c.skill.id, { enabled: false });

    const replaced = await vault.createSkill({ slug: "reframe", description: "v2", content: "v2 body", replace: true });
    expect(replaced.ok && replaced.skill.enabled).toBe(false);

    const prop = await vault.proposeSkill({ slug: "reframe", description: "v3", content: "v3 body" }, "mcp:Pi");
    if (!prop.ok) return;
    const approved = await vault.approveSkill(prop.skill.id);
    expect(approved.ok && approved.replaced).toBe(true);
    expect(approved.ok && approved.skill.enabled).toBe(false);
    expect(approved.ok && approved.skill.content).toBe("v3 body");

    // An explicit enabled flag on replace still wins.
    const on = await vault.createSkill({ slug: "reframe", description: "v4", content: "v4 body", enabled: true, replace: true });
    expect(on.ok && on.skill.enabled).toBe(true);
  });

  it("round-trips skills through full backup and restore", async () => {
    const { vault } = createVault();
    await vault.createSkill({
      slug: "reframe", name: "Reframe", description: "Domain framing", content: "Body A", source_url: "https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md",
    });
    await vault.proposeSkill({
      slug: "draft-skill", description: "Pending", content: "Body B", reason: "From session",
    }, "mcp:Pi");

    const bak = await vault.backup();
    expect(bak.skills).toHaveLength(2);

    const fresh = createVault();
    const restored = await fresh.vault.restore(bak);
    expect(restored.ok).toBe(true);
    expect((restored as any).restored.skills).toBe(2);
    const active = await fresh.vault.listActiveSkills();
    expect(active).toHaveLength(1);
    expect(active[0].slug).toBe("reframe");
    expect(active[0].source_url).toContain("reframe/SKILL.md");
    const proposed = await fresh.vault.listSkills({ status: "proposed" });
    expect(proposed).toHaveLength(1);
    expect(proposed[0].slug).toBe("draft-skill");
  });
});

describe("skills over MCP (tools, prompts, operating guide) and HTTP API", () => {
  it("appends active skills to get_operating_guide, serves get_skill/propose_skill, and registers MCP Prompts", async () => {
    const w = createWorker();
    await w.h.vault.setApprovalMode("auto");
    const app = await w.connect("Pi");

    // Create one enabled skill and one disabled skill via HTTP API
    const c1 = await w.api("/skills", "POST", {
      slug: "reframe",
      name: "Reframe",
      description: "Turn vague prompts into expert domain terms",
      content: "Start from raw artifacts and list 8–12 domain terms.",
    });
    expect(c1.status).toBe(200);
    const c2 = await w.api("/skills", "POST", {
      slug: "hidden-skill",
      name: "Hidden",
      description: "Should not appear when disabled",
      content: "Secret playbook",
      enabled: false,
    });
    expect(c2.status).toBe(200);

    // 1. get_operating_guide includes enabled active skills only
    const guideRes = await mcpRpc(w, app.access, "tools/call", { name: "get_operating_guide", arguments: {} });
    const guideText = guideRes.result.content[0].text as string;
    expect(guideText).toContain("Skills in this vault");
    expect(guideText).toContain("- reframe: Turn vague prompts into expert domain terms");
    expect(guideText).not.toContain("hidden-skill");

    // 2. get_skill() with no slug lists enabled skills
    const listRes = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: {} });
    const listJson = JSON.parse(listRes.result.content[0].text);
    expect(listJson.skills.map((s: any) => s.slug)).toEqual(["reframe"]);

    // 3. get_skill({ slug: "reframe" }) returns full instructions
    const getRes = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: { slug: "reframe" } });
    const getJson = JSON.parse(getRes.result.content[0].text);
    expect(getJson.ok).toBe(true);
    expect(getJson.content).toContain("8–12 domain terms");

    // 4. get_skill({ slug: "ref" }) returns fuzzy suggestions
    const missRes = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: { slug: "ref" } });
    const missJson = JSON.parse(missRes.result.content[0].text);
    expect(missJson.ok).toBe(false);
    expect(missJson.suggestions[0].slug).toBe("reframe");

    // 5. MCP Prompts list & get expose enabled active skills
    const promptsList = await mcpRpc(w, app.access, "prompts/list", {});
    expect(promptsList.result.prompts.map((p: any) => p.name)).toEqual(["reframe"]);
    const promptGet = await mcpRpc(w, app.access, "prompts/get", {
      name: "reframe",
      arguments: { context: "Help me design a queue" },
    });
    expect(promptGet.result.messages[0].content.text).toContain("8–12 domain terms");
    expect(promptGet.result.messages[0].content.text).toContain("Help me design a queue");

    // 6. propose_skill queues in Inbox even in auto mode and tells agent to inform owner
    const propRes = await mcpRpc(w, app.access, "tools/call", {
      name: "propose_skill",
      arguments: {
        slug: "compound-writing",
        description: "Multi-pass writing workflow",
        content: "## Pass 1\nThesis first.",
        reason: "Worked great on the last draft",
      },
    });
    const propJson = JSON.parse(propRes.result.content[0].text);
    expect(propJson.ok).toBe(true);
    expect(propJson.status).toBe("proposed");
    expect(propJson.note).toContain("Inbox");

    // Not yet in prompts/list until approved
    const promptsBefore = await mcpRpc(w, app.access, "prompts/list", {});
    expect(promptsBefore.result.prompts.map((p: any) => p.name)).toEqual(["reframe"]);

    // Owner approves via HTTP API -> immediately appears in prompts/list
    const approveRes = await w.api(`/skills/${propJson.id}/approve`, "POST", {});
    expect(approveRes.status).toBe(200);
    const promptsAfter = await mcpRpc(w, app.access, "prompts/list", {});
    expect(promptsAfter.result.prompts.map((p: any) => p.name)).toEqual(["compound-writing", "reframe"]);
  });

  it("imports a GitHub blob SKILL.md URL via /api/skills/import-url", async () => {
    const w = createWorker();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("---\nname: reframe\ndescription: Domain vocabulary helper\n---\n\n# Reframe\n\nBody text.", { status: 200 }),
    );
    try {
      const res = await w.api("/skills/import-url", "POST", {
        url: "https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md",
      });
      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.ok).toBe(true);
      expect(data.parsed.slug).toBe("reframe");
      expect(data.parsed.description).toBe("Domain vocabulary helper");
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/reframe/SKILL.md",
        expect.any(Object),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("re-fetch by id updates the renamed skill in place, keeps it disabled, and leaves same-slug skills alone", async () => {
    const w = createWorker();
    const url = "https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md";
    // A different skill already owns the remote file's slug.
    const other = await (await w.api("/skills", "POST", { slug: "reframe", description: "Unrelated", content: "Other body" })).json() as any;
    // The imported skill was renamed to my-reframe and then disabled.
    const mine = await (await w.api("/skills", "POST", { slug: "my-reframe", description: "Old", content: "Old body", source_url: url })).json() as any;
    await w.api(`/skills/${mine.skill.id}`, "PATCH", { enabled: false });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("---\nname: reframe\ndescription: New desc\n---\n\n# Reframe\n\nNew body.", { status: 200 }),
    );
    try {
      const res = await w.api("/skills/import-url", "POST", { url, save: true, id: mine.skill.id });
      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.ok).toBe(true);
      expect(data.skill.id).toBe(mine.skill.id);
      expect(data.skill.slug).toBe("my-reframe");
      expect(data.skill.enabled).toBe(false);
      expect(data.skill.content).toContain("New body.");
      expect(data.skill.description).toBe("New desc");
    } finally {
      fetchSpy.mockRestore();
    }
    const all = await w.h.vault.listSkills();
    expect(all.map((s) => s.slug).sort()).toEqual(["my-reframe", "reframe"]);
    expect(all.find((s) => s.id === other.skill.id)?.content).toBe("Other body");
  });
});
