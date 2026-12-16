import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { exitCodeForResult } from "../src/cli.js";
import {
  applyFixChanges,
  applyFixes,
  cleanupOrphanTempFiles,
  computeFixes,
  writeFileAtomically,
} from "../src/core/apply-fixes.js";
import { lintProject } from "../src/core/lint-project.js";
import { MAX_FILE_SIZE_BYTES } from "../src/constants.js";
import { CUSTOM_RULES } from "../src/custom-rules/index.js";
import { renderJson } from "../src/reporters/json.js";
import {
  CLI_ENTRY,
  COLORED_V4_CSS,
  REPO_ROOT,
  createTempTracker,
  createV4Project,
  runCli,
  writeProjectFile,
} from "./helpers/verification.js";
import type { Diagnostic } from "../src/types.js";

const tracker = createTempTracker();
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

afterEach(() => {
  tracker.cleanup();
});

function diagnosticWithFix(file: string, start: number, end: number, text: string): Diagnostic {
  return {
    file,
    line: 1,
    column: start + 1,
    rule: "verification-fixture",
    severity: "warning",
    message: "fixture",
    source: "tw",
    fix: { range: [start, end], text },
  };
}

function hasTempLeftovers(dir: string): boolean {
  return readdirSync(dir).some((name) => /\.twlinter-.*\.tmp$/.test(name));
}

function runCliProcess(args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, ...args], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("F-001 stale and concurrent fix safety", () => {
  it("merges safely relocated edits and aborts conflicting stale changes", async () => {
    const dir = createV4Project(tracker);
    const file = path.join(dir, "a.tsx");
    const source = '<div className="p-4 text-zinc-500" />\n';
    writeFileSync(file, source, "utf8");
    const start = source.indexOf("text-zinc-500");
    const diagnostics = [
      diagnosticWithFix("a.tsx", start, start + "text-zinc-500".length, "text-muted-foreground"),
    ];

    const changes = await computeFixes(diagnostics, { rootDir: dir });
    expect(changes).toHaveLength(1);

    // A non-conflicting edit shifted the old range; the edit must be relocated.
    writeFileSync(file, `// header\n${source}`, "utf8");
    const shifted = await applyFixChanges(changes, { rootDir: dir });
    expect(shifted).toEqual([{ file, status: "applied" }]);
    expect(readFileSync(file, "utf8")).toBe(
      '// header\n<div className="p-4 text-muted-foreground" />\n',
    );

    // A conflicting rewrite must abort without modifying the file.
    writeFileSync(file, "totally different\n", "utf8");
    const aborted = await applyFixChanges(changes, { rootDir: dir });
    expect(aborted).toEqual([
      expect.objectContaining({
        file,
        status: "failed",
        message: expect.stringContaining("changed since"),
      }),
    ]);
    expect(readFileSync(file, "utf8")).toBe("totally different\n");
  });

  it("does not corrupt a file under concurrent lintProject --fix calls", async () => {
    const dir = createV4Project(tracker, COLORED_V4_CSS);
    const file = path.join(dir, "app.tsx");
    const original = 'export const A = () => <div className="p-4  text-zinc-500">hi</div>;\n';
    const expected =
      'export const A = () => <div className="p-4 text-muted-foreground">hi</div>;\n';
    writeFileSync(file, original, "utf8");
    const config = {
      rules: { "no-raw-colors": "warn" as const, "no-unnecessary-whitespace": "warn" as const },
    };

    const settled = await Promise.allSettled(
      Array.from({ length: 3 }, () =>
        lintProject({ rootDir: dir, fix: true, config, cache: false, workers: 1 }),
      ),
    );
    expect(settled.every((entry) => entry.status === "fulfilled")).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(expected);
    expect(hasTempLeftovers(dir)).toBe(false);
  });

  it("does not corrupt a file under two concurrent CLI --fix processes", async () => {
    const dir = createV4Project(tracker, COLORED_V4_CSS);
    const file = path.join(dir, "app.tsx");
    writeFileSync(
      file,
      'export const A = () => <div className="p-4  text-zinc-500">hi</div>;\n',
      "utf8",
    );

    const args = ["--fix", "--json", "--root", dir, "--no-cache", "--workers", "1"];
    const [first, second] = await Promise.all([runCliProcess(args), runCliProcess(args)]);

    expect(readFileSync(file, "utf8")).toBe(
      'export const A = () => <div className="p-4 text-muted-foreground">hi</div>;\n',
    );
    expect(hasTempLeftovers(dir)).toBe(false);
    for (const result of [first, second]) {
      expect([0, 1, 2]).toContain(result.code);
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      expect(result.stderr).toBe("");
    }
  }, 30_000);
});

