export type ColorDecisionInput = {
  noColor?: boolean;
  forceColor?: boolean;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
};

/**
 * Decide whether ANSI styling should be emitted. Honors `--no-color`,
 * `--color`, `NO_COLOR`, `FORCE_COLOR`, `TERM=dumb`, and TTY detection.
 * Non-TTY pipes (agents, CI logs) never receive escape bytes by default.
 */
export function shouldUseColor(input: ColorDecisionInput = {}): boolean {
  if (input.noColor) return false;
  const env = input.env ?? process.env;
  const isTTY = input.isTTY ?? Boolean(process.stdout.isTTY);
  if (input.forceColor) return true;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  if (
    env.FORCE_COLOR !== undefined &&
    env.FORCE_COLOR !== "" &&
    env.FORCE_COLOR !== "0" &&
    env.FORCE_COLOR !== "false"
  ) {
    return true;
  }
  if (env.FORCE_COLOR === "0" || env.FORCE_COLOR === "false") return false;
  return isTTY;
}

export type AnsiOptions = { color: boolean };

export function makeAnsi(color: boolean): Record<string, string> {
  if (!color) {
    return new Proxy({} as Record<string, string>, {
      get: () => "",
    });
  }
  return {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    red: "\x1b[31m",
    yellow: "\x1b[33m",
    green: "\x1b[32m",
    cyan: "\x1b[36m",
    gray: "\x1b[90m",
  };
}
