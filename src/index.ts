import { createRequire } from "node:module";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { Agent } from "@cursor/sdk";
import type { AgentOptions, ModelSelection, RunError } from "@cursor/sdk";
import { z } from "zod";
import "dotenv/config";

// ── Env validation ────────────────────────────────────────────────────────────

const apiKey = process.env.CURSOR_API_KEY;
if (!apiKey) {
  console.error("[cursor-mcp] Missing CURSOR_API_KEY. Set it in .env or your shell.");
  process.exit(1);
}

// The SDK's local runs need a ripgrep binary. It ships in the platform package
// (@cursor/sdk-<platform>-<arch>); without this path, every local run that
// touches a repo with a .gitignore ends with status "error".
if (!process.env.CURSOR_RIPGREP_PATH) {
  try {
    const require = createRequire(import.meta.url);
    process.env.CURSOR_RIPGREP_PATH = require.resolve(
      `@cursor/sdk-${process.platform}-${process.arch}/bin/rg`
    );
  } catch {
    console.error("[cursor-mcp] Could not locate the ripgrep binary. Set CURSOR_RIPGREP_PATH.");
  }
}

const executionMode = (process.env.CURSOR_EXECUTION_MODE ?? "local") as "local" | "cloud";

// Model IDs come from Cursor.models.list(); override via env when Cursor retires one.
const COMPOSER_MODEL_ID = process.env.CURSOR_COMPOSER_MODEL ?? "composer-2.5";
const GROK_MODEL_ID = process.env.CURSOR_GROK_MODEL ?? "grok-4.7";

type GrokEffort = "low" | "medium" | "high" | "xhigh";

const USAGE_LIMIT_ERROR = /out of usage|usage limit|increase your limit/i;

// ── Tool input schemas ────────────────────────────────────────────────────────

const WriteCodeSchema = z.object({
  task: z.string().min(1, "task is required"),
  workingDirectory: z.string().optional(),
  files: z.array(z.string()).optional(),
  context: z.string().optional(),
  model: z.enum(["composer", "grok"]).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
});

