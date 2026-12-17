import path from "node:path";

import { RULE_BY_ID } from "../rules/catalog.js";

import type { Diagnostic, LintResult } from "../types.js";

export type SarifOptions = { rootDir?: string };

const DOC_BASE = "https://github.com/tinyfroggy/twlint#readme";

function relative(file: string, rootDir: string): string {
  if (!path.isAbsolute(file)) return file.split(path.sep).join("/");
  return path.relative(rootDir, file).split(path.sep).join("/");
}

/** SARIF 2.1.0 report for CI/code-scanning integrations. */
export function renderSarif(result: LintResult, options: SarifOptions = {}): string {
  const rootDir = options.rootDir ?? result.rootDir ?? process.cwd();
  const ruleIds = [...new Set(result.diagnostics.map((d) => d.rule))].sort();

  const rules = ruleIds.map((id) => {
    const meta = RULE_BY_ID.get(id);
    return {
      id,
      name: id,
      shortDescription: { text: meta?.description ?? id },
      helpUri: `${DOC_BASE}#${id.toLowerCase()}`,
      properties: {
        ...(meta?.type ? { type: meta.type } : {}),
        ...(meta?.capability ? { capability: meta.capability } : {}),
        ...(meta?.fixable ? { fixable: meta.fixable } : {}),
      },
    };
  });

  const diagnosticsByFile = new Map<string, Diagnostic[]>();
  for (const diagnostic of result.diagnostics) {
    const file = relative(diagnostic.file, rootDir);
    const list = diagnosticsByFile.get(file) ?? [];
    list.push(diagnostic);
    diagnosticsByFile.set(file, list);
  }

  const results = [...diagnosticsByFile.entries()].flatMap(([file, diagnostics]) =>
    diagnostics.map((diagnostic) => ({
      ruleId: diagnostic.rule,
      level: diagnostic.severity === "error" ? "error" : "warning",
      message: { text: diagnostic.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: file },
            region: {
              startLine: diagnostic.line,
              startColumn: diagnostic.column,
              ...(diagnostic.endLine !== undefined ? { endLine: diagnostic.endLine } : {}),
              ...(diagnostic.endColumn !== undefined ? { endColumn: diagnostic.endColumn } : {}),
            },
          },
        },
      ],
      ...(diagnostic.fix &&
      diagnostic.fix.startLine !== undefined &&
      diagnostic.fix.startColumn !== undefined &&
      diagnostic.fix.endLine !== undefined &&
      diagnostic.fix.endColumn !== undefined
        ? {
            fixes: [
              {
                description: { text: `Replace with ${diagnostic.fix.text}` },
                artifactChanges: [
                  {
                    artifactLocation: { uri: file },
                    replacements: [
                      {
                        deletedRegion: {
                          startLine: diagnostic.fix.startLine,
                          startColumn: diagnostic.fix.startColumn,
                          endLine: diagnostic.fix.endLine,
                          endColumn: diagnostic.fix.endColumn,
                        },
                        insertedContent: { text: diagnostic.fix.text },
                      },
                    ],
                  },
                ],
              },
            ],
          }
        : {}),
    })),
  );

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "twlinter",
            version: result.toolVersion ?? "0.9.0",
            informationUri: "https://github.com/tinyfroggy/twlint",
            rules,
          },
        },
        results,
        ...(result.status ? { properties: { status: result.status } } : {}),
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
