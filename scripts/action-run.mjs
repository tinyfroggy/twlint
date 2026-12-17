#!/usr/bin/env node
/**
 * Runner for the twlinter GitHub composite action.
 *
 * Keeps argument parsing out of bash so quoted paths and multi-line arguments
 * survive intact, captures the CLI output, exposes structured outputs and
 * writes a short job summary.
 */
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Parse the action `args` input.
 *
 * Accepted forms:
 * - a JSON array of strings, e.g. `["--config", "my config.json"]`
 * - one argument per line
 * - a single line tokenized with POSIX-style single/double quotes and escapes
 */
export function parseActionArgs(raw) {
  if (raw === undefined || raw === null) return [];
  const input = String(raw);
  const trimmed = input.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `args looks like JSON but could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
      throw new Error("args JSON must be an array of strings.");
    }
    return parsed;
  }

  if (input.includes("\n") || input.includes("\r")) {
    return input
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  return tokenizeShellLine(trimmed);
}

function tokenizeShellLine(input) {
  const args = [];
  let current = "";
  let started = false;
  let quote = null;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (char === "\\" && quote === '"' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
          continue;
        }
      }
      current += char;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === "\\" && i + 1 < input.length) {
      current += input[i + 1];
      started = true;
      i++;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        args.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }

  if (quote) {
    throw new Error(`args has an unterminated ${quote === '"' ? "double" : "single"} quote.`);
  }
  if (started) args.push(current);
  return args;
}

function parseReport(stdout, exitCode) {
  const fallbackStatus =
    exitCode === 0 ? "clean" : exitCode === 1 ? "findings" : exitCode === 2 ? "error" : "unknown";
  const fallback = {
    status: fallbackStatus,
    errorCount: null,
    warningCount: null,
    diagnosticCount: null,
  };
  const output = stdout.trim();
  if (!output) return fallback;

  try {
    const parsed = JSON.parse(output);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.error && typeof parsed.error === "object") {
        return {
          status: parsed.status ?? "error",
          errorCount: 0,
          warningCount: 0,
          diagnosticCount: 0,
        };
      }
      if (parsed.summary && typeof parsed.summary === "object") {
        const errorCount = Number(parsed.summary.errorCount ?? 0);
        const warningCount = Number(parsed.summary.warningCount ?? 0);
        const diagnosticCount = Array.isArray(parsed.diagnostics)
          ? parsed.diagnostics.length
          : errorCount + warningCount;
        return {
          status: parsed.status ?? fallbackStatus,
          errorCount,
          warningCount,
          diagnosticCount,
        };
      }
      if (Array.isArray(parsed.runs)) {
        let errorCount = 0;
        let warningCount = 0;
        for (const run of parsed.runs) {
          for (const result of run?.results ?? []) {
            if (result?.level === "error") errorCount++;
            else warningCount++;
          }
        }
        const total = errorCount + warningCount;
        const reportedStatus =
          parsed.runs.length > 0 && typeof parsed.runs[0]?.properties?.status === "string"
            ? parsed.runs[0].properties.status
            : null;
        return {
          status:
            exitCode === 2
              ? "error"
              : (reportedStatus ??
                (total > 0
                  ? "findings"
                  : exitCode === 0
                    ? "clean"
                    : exitCode === 1
                      ? "findings"
                      : "unknown")),
          errorCount,
          warningCount,
          diagnosticCount: total,
        };
      }
    }
  } catch {
    // Not a single JSON document; try NDJSON below.
  }

  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length > 0 && lines.every((line) => line.trim().startsWith("{"))) {
    try {
      let summary = null;
      let diagnosticCount = 0;
      for (const line of lines) {
        const record = JSON.parse(line);
        if (record?.type === "summary") summary = record;
        else if (record?.type === "diagnostic") diagnosticCount++;
      }
      if (summary) {
        return {
          status: summary.status ?? fallbackStatus,
          errorCount: Number(summary.errorCount ?? 0),
          warningCount: Number(summary.warningCount ?? 0),
          diagnosticCount,
        };
      }
    } catch {
      // Fall through to the exit-code-only summary.
    }
  }

  return fallback;
}

function setOutputs(outputs) {
  const target = process.env.GITHUB_OUTPUT;
  if (!target) return;
  let block = "";
  for (const [key, value] of Object.entries(outputs)) {
    if (value === null || value === undefined) continue;
    block += `${key}=${String(value).replace(/[\r\n]+/g, " ")}\n`;
  }
  if (block) appendFileSync(target, block, "utf8");
}

function writeSummary({ version, args, exitCode, report, outputFile }) {
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (!target) return;
  const counts = [`- **Exit code:** ${exitCode}`, `- **Status:** ${report.status}`];
  if (report.errorCount !== null) counts.push(`- **Errors:** ${report.errorCount}`);
  if (report.warningCount !== null) counts.push(`- **Warnings:** ${report.warningCount}`);
  if (report.diagnosticCount !== null) counts.push(`- **Diagnostics:** ${report.diagnosticCount}`);
  counts.push(`- **Version:** ${version}`);
  counts.push(`- **Arguments:** \`${args.join(" ") || "(none)"}\``);
  counts.push(`- **Output file:** \`${outputFile}\``);
  appendFileSync(target, `## twlinter\n\n${counts.join("\n")}\n\n`, "utf8");
}

async function runCli(args, version) {
  const command = process.platform === "win32" ? "npx.cmd" : "npx";
  const commandArgs = ["--yes", `twlinter@${version}`, ...args];
  return await new Promise((resolve) => {
    const child = spawn(command, commandArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      process.stderr.write(`twlinter action: could not run npx: ${error.message}\n`);
      resolve({ exitCode: 2, stdout, stderr });
    });
    child.on("close", (code, signal) => {
      const exitCode = typeof code === "number" ? code : signal ? 1 : 2;
      resolve({ exitCode, stdout, stderr });
    });
  });
}

async function main() {
  const version = (process.env.TWLINTER_VERSION ?? "").trim() || "latest";
  let args;
  try {
    args = parseActionArgs(process.env.TWLINTER_ARGS ?? "");
  } catch (error) {
    process.stderr.write(
      `twlinter action: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
    return;
  }

  const { exitCode, stdout } = await runCli(args, version);
  const report = parseReport(stdout, exitCode);
  const outputFile = path.join(
    process.env.RUNNER_TEMP || os.tmpdir(),
    `twlinter-action-${process.env.GITHUB_RUN_ID ?? process.pid}.out`,
  );
  try {
    writeFileSync(outputFile, stdout, "utf8");
  } catch {
    // Outputs still work without the temp file.
  }

  setOutputs({
    "exit-code": exitCode,
    status: report.status,
    "error-count": report.errorCount,
    "warning-count": report.warningCount,
    "diagnostic-count": report.diagnosticCount,
    "output-file": outputFile,
  });
  writeSummary({ version, args, exitCode, report, outputFile });
  process.exitCode = exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
