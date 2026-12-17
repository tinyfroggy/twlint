export type TwlinterErrorCode =
  | "USAGE"
  | "CONFIG"
  | "PROJECT"
  | "CSS_LOAD"
  | "WORKER"
  | "RULE"
  | "IO"
  | "INTERNAL";

export class TwlinterError extends Error {
  readonly code: TwlinterErrorCode;
  readonly exitCode = 2;
  readonly details?: Record<string, unknown>;

  constructor(
    code: TwlinterErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TwlinterError";
    this.code = code;
    this.details = options?.details;
  }
}

export class UsageError extends TwlinterError {
  constructor(message: string) {
    super("USAGE", message);
    this.name = "UsageError";
  }
}

export class ConfigError extends TwlinterError {
  constructor(message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super("CONFIG", message, options);
    this.name = "ConfigError";
  }
}

export class ProjectError extends TwlinterError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("PROJECT", message, options);
    this.name = "ProjectError";
  }
}

export class CssPluginError extends TwlinterError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("CSS_LOAD", message, options);
    this.name = "CssPluginError";
  }
}

export class WorkerFailureError extends TwlinterError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("WORKER", message, options);
    this.name = "WorkerFailureError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): TwlinterErrorCode {
  return error instanceof TwlinterError ? error.code : "INTERNAL";
}