const EditCodeSchema = z.object({
  task: z.string().min(1, "task is required"),
  targetFile: z.string().min(1, "targetFile is required"),
  workingDirectory: z.string().optional(),
  context: z.string().optional(),
  model: z.enum(["composer", "grok"]).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function resolveModel(
  model: "composer" | "grok" | undefined,
  effort: GrokEffort | undefined
): ModelSelection {
  const selected = model ?? "composer";
  if (selected === "composer") {
    return {
      id: COMPOSER_MODEL_ID,
      params: [{ id: "fast", value: "false" }],
    };
  }
  const grokEffort = effort ?? "medium";
  return {
    id: GROK_MODEL_ID,
    params: [
      { id: "reasoning_effort", value: grokEffort },
      { id: "fast", value: "false" },
    ],
  };
}

function agentOptions(cwd: string, model: ModelSelection): AgentOptions {
  const base: AgentOptions = {
    apiKey,
    model,
  };
  // cloud mode does not accept cwd; local mode does
  return executionMode === "cloud"
    ? { ...base, cloud: {} }
    : { ...base, local: { cwd } };
}

function buildPrompt(parts: {
  task: string;
  files?: string[];
  context?: string;
  targetFile?: string;
}): string {
  const sections: string[] = [parts.task];
  if (parts.targetFile) sections.push(`\nTarget file: ${parts.targetFile}`);
  if (parts.files?.length)
    sections.push(`\nRelevant files:\n${parts.files.map((f) => `- ${f}`).join("\n")}`);
  if (parts.context) sections.push(`\nContext:\n${parts.context}`);
  return sections.join("\n");
}

// The SDK reports "Premature close" when the HTTP/2 stream to Cursor's backend
// drops right after the agent's final message; the turn is complete and edits
// are on disk, only the FINISHED status was lost.
const TEARDOWN_ERROR = /Premature close/i;

function formatRunError(err: RunError | undefined): string {
  if (!err) {
    return "no error detail from the SDK";
  }
  if (err.code) {
    return `[${err.code}] ${err.message}`;
  }
  return err.message;
}

// Agent.create + send + stream + wait (instead of Agent.prompt) so we can see
// the assistant text and the error detail.
async function runAgent(prompt: string, cwd: string, model: ModelSelection): Promise<string> {
  const agent = await Agent.create(agentOptions(cwd, model));
  try {
    const run = await agent.send(prompt);
    let lastEvent: string | undefined;
    let finalText = "";
    let streamError: string | undefined;

    try {
      for await (const message of run.stream()) {
        if (message.type === "assistant") {
          if (lastEvent !== "assistant") {
            finalText = "";
          }
          for (const block of message.message.content) {
            if (block.type === "text") {
              finalText += block.text;
            }
          }
          lastEvent = "assistant";
        } else if (
          message.type === "tool_call" ||
          message.type === "thinking" ||
          message.type === "user" ||
          message.type === "task"
        ) {
          lastEvent = message.type;
        }
      }
    } catch (err) {
      streamError = err instanceof Error ? err.message : String(err);
    }

    const result = await run.wait();
    if (result.status === "error") {
      let cause = formatRunError(result.error ?? run.error);
      if (streamError) {
        cause += ` (stream: ${streamError})`;
      }
      if (
        TEARDOWN_ERROR.test(cause) &&
        lastEvent === "assistant" &&
        finalText.trim() !== ""
      ) {
        console.error(
          `[cursor-mcp] ${model.id} run ${result.id} ended with "${cause}" after its final message; treating as completed`
        );
        return `${finalText}\n\n[cursor-mcp] Note: the run ended with "${cause}" right after the agent's final message (a known Cursor SDK stream teardown error). The turn completed and edits are on disk; verify them as usual.`;
      }
      let failureMessage =
        `${model.id} run failed (id=${result.id}): ${cause}` +
        (lastEvent ? `; last event before failure: ${lastEvent}` : "");
      if (/retired/i.test(cause)) {
        failureMessage +=
          " (model retired by Cursor: set CURSOR_COMPOSER_MODEL / CURSOR_GROK_MODEL to a current id from Cursor.models.list())";
      }
      throw new Error(failureMessage);
    }
    return result.result ?? (finalText || `Run completed with status: ${result.status}`);
  } finally {
    agent.close();
  }
}

async function runAgentWithUsageFallback(
  prompt: string,
  cwd: string,
  model: ModelSelection,
  requestedGrok: boolean
): Promise<string> {
  try {
    return await runAgent(prompt, cwd, model);
  } catch (err) {
    if (!requestedGrok) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (!USAGE_LIMIT_ERROR.test(message)) {
      throw err;
    }
    console.error(`[cursor-mcp] Grok usage limit hit, retrying with ${COMPOSER_MODEL_ID}:`, message);
    const composerModel = resolveModel("composer", undefined);
    const output = await runAgent(prompt, cwd, composerModel);
    return `[cursor-mcp] Grok hit its usage limit; this run used ${COMPOSER_MODEL_ID} instead.\n\n${output}`;
  }
}

// ── MCP Server ────────────────────────────────────────────────────────────────

const server = new Server(
  { name: "cursor-coder", version: "1.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "cursor_write_code",
      description:
        "Delegate ALL code generation to a Cursor agent. Use this whenever new files or new code needs to be written. Never write code yourself - always call this tool. Pick `model` based on task difficulty: default to \"composer\" for typical, well-specified work; use \"grok\" with appropriate `effort` for complex/high-stakes work.",
      inputSchema: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description:
              "Clear description of what to build. Be specific: file names, exports, behavior.",
          },
          workingDirectory: {
            type: "string",
            description: "Absolute path to the project root. Defaults to the server's cwd.",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Existing file paths Composer should read for context.",
          },
          context: {
            type: "string",
            description:
              "Architectural decisions, interfaces, or constraints Composer must respect.",
          },
          model: {
            type: "string",
            enum: ["composer", "grok"],
            description:
              'Which Cursor agent runs the task: "composer" = Composer 2.5, fast and reliable for well-specified, mechanical tasks; "grok" = Grok 4.7, more capable for complex reasoning, tricky refactors, or architecture-sensitive work - costs more compute, so reserve for tasks that need it.',
          },
          effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh"],
            description:
              'Only applies when model is "grok" (low/medium/high/xhigh, default medium - raise to "high" or "xhigh" for the hardest tasks).',
          },
        },
        required: ["task"],
      },
    },
    {
      name: "cursor_edit_code",
      description:
        "Delegate ALL code edits to a Cursor agent. Use this when modifying an existing file. Never edit code yourself - always call this tool. Pick `model` based on task difficulty: default to \"composer\" for typical, well-specified work; use \"grok\" with appropriate `effort` for complex/high-stakes work.",
      inputSchema: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description: "What needs to change and why.",
          },
          targetFile: {
            type: "string",
            description: "Path to the file that needs editing.",
          },
          workingDirectory: {
            type: "string",
            description: "Absolute path to the project root.",
          },
          context: {
            type: "string",
            description: "Related types, interfaces, or constraints Composer must respect.",
          },
          model: {
            type: "string",
            enum: ["composer", "grok"],
            description:
              'Which Cursor agent runs the task: "composer" = Composer 2.5, fast and reliable for well-specified, mechanical tasks; "grok" = Grok 4.7, more capable for complex reasoning, tricky refactors, or architecture-sensitive work - costs more compute, so reserve for tasks that need it.',
          },
          effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh"],
            description:
              'Only applies when model is "grok" (low/medium/high/xhigh, default medium - raise to "high" or "xhigh" for the hardest tasks).',
          },
        },
        required: ["task", "targetFile"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  try {
    if (name === "cursor_write_code") {
      const input = WriteCodeSchema.parse(args);
      const cwd = input.workingDirectory ?? process.cwd();
      const model = resolveModel(input.model, input.effort);
      const requestedGrok = (input.model ?? "composer") === "grok";
      const prompt = buildPrompt({ task: input.task, files: input.files, context: input.context });

      console.error(`[cursor-mcp] cursor_write_code → ${model.id} in ${cwd}`);
      const output = await runAgentWithUsageFallback(prompt, cwd, model, requestedGrok);
      return { content: [{ type: "text", text: output }] };
    }

    if (name === "cursor_edit_code") {
      const input = EditCodeSchema.parse(args);
      const cwd = input.workingDirectory ?? process.cwd();
      const model = resolveModel(input.model, input.effort);
      const requestedGrok = (input.model ?? "composer") === "grok";
      const prompt = buildPrompt({
        task: input.task,
        targetFile: input.targetFile,
        context: input.context,
      });

      console.error(`[cursor-mcp] cursor_edit_code → ${model.id} editing ${input.targetFile}`);
      const output = await runAgentWithUsageFallback(prompt, cwd, model, requestedGrok);
      return { content: [{ type: "text", text: output }] };
    }

    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
  } catch (err) {
    if (err instanceof z.ZodError) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid arguments: ${err.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join(", ")}`
      );
    }
    if (err instanceof McpError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[cursor-mcp] Error in ${name}:`, message);
    throw new McpError(ErrorCode.InternalError, `Cursor agent failed: ${message}`);
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  `[cursor-mcp] Server running - ${COMPOSER_MODEL_ID} / ${GROK_MODEL_ID} ready as sub-agents.`
);
