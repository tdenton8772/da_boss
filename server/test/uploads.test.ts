import { describe, it, expect } from "vitest";
import express from "express";
import session from "express-session";
import request from "supertest";
import { EventEmitter } from "node:events";
import { AgentManager } from "../src/agent/manager.js";
import { createRouter, uniqueName } from "../src/api/router.js";
import { attachmentNote, unannounced, withPodExcludes, ensurePodExcludes, uploadsDir, POD_GIT_EXCLUDES, UPLOADS_DIR, UPLOADS_SUBDIR } from "../src/worker/uploads.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("attached files reach the agent", () => {
  it("the turn prompt names newly attached files — the agent is told, not just the UI", () => {
    const note = attachmentNote(["bug.png", "spec.pdf"]);
    expect(note).toContain("- /work/.daboss/uploads/bug.png\n- /work/.daboss/uploads/spec.pdf");
    expect(note).toMatch(/Read them/);
    expect(attachmentNote(["a.png"])).toMatch(/a file[\s\S]*Read it/);
    expect(attachmentNote([])).toBe("");
  });

  it("later turns only mention files the agent hasn't been told about", () => {
    const told = new Set(["a.png"]);
    expect(unannounced(["a.png", "b.png"], told)).toEqual(["b.png"]);
    expect(unannounced(["a.png"], told)).toEqual([]);
  });

  it("repeat names (every pasted screenshot is image.png) get a suffix instead of overwriting", () => {
    expect(uniqueName("image.png", new Set())).toBe("image.png");
    expect(uniqueName("image.png", new Set(["image.png"]))).toBe("image-2.png");
    expect(uniqueName("image.png", new Set(["image.png", "image-2.png"]))).toBe("image-3.png");
    expect(uniqueName("Makefile", new Set(["Makefile"]))).toBe("Makefile-2");
  });

  it("uploading through the real route stores the file, twice under distinct names", async () => {
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use(session({ secret: "s", resave: false, saveUninitialized: false }));
    app.use(createRouter(new AgentManager(new EventEmitter())));
    const a = request.agent(app);
    await a.post("/api/auth/register").send({ email: "u@t.co", password: "password123" }).expect(201);
    const ag = await a.post("/api/agents").send({ name: "x", prompt: "p", cwd: "/tmp" }).expect(201);
    const shot = Buffer.alloc(300_000, 7);
    const first = await a.post(`/api/agents/${ag.body.id}/files?name=image.png`).set("Content-Type", "image/png").send(shot).expect(201);
    const second = await a.post(`/api/agents/${ag.body.id}/files?name=image.png`).set("Content-Type", "image/png").send(shot).expect(201);
    expect([first.body.name, second.body.name]).toEqual(["image.png", "image-2.png"]);
    const list = await a.get(`/api/agents/${ag.body.id}/files`).expect(200);
    expect(list.body.map((f: { size: number }) => f.size)).toEqual([300_000, 300_000]);
  });
});

describe("attached files never reach a commit", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" });

  it("withPodExcludes adds the missing lines once, keeping what was there", () => {
    const once = withPodExcludes("# git ls-files --others --exclude-from=.git/info/exclude\n*.swp");
    expect(once.startsWith("# git ls-files")).toBe(true);
    expect(once).toContain("\n*.swp\n");
    for (const l of POD_GIT_EXCLUDES) expect(once.split("\n")).toContain(l);
    expect(withPodExcludes(once)).toBe(once);
    expect(withPodExcludes("")).toBe(POD_GIT_EXCLUDES.join("\n") + "\n");
  });

  it("in a real checkout, git add -A skips attached files and recorder scratch, but not the repo's own uploads/ or pipeline file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "daboss-uploads-"));
    try {
      git(dir, "init", "-q");
      mkdirSync(join(dir, ".daboss"), { recursive: true });
      writeFileSync(join(dir, ".daboss/pipeline.yaml"), "phases: {}\n");
      git(dir, "add", "-A"); git(dir, "commit", "-qm", "base");

      await ensurePodExcludes(dir);
      await ensurePodExcludes(dir); // idempotent
      const exclude = readFileSync(join(dir, ".git/info/exclude"), "utf8");
      expect(exclude.split("\n").filter((l) => l === `/${UPLOADS_SUBDIR}/`)).toHaveLength(1);

      // what the worker writes
      mkdirSync(uploadsDir(dir), { recursive: true });
      writeFileSync(join(uploadsDir(dir), "pipeline-run-test-api-run_a.log"), "FAIL\n");
      writeFileSync(join(dir, ".daboss/log"), "runner log\n");
      // what the agent writes, including into a top-level uploads/ of the repo's own
      mkdirSync(join(dir, "uploads"));
      writeFileSync(join(dir, "uploads/avatar.png"), "png");
      writeFileSync(join(dir, ".daboss/pipeline.yaml"), "phases: {test: {command: x}}\n");
      writeFileSync(join(dir, "fix.ts"), "export {}\n");

      git(dir, "add", "-A");
      const staged = git(dir, "diff", "--cached", "--name-only").trim().split("\n").sort();
      expect(staged).toEqual([".daboss/pipeline.yaml", "fix.ts", "uploads/avatar.png"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op outside a checkout (never creates a .git a later clone would trip on)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "daboss-nogit-"));
    try {
      await ensurePodExcludes(dir);
      expect(existsSync(join(dir, ".git"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the path the agent is told is the path the worker writes", () => {
    expect(uploadsDir("/work")).toBe(UPLOADS_DIR);
    expect(UPLOADS_DIR).toBe("/work/.daboss/uploads");
  });
});