describe("F-007 fixpoint convergence", () => {
  it("converges overlapping and shorthand fixes in one pass and is idempotent", async () => {
    const cases = [
      { input: "p-4  text-zinc-500", expected: "p-4 text-muted-foreground" },
      { input: "px-4 py-4 mx-2 my-2", expected: "p-4 m-2" },
      { input: "w-full h-full", expected: "size-full" },
      { input: "bg-opacity-50 bg-red-500", expected: "bg-primary/50" },
    ];

    for (const { input, expected } of cases) {
      const dir = createV4Project(tracker, COLORED_V4_CSS);
      const file = path.join(dir, "a.tsx");
      writeFileSync(file, `const A = <div className="${input}" />;\n`, "utf8");

      const first = await lintProject({
        rootDir: dir,
        fix: true,
        noConfig: true,
        cache: false,
        workers: 1,
      });
      expect(readFileSync(file, "utf8"), input).toBe(
        `const A = <div className="${expected}" />;\n`,
      );
      expect(
        first.diagnostics.filter((d) => d.fix),
        input,
      ).toHaveLength(0);

      const after = readFileSync(file, "utf8");
      const second = await lintProject({
        rootDir: dir,
        fix: true,
        noConfig: true,
        cache: false,
        workers: 1,
      });
      expect(readFileSync(file, "utf8"), input).toBe(after);
      expect(second.appliedFixes ?? [], input).toHaveLength(0);
      expect(
        second.diagnostics.filter((d) => d.fix),
        input,
      ).toHaveLength(0);
    }
  }, 30_000);

  it("converges on the multi-file worker path in one pass", () => {
    const dir = createV4Project(tracker, COLORED_V4_CSS);
    const files: string[] = [];
    for (let index = 0; index < 4; index++) {
      const file = writeProjectFile(
        dir,
        `f${index}.tsx`,
        'const A = <div className=" !bg-red-500 p-4  text-zinc-500" />;\n',
      );
      files.push(file);
    }

    const expected = 'const A = <div className="bg-primary! p-4 text-muted-foreground" />;\n';
    const args = ["--fix", "--json", "--root", dir, "--no-config", "--workers", "2"];
    const first = runCli(args);
    expect([0, 1]).toContain(first.status);
    for (const file of files) {
      expect(readFileSync(file, "utf8")).toBe(expected);
    }
    const firstJson = JSON.parse(first.stdout);
    expect(firstJson.diagnostics.filter((d: { fix?: unknown }) => d.fix)).toEqual([]);

    const second = runCli(args);
    expect([0, 1]).toContain(second.status);
    for (const file of files) {
      expect(readFileSync(file, "utf8")).toBe(expected);
    }
    const secondJson = JSON.parse(second.stdout);
    expect(secondJson.appliedFixes).toBeUndefined();
    expect(secondJson.diagnostics.filter((d: { fix?: unknown }) => d.fix)).toEqual([]);
  }, 30_000);

  it("dry-run plans the complete convergent result without writing", async () => {
    const dir = createV4Project(tracker);
    const file = path.join(dir, "a.tsx");
    const original = 'const A = <div className="px-4 py-4 mx-2 my-2" />;\n';
    writeFileSync(file, original, "utf8");

    const result = await lintProject({
      rootDir: dir,
      dryRun: true,
      noConfig: true,
      cache: false,
      workers: 1,
    });
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(result.pendingChanges).toBe(1);
    expect(result.changes).toHaveLength(1);
    expect(result.changes?.[0]?.result).toContain('className="p-4 m-2"');
  }, 30_000);
});

describe("F-010 unique temp files and concurrency", () => {
  it("applies disjoint concurrent applyFixes calls without ENOENT or temp leftovers", async () => {
    const dir = createV4Project(tracker);
    const file = path.join(dir, "sample.txt");
    const tokens = ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    const source = tokens.join(" ");
    writeFileSync(file, source, "utf8");

    const diagnostics = tokens.map((token, index) =>
      diagnosticWithFix(file, index * 3, index * 3 + 2, `b${index}`),
    );
    const counts = await Promise.all(
      diagnostics.map((diagnostic) => applyFixes([diagnostic], { rootDir: dir })),
    );

    expect(counts).toEqual(tokens.map(() => 1));
    expect(readFileSync(file, "utf8")).toBe(
      ["b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7"].join(" "),
    );
    expect(hasTempLeftovers(dir)).toBe(false);
  });

  it("uses unique temp names under concurrent atomic writes", async () => {
    const dir = createV4Project(tracker);
    const file = path.join(dir, "atomic.txt");
    writeFileSync(file, "initial", "utf8");

    await Promise.all(Array.from({ length: 16 }, () => writeFileAtomically(file, "same", 0o644)));
    expect(readFileSync(file, "utf8")).toBe("same");
    expect(hasTempLeftovers(dir)).toBe(false);
  });
});

