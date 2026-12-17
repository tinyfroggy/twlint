import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

type WorkerMode =
  | "ok"
  | "init-error"
  | "init-error-event"
  | "exit-before-ready"
  | "runtime-error"
  | "runtime-exit"
  | "runtime-messageerror";

type WorkerHarness = { mode: WorkerMode; created: number };
const harness = ((globalThis as Record<string, unknown>).__twVerifyWorkerHarness ??= {
  mode: "ok",
  created: 0,
}) as WorkerHarness;

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const { EventEmitter } = await import("node:events");
  class FakeWorker extends EventEmitter {
    private closed = false;
    constructor() {
      super();
      const state = ((globalThis as Record<string, unknown>).__twVerifyWorkerHarness ??= {
        mode: "ok",
        created: 0,
      }) as WorkerHarness;
      state.created++;
      const mode = state.mode;
      if (mode === "init-error") {
        queueMicrotask(() =>
          this.emit("message", {
            type: "init-error",
            error: { message: "simulated worker init failure" },
          }),
        );
      } else if (mode === "init-error-event") {
        queueMicrotask(() => this.emit("error", new Error("simulated worker error")));
      } else if (mode === "exit-before-ready") {
        queueMicrotask(() => this.emit("exit", 1));
      } else {
        queueMicrotask(() => this.emit("message", { type: "ready" }));
      }
    }
    postMessage(message: { candidates?: Array<{ file: string }> }) {
      const state = ((globalThis as Record<string, unknown>).__twVerifyWorkerHarness ??= {
        mode: "ok",
        created: 0,
      }) as WorkerHarness;
      const mode = state.mode;
      if (mode === "runtime-error") {
        queueMicrotask(() => this.emit("error", new Error("simulated runtime worker error")));
      } else if (mode === "runtime-exit") {
        queueMicrotask(() => this.emit("exit", 2));
      } else if (mode === "runtime-messageerror") {
        queueMicrotask(() =>
          this.emit("messageerror", new Error("simulated worker message error")),
        );
      } else if (mode === "ok") {
        queueMicrotask(() =>
          this.emit("message", {
            type: "result",
            result: {
              diagnostics: [],
              ran: [],
              skipped: [],
              files: (message.candidates ?? []).map((candidate) => ({
                file: candidate.file,
                diagnostics: [],
                ran: [],
                skipped: [],
              })),
            },
          }),
        );
      }
    }
    async terminate() {
      this.closed = true;
    }
  }
  return { ...actual, Worker: FakeWorker as unknown as typeof actual.Worker };
});

import { lintProject } from "../src/core/lint-project.js";
import {
  createTempTracker,
  createV4Project,
  runCli,
  writeProjectFile,
} from "./helpers/verification.js";

const tracker = createTempTracker();
let projectDir = "";
let badCssDir = "";

beforeAll(() => {
  projectDir = createV4Project(tracker);
  writeProjectFile(projectDir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
  writeProjectFile(projectDir, "b.tsx", 'const B = <div className="p-4 p-4" />;\n');

  badCssDir = createV4Project(tracker, '@import "tailwindcss";\n@import "./missing.css";\n');
  writeProjectFile(badCssDir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
  writeProjectFile(badCssDir, "b.tsx", 'const B = <div className="p-4 p-4" />;\n');
});

afterEach(() => {
  harness.mode = "ok";
});

afterAll(() => {
  tracker.cleanup();
});

describe("F-005 validation worker failures", () => {
  it.each([
    ["init-error", /failed to initialize/i],
    ["init-error-event", /validation worker error/i],
    ["exit-before-ready", /exited before becoming ready/i],
    ["runtime-error", /validation worker error/i],
    ["runtime-exit", /exited without a result/i],
    ["runtime-messageerror", /message error/i],
  ] as const)("rejects instead of reporting clean on %s", async (mode, pattern) => {
    harness.mode = mode;
    harness.created = 0;
    const promise = lintProject({
      rootDir: projectDir,
      noConfig: true,
      cache: false,
      workers: 2,
    });
    await expect(promise).rejects.toMatchObject({ code: "WORKER" });
    await expect(promise).rejects.toThrow(pattern);
    expect(harness.created).toBeGreaterThan(0);
  });

  it("rejects a real broken CSS import for single-thread and worker-sized scans", async () => {
    for (const workers of [1, 2]) {
      await expect(
        lintProject({
          rootDir: badCssDir,
          noConfig: true,
          cache: false,
          workers,
        }),
      ).rejects.toThrow(/missing\.css/);
    }
  });

  it("returns a structured JSON error and exit 2 for a broken project from the CLI", () => {
    const result = runCli([
      "--json",
      "--root",
      badCssDir,
      "--no-config",
      "--no-cache",
      "--workers",
      "2",
    ]);
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.status).toBe("error");
    expect(parsed.error?.code).toMatch(/CSS_LOAD|PROJECT/);
    expect(parsed.error?.message).toContain("missing.css");
    expect(parsed.diagnostics).toEqual([]);
  }, 30_000);
});
