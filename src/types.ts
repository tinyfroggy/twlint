import type { FixChange } from "./core/diff.js";

export const RESULT_SCHEMA_VERSION = 1 as const;

export type DiagnosticFix = {
  /** UTF-16 code-unit range in the original file. */
  range: [number, number];
  text: string;
  /** Derived 1-based fix range positions for diff/SARIF consumers. */
  startLine?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
};

export type Diagnostic = {
  file: string;
  line: number;
  column: number;
  /** Optional 1-based end position when the rule knows the full range. */
  endLine?: number;
  endColumn?: number;
  rule: string;
  severity: "error" | "warning";
  message: string;
  source: string;
  /** Machine-applicable replacement, when the rule can compute one. */
  fix?: DiagnosticFix;
  /** Alternative replacements for the same range. */
  suggestions?: string[];
  /** Additional machine-applicable edits (same shape as fix). */
  edits?: DiagnosticFix[];
  /** Whether the diagnostic carries a safe automatic edit. */
  applicable?: boolean;
  data?: Record<string, unknown>;
};

export type SkippedRule = {
  id: string;
  severity: "warn" | "error";
  reason: string;
};

export type FailedRule = {
  id: string;
  severity: "warn" | "error";
  message: string;
};

export type SkippedFile = {
  file: string;
  reason: "unreadable" | "too-large" | "invalid-utf8" | "not-regular" | "not-relevant" | "error";
  message?: string;
};

export type AppliedFix = {
  file: string;
  status: "applied" | "skipped" | "failed";
  message?: string;
};

export type CacheStats = {
  enabled: boolean;
  hits: number;
  misses: number;
  invalidated: number;
};

export type LintResult = {
  /** Machine contract version. */
  schemaVersion?: typeof RESULT_SCHEMA_VERSION;
  toolVersion?: string;
  rootDir?: string;
  /** Explicit execution outcome for agents and scripts. */
  status?: "clean" | "findings" | "warnings" | "error" | "empty";
  matchedFiles: number;
  scannedFiles: number;
  elapsedMilliseconds: number;
  diagnostics: Diagnostic[];
  /** Rules that could not run, with the reason (e.g. missing design system). */
  skippedRules: SkippedRule[];
  /** Rule ids that produced diagnostics. */
  ranRules: string[];
  /** Rules that threw while running (a tool failure, not a capability skip). */
  failedRules?: FailedRule[];
  /** Files that were discovered but could not be validated. */
  skippedFiles?: SkippedFile[];
  warnings?: string[];
  errors?: string[];
  /** Files a `--fix` run would change (or did change). */
  changes?: FixChange[];
  pendingChanges?: number;
  appliedFixes?: AppliedFix[];
  suppressedCount?: number;
  baselinedCount?: number;
  hiddenDiagnostics?: number;
  hiddenWarnings?: number;
  totalWarnings?: number;
  cache?: CacheStats;
  deterministic?: boolean;
  /** Relative paths of matched/scanned files when includeFileList is set. */
  files?: string[];
  explain?: Array<{ id: string; status: string; reason?: string }>;
};

export type CandidateInput = {
  file: string;
  text: string;
};

export type TailwindDiagnostic = {
  message: string;
  range: {
    start: {
      line: number;
      character: number;
    };
    end?: {
      line: number;
      character: number;
    };
  };
  code?: string;
  suggestions?: string[];
};