describe("F-021 invalid UTF-8 and binary files", () => {
  it("does not rewrite invalid/binary files and reports them as errors", async () => {
    const dir = createV4Project(tracker);
    const binaryFile = path.join(dir, "binary.tsx");
    const invalidFile = path.join(dir, "invalid.tsx");
    const goodFile = path.join(dir, "good.tsx");
    const binaryBytes = Buffer.concat([
      Buffer.from('<div class="p-4 p-4">'),
      Buffer.from([0x00, 0xff, 0xfe]),
    ]);
    const invalidBytes = Buffer.concat([
      Buffer.from('<div className="p-4 p-4">'),
      Buffer.from([0xff, 0xfe]),
    ]);
    writeFileSync(binaryFile, binaryBytes);
    writeFileSync(invalidFile, invalidBytes);
    writeFileSync(goodFile, 'const x = <div className="px-4 py-4" />;\n', "utf8");

    const result = await lintProject({
      rootDir: dir,
      fix: true,
      noConfig: true,
      cache: false,
      workers: 1,
    });

    expect(result.status).toBe("error");
    expect(exitCodeForResult(result)).toBe(2);
    const reasons = new Map((result.skippedFiles ?? []).map((entry) => [entry.file, entry.reason]));
    expect(reasons.get("binary.tsx")).toBe("invalid-utf8");
    expect(reasons.get("invalid.tsx")).toBe("invalid-utf8");
    expect(result.errors?.some((entry) => entry.includes("binary.tsx"))).toBe(true);
    expect(result.errors?.some((entry) => entry.includes("invalid.tsx"))).toBe(true);
    expect(readFileSync(binaryFile).equals(binaryBytes)).toBe(true);
    expect(readFileSync(invalidFile).equals(invalidBytes)).toBe(true);
    expect(readFileSync(goodFile, "utf8")).toBe('const x = <div className="p-4" />;\n');
    expect(hasTempLeftovers(dir)).toBe(false);
  }, 30_000);
});

describe("F-072/F-092 partial fix failures and read-only files", () => {
  it("returns structured partial results and still fixes other files", async () => {
    const dir = createV4Project(tracker);
    const readOnly = path.join(dir, "ro.tsx");
    const writable = path.join(dir, "rw.tsx");
    const content = 'const x = <div className="px-4 py-4" />;\n';
    writeFileSync(readOnly, content, "utf8");
    writeFileSync(writable, content, "utf8");
    chmodSync(readOnly, 0o444);

    let result;
    try {
      result = await lintProject({
        rootDir: dir,
        fix: true,
        noConfig: true,
        cache: false,
        workers: 1,
      });
    } finally {
      chmodSync(readOnly, 0o644);
    }

    expect(result.status).toBe("error");
    expect(exitCodeForResult(result)).toBe(2);
    expect(result.appliedFixes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: readOnly,
          status: "skipped",
          message: expect.stringContaining("read-only"),
        }),
        expect.objectContaining({ file: writable, status: "applied" }),
      ]),
    );
    expect(result.errors?.join("\n")).toContain("ro.tsx");
    expect(readFileSync(readOnly, "utf8")).toBe(content);
    expect(readFileSync(writable, "utf8")).toBe('const x = <div className="p-4" />;\n');

    const json = JSON.parse(renderJson(result, { rootDir: dir }));
    expect(json.status).toBe("error");
    expect(json.appliedFixes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "ro.tsx", status: "skipped" }),
        expect.objectContaining({ file: "rw.tsx", status: "applied" }),
      ]),
    );
    expect(json.errors?.length).toBeGreaterThan(0);
  }, 30_000);

  it("respects --force for read-only files while preserving the mode", async () => {
    const dir = createV4Project(tracker);
    const file = path.join(dir, "ro.tsx");
    writeFileSync(file, 'const x = <div className="px-4 py-4" />;\n', "utf8");
    chmodSync(file, 0o444);

    let result;
    try {
      result = await lintProject({
        rootDir: dir,
        fix: true,
        force: true,
        noConfig: true,
        cache: false,
        workers: 1,
      });
      expect(result.status).toBe("clean");
      expect(readFileSync(file, "utf8")).toBe('const x = <div className="p-4" />;\n');
      expect(statSync(file).mode & 0o777).toBe(0o444);
    } finally {
      chmodSync(file, 0o644);
    }
  }, 30_000);

  it.skipIf(isRoot)(
    "reports a failed write in a read-only directory without hiding other fixes",
    async () => {
      const dir = createV4Project(tracker);
      const lockedDir = path.join(dir, "locked");
      mkdirSync(lockedDir);
      const locked = path.join(lockedDir, "locked.tsx");
      const writable = path.join(dir, "rw.tsx");
      const content = 'const x = <div className="px-4 py-4" />;\n';
      writeFileSync(locked, content, "utf8");
      writeFileSync(writable, content, "utf8");
      chmodSync(lockedDir, 0o555);

      let result;
      try {
        result = await lintProject({
          rootDir: dir,
          fix: true,
          noConfig: true,
          cache: false,
          workers: 1,
        });
      } finally {
        chmodSync(lockedDir, 0o755);
      }

      expect(result.status).toBe("error");
      expect(exitCodeForResult(result)).toBe(2);
      expect(result.appliedFixes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ file: locked, status: "failed" }),
          expect.objectContaining({ file: writable, status: "applied" }),
        ]),
      );
      expect(result.errors?.join("\n")).toContain("locked");
      expect(readFileSync(locked, "utf8")).toBe(content);
      expect(readFileSync(writable, "utf8")).toBe('const x = <div className="p-4" />;\n');
    },
    30_000,
  );
});

