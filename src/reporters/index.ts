import { renderPretty } from "./pretty.js";
import { renderJson } from "./json.js";
import { renderGithub } from "./github.js";
import { renderSarif } from "./sarif.js";
import { renderNdjson } from "./ndjson.js";
import { renderAgent } from "./agent.js";

import type { LintResult } from "../types.js";

export const OUTPUT_FORMATS = ["pretty", "json", "agent", "github", "sarif", "ndjson"] as const;
export type ReporterFormat = (typeof OUTPUT_FORMATS)[number];

export type Reporter = (
  result: LintResult,
  options: { rootDir?: string; color?: boolean },
) => string;

const REPORTERS: Record<ReporterFormat, Reporter> = {
  pretty: renderPretty,
  json: renderJson,
  agent: renderAgent,
  github: renderGithub,
  sarif: renderSarif,
  ndjson: renderNdjson,
};

export function renderReport(
  format: ReporterFormat,
  result: LintResult,
  options: { rootDir?: string; color?: boolean } = {},
): string {
  const reporter = REPORTERS[format];
  if (!reporter) throw new Error(`Unknown format: ${format}`);
  return reporter(result, options);
}

export function isReporterFormat(value: string): value is ReporterFormat {
  return (OUTPUT_FORMATS as readonly string[]).includes(value);
}

export { renderPretty, renderJson, renderAgent, renderGithub, renderSarif, renderNdjson };
