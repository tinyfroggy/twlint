import { dispatchDaemonRequest, type DaemonOptions } from "./daemon.js";
import { errorMessage } from "./core/errors.js";

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "twlinter_lint",
    description:
      "Lint Tailwind CSS classes in a project or explicit files. Returns structured diagnostics, execution status, skipped files/rules and whether fixes are applicable. Read-only unless fix=true is explicitly passed.",
    inputSchema: {
      type: "object",
      properties: {
        rootDir: { type: "string", description: "Project root (defaults to server cwd)" },
        files: { type: "array", items: { type: "string" }, description: "Explicit files/globs" },
        changed: { type: "boolean" },
        staged: { type: "boolean" },
        dryRun: { type: "boolean" },
        fix: { type: "boolean", description: "Apply safe fixes (explicit opt-in)" },
        noConfig: { type: "boolean" },
        configPath: { type: "string" },
        cache: { type: "boolean" },
        workers: { type: "number" },
        noBaseline: { type: "boolean" },
        baselinePath: { type: "string" },
      },
    },
  },
  {
    name: "twlinter_rules",
    description: "List twlinter rules with capabilities, defaults and option schemas.",
    inputSchema: {
      type: "object",
      properties: {
        rootDir: { type: "string" },
        noConfig: { type: "boolean" },
      },
    },
  },
  {
    name: "twlinter_doctor",
    description:
      "Check the detected Tailwind project, design-system health and which rules can run.",
    inputSchema: {
      type: "object",
      properties: { rootDir: { type: "string" } },
    },
  },
];

function callTool(
  name: string,
  args: Record<string, unknown>,
  options: DaemonOptions,
): Promise<unknown> {
  switch (name) {
    case "twlinter_lint":
      return dispatchDaemonRequest({ method: "lint", params: args }, options).then(unwrap);
    case "twlinter_rules":
      return dispatchDaemonRequest({ method: "rules", params: args }, options).then(unwrap);
    case "twlinter_doctor":
      return dispatchDaemonRequest({ method: "doctor", params: args }, options).then(unwrap);
    default:
      return Promise.reject(new Error(`Unknown tool: ${name}`));
  }
}

function unwrap(response: Awaited<ReturnType<typeof dispatchDaemonRequest>>): unknown {
  if (!response.ok) throw new Error(response.error?.message ?? "twlinter request failed");
  return response.result;
}

/** Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). */
export async function runMcpServer(
  options: DaemonOptions & { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<number> {
  const input = (options.input ?? process.stdin) as import("node:stream").Readable;
  const output = (options.output ?? process.stdout) as import("node:stream").Writable;
  let buffer = "";
  let queue = Promise.resolve();

  const send = (response: JsonRpcResponse): void => {
    output.write(`${JSON.stringify(response)}\n`);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const handle = async (request: JsonRpcRequest): Promise<JsonRpcResponse | null> => {
    const id = request.id ?? null;
    if (request.method.startsWith("notifications/")) return null;
    try {
      switch (request.method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "twlinter", version: "0.9.0" },
            },
          };
        case "ping":
          return { jsonrpc: "2.0", id, result: {} };
        case "tools/list":
          return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
        case "tools/call": {
          const params = request.params ?? {};
          const name = typeof params.name === "string" ? params.name : "";
          const args =
            typeof params.arguments === "object" && params.arguments !== null
              ? (params.arguments as Record<string, unknown>)
              : {};
          try {
            const result = await callTool(name, args, options);
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
                isError: false,
              },
            };
          } catch (error) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: errorMessage(error) }],
                isError: true,
              },
            };
          }
        }
        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${request.method}` },
          };
      }
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: errorMessage(error) },
      };
    }
  };

  await new Promise<void>((resolve) => {
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string | Buffer) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        queue = queue.then(async () => {
          let request: JsonRpcRequest;
          try {
            const parsed: unknown = JSON.parse(line);
            if (
              typeof parsed !== "object" ||
              parsed === null ||
              Array.isArray(parsed) ||
              typeof (parsed as { method?: unknown }).method !== "string"
            ) {
              send({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Request" },
              });
              return;
            }
            request = parsed as JsonRpcRequest;
          } catch (error) {
            send({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: `Parse error: ${errorMessage(error)}` },
            });
            return;
          }
          const response = await handle(request);
          if (response) send(response);
        });
      }
    });
    input.on("end", () => {
      queue
        .then(() => {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
          resolve();
        })
        .catch(() => resolve());
    });
    input.on("error", () => resolve());
  });
  await queue.catch(() => {});
  return 0;
}