describe("F-097 orphan temp cleanup", () => {
  it("removes dead-pid temps and keeps live-pid temps", async () => {
    const dir = createV4Project(tracker);
    const exited = spawnSync(process.execPath, ["-e", "0"]);
    const deadPid = exited.pid;
    expect(deadPid).toBeGreaterThan(0);
    const deadName = `.a.tsx.twlinter-${deadPid}-11111111-2222-3333-4444-555555555555.tmp`;
    const liveName = `.a.tsx.twlinter-${process.pid}-11111111-2222-3333-4444-555555555555.tmp`;
    const otherName = ".unrelated.tmp";
    writeFileSync(path.join(dir, deadName), "stale", "utf8");
    writeFileSync(path.join(dir, liveName), "live", "utf8");
    writeFileSync(path.join(dir, otherName), "other", "utf8");

    const removed = await cleanupOrphanTempFiles([dir, dir]);
    expect(removed).toBe(1);
    expect(existsSync(path.join(dir, deadName))).toBe(false);
    expect(existsSync(path.join(dir, liveName))).toBe(true);
    expect(existsSync(path.join(dir, otherName))).toBe(true);
  });
});

describe("F-051 non-regular files", () => {
  it("does not hang on a FIFO and reports it as skipped", async () => {
    const dir = createV4Project(tracker);
    const fifo = path.join(dir, "pipe.tsx");
    const mkfifo = spawnSync("mkfifo", [fifo]);
    if (mkfifo.status !== 0) return;

    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        lintProject({
          rootDir: dir,
          files: ["pipe.tsx"],
          noConfig: true,
          cache: false,
          workers: 1,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out reading FIFO")), 5_000);
        }),
      ]);
      expect(result.status).toBe("error");
      expect(exitCodeForResult(result)).toBe(2);
      expect(result.skippedFiles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ file: "pipe.tsx", reason: "not-regular" }),
        ]),
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, 10_000);
});

describe("F-042 missing/unreadable/oversized/non-relevant paths are not false-clean", () => {
  it("zero matched and all-non-relevant scans are empty and exit 2", async () => {
    const emptyDir = tracker.dir("twlinter-empty-");
    writeFileSync(path.join(emptyDir, "readme.txt"), "not a source file\n", "utf8");
    const empty = await lintProject({
      rootDir: emptyDir,
      noConfig: true,
      cache: false,
      workers: 1,
    });
    expect(empty.status).toBe("empty");
    expect(empty.matchedFiles).toBe(0);
    expect(empty.warnings?.join("\n")).toContain("No files matched");
    expect(exitCodeForResult(empty)).toBe(2);

    const nonRelevantDir = createV4Project(tracker);
    writeFileSync(path.join(nonRelevantDir, "empty.tsx"), "const x = 1;\n", "utf8");
    const nonRelevant = await lintProject({
      rootDir: nonRelevantDir,
      noConfig: true,
      cache: false,
      workers: 1,
    });
    expect(nonRelevant.status).toBe("empty");
    expect(nonRelevant.matchedFiles).toBeGreaterThan(0);
    expect(nonRelevant.scannedFiles).toBe(0);
    expect(nonRelevant.skippedFiles?.some((entry) => entry.reason === "not-relevant")).toBe(true);
    expect(exitCodeForResult(nonRelevant)).toBe(2);
  });

  it("reports missing and oversized files as errors with exit 2", async () => {
    const dir = createV4Project(tracker);
    const missing = await lintProject({
      rootDir: dir,
      files: ["does-not-exist.tsx"],
      noConfig: true,
      cache: false,
      workers: 1,
    });
    expect(missing.status).toBe("error");
    expect(
      missing.skippedFiles?.some(
        (entry) => entry.file === "does-not-exist.tsx" && entry.reason === "unreadable",
      ),
    ).toBe(true);
    expect(exitCodeForResult(missing)).toBe(2);

    const oversizedDir = createV4Project(tracker);
    const oversized = path.join(oversizedDir, "big.tsx");
    const payload = `<div className="${"p-4 ".repeat(Math.ceil(MAX_FILE_SIZE_BYTES / 4) + 10)}" />`;
    expect(Buffer.byteLength(payload)).toBeGreaterThan(MAX_FILE_SIZE_BYTES);
    writeFileSync(oversized, payload, "utf8");
    const result = await lintProject({
      rootDir: oversizedDir,
      noConfig: true,
      cache: false,
      workers: 1,
    });
    expect(result.status).toBe("error");
    expect(
      result.skippedFiles?.some(
        (entry) => entry.file === "big.tsx" && entry.reason === "too-large",
      ),
    ).toBe(true);
    expect(result.errors?.length).toBeGreaterThan(0);
    expect(exitCodeForResult(result)).toBe(2);
  });

  it.skipIf(isRoot)("reports unreadable files as errors with exit 2", async () => {
    const dir = createV4Project(tracker);
    const file = path.join(dir, "secret.tsx");
    writeFileSync(file, 'const x = <div className="p-4 p-4" />;\n', "utf8");
    chmodSync(file, 0o000);
    let result;
    try {
      result = await lintProject({
        rootDir: dir,
        noConfig: true,
        cache: false,
        workers: 1,
      });
    } finally {
      chmodSync(file, 0o644);
    }
    expect(result.status).toBe("error");
    expect(
      result.skippedFiles?.some(
        (entry) => entry.file === "secret.tsx" && entry.reason === "unreadable",
      ),
    ).toBe(true);
    expect(exitCodeForResult(result)).toBe(2);
  });
});

describe("F-040 thrown rules fail loudly", () => {
  it("records failedRules/errors and exits 2", async () => {
    const dir = createV4Project(tracker);
    writeProjectFile(dir, "a.tsx", 'const x = <div className="p-4 p-4" />;\n');
    const original = CUSTOM_RULES["no-duplicate-utilities"];
    CUSTOM_RULES["no-duplicate-utilities"] = () => {
      throw new Error("simulated rule explosion");
    };
    try {
      const result = await lintProject({
        rootDir: dir,
        noConfig: true,
        cache: false,
        workers: 1,
      });
      expect(result.status).toBe("error");
      expect(exitCodeForResult(result)).toBe(2);
      expect(result.failedRules).toEqual([
        expect.objectContaining({
          id: "no-duplicate-utilities",
          message: "simulated rule explosion",
        }),
      ]);
      expect(result.errors?.join("\n")).toContain("simulated rule explosion");
      expect(
        result.skippedRules.some(
          (rule) => rule.id === "no-duplicate-utilities" && rule.reason.includes("rule threw"),
        ),
      ).toBe(true);

      const json = JSON.parse(renderJson(result, { rootDir: dir }));
      expect(json.status).toBe("error");
      expect(json.rules.failed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "no-duplicate-utilities",
            message: "simulated rule explosion",
          }),
        ]),
      );
      expect(json.errors?.join("\n")).toContain("simulated rule explosion");
    } finally {
      CUSTOM_RULES["no-duplicate-utilities"] = original;
    }
  }, 30_000);
});
