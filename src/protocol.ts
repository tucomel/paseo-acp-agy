import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { saveBase64Image } from "./attachments.js";
import { isWindowsBatchScript, resolveDefaultAgyBinary } from "./antigravity-process.js";

const execFileAsync = promisify(execFile);

export interface AgyInitEvent {
  event: "init";
  conversation_id: string;
  init: {
    cwd?: string;
    tools?: string[];
    permission_mode?: string;
    model?: string;
    [key: string]: unknown;
  };
}

export interface AgyStepUpdateEvent {
  event: "step_update";
  step_update: {
    conversation_id: string;
    step_index: number;
    state: "ACTIVE" | "DONE" | "ERROR";
    step_type: "user_input" | "agent_response" | "tool" | "thought" | string;
    text_delta?: string;
    duration_seconds?: number;
    tool_name?: string;
    tool_info?: {
      name: string;
      parameters?: Record<string, unknown>;
      output?: string;
      error?: {
        type?: string;
        message?: string;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      thinking_tokens?: number;
      cache_read_tokens?: number;
      total_tokens?: number;
    };
    [key: string]: unknown;
  };
}

export interface AgyResultEvent {
  event: "result";
  result: {
    conversation_id: string;
    status: "SUCCESS" | "ERROR";
    response: string;
    error?: string;
    duration_seconds?: number;
    num_turns?: number;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      thinking_tokens?: number;
      cache_read_tokens?: number;
      total_tokens?: number;
    };
    [key: string]: unknown;
  };
}

export type AgyIncomingEvent = AgyInitEvent | AgyStepUpdateEvent | AgyResultEvent;

export interface AgyStreamInputUserMessage {
  event: "user";
  message: {
    content: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
  };
}

export type RequestId = string | number;

export interface JsonRpcRequest<T = unknown> {
  jsonrpc: "2.0";
  id: RequestId;
  method: string;
  params?: T;
}

export interface JsonRpcNotification<T = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: T;
}

export interface JsonRpcSuccessResponse<T = unknown> {
  jsonrpc: "2.0";
  id: RequestId;
  result: T;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: RequestId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

// ACP wire methods use snake_case. The aliases retain the public method names
// accepted by the adapter before the hardening work so existing clients do not
// lose compatibility.
export const ACP_METHODS = {
  INITIALIZE: "initialize",
  SESSION_NEW: "session/new",
  SESSION_NEW_ALIAS: "newSession",
  SESSION_LOAD: "session/load",
  SESSION_LOAD_ALIAS: "loadSession",
  SESSION_RESUME: "session/resume",
  SESSION_RESUME_ALIAS: "unstable_resumeSession",
  SESSION_LIST: "session/list",
  SESSION_LIST_CAMEL: "session/listSessions",
  SESSION_LIST_ALIAS: "sessionList",
  SESSION_FORK: "session/fork",
  SESSION_FORK_ALIAS: "forkSession",
  SESSION_PROMPT: "session/prompt",
  SESSION_PROMPT_ALIAS: "prompt",
  SESSION_CANCEL: "session/cancel",
  SESSION_CANCEL_ALIAS: "cancel",
  SESSION_CLOSE: "session/close",
  SESSION_CLOSE_ALIAS: "unstable_closeSession",
  SESSION_SET_MODE: "session/set_mode",
  SESSION_SET_MODE_CAMEL: "session/setMode",
  SESSION_SET_MODE_ALIAS: "setSessionMode",
  SESSION_SET_MODEL: "session/set_model",
  SESSION_SET_MODEL_CAMEL: "session/setModel",
  SESSION_SET_MODEL_ALIAS: "unstable_setSessionModel",
  SESSION_SET_CONFIG_OPTION: "session/set_config_option",
  SESSION_SET_CONFIG_OPTION_CAMEL: "session/setConfigOption",
  SESSION_SET_CONFIG_OPTION_ALIAS: "setSessionConfigOption",
  SESSION_UPDATE: "session/update",
} as const;

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
  _meta?: Record<string, unknown> | null;
}

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export function mapToolNameToKind(toolName: string): ToolKind {
  const name = toolName.toLowerCase();
  if (
    name.includes("search") ||
    name.includes("grep") ||
    name.includes("find") ||
    name === "search_web" ||
    name === "grep_search" ||
    name === "find_by_name"
  ) return "search";
  if (
    name.includes("read") ||
    name.includes("view") ||
    name.includes("list") ||
    name === "view_file" ||
    name === "read_file" ||
    name === "list_dir"
  ) return "read";
  if (
    name.includes("write") ||
    name.includes("replace") ||
    name.includes("edit") ||
    name.includes("sed") ||
    name === "write_to_file" ||
    name === "replace_file_content" ||
    name === "multi_replace_file_content"
  ) return "edit";
  if (
    name.includes("command") ||
    name.includes("terminal") ||
    name.includes("execute") ||
    name.includes("subagent") ||
    name === "run_command"
  ) return "execute";
  if (
    name.includes("url") ||
    name.includes("browser")
  ) return "fetch";
  return "other";
}

export const REVIEW_LINE_MARKERS = { add: "+", remove: "-", context: " " } as const;

function padLineNumber(lineNumber: number | null | undefined): string {
  return (lineNumber?.toString() ?? "-").padStart(2);
}

export function formatReviewBlock(b: Record<string, unknown>): string {
  const mode = b.mode as string | undefined;
  const baseRef = b.baseRef as string | undefined;
  const cwd = (b.cwd as string | undefined) || "";
  const scope = mode === "base" && baseRef ? `diff against ${baseRef}` : "uncommitted changes";
  const lines: string[] = [`Code review (${scope}${cwd ? ` in ${cwd}` : ""}):`];
  const comments = Array.isArray(b.comments) ? (b.comments as Array<Record<string, any>>) : [];
  comments.forEach((comment, index) => {
    lines.push(
      "",
      `Comment ${index + 1}: ${comment.filePath}:${comment.side}:${comment.lineNumber}`,
      comment.body || "",
      comment.context?.hunkHeader || ""
    );
    const target = comment.context?.targetLine;
    const diffLines = Array.isArray(comment.context?.lines) ? comment.context.lines : [];
    for (const line of diffLines) {
      const isTarget =
        target &&
        line.oldLineNumber === target.oldLineNumber &&
        line.newLineNumber === target.newLineNumber &&
        line.type === target.type &&
        line.content === target.content;
      const prefix = isTarget ? "> " : "  ";
      const oldLn = padLineNumber(line.oldLineNumber);
      const newLn = padLineNumber(line.newLineNumber);
      const marker = (REVIEW_LINE_MARKERS as any)[line.type] || " ";
      lines.push(`${prefix}${oldLn} ${newLn} ${marker}${line.content}`);
    }
  });
  return lines.join("\n");
}

export function formatIssueBlock(b: Record<string, unknown>): string {
  const number = b.number;
  const title = b.title || "";
  const url = b.url || "";
  const body = typeof b.body === "string" ? b.body.trim() : "";
  const header = `Issue #${number}: ${title}${url ? `\nURL: ${url}` : ""}`;
  return body ? `${header}\n\n${body}` : header;
}

export function formatPullRequestBlock(b: Record<string, unknown>): string {
  const number = b.number;
  const title = b.title || "";
  const url = b.url || "";
  const head = b.headRefName;
  const base = b.baseRefName;
  const refs = head && base ? ` (${head} -> ${base})` : "";
  const header = `Pull Request #${number}: ${title}${refs}${url ? `\nURL: ${url}` : ""}`;
  const body = typeof b.body === "string" ? b.body.trim() : "";
  return body ? `${header}\n\n${body}` : header;
}

export function formatUploadedFileBlock(b: Record<string, unknown>): string {
  const fileName = b.fileName || (typeof b.path === "string" ? path.basename(b.path) : "file");
  const mimeType = b.mimeType ? ` (${b.mimeType})` : "";
  return `[Attached File: ${fileName}${mimeType}]\nPath: ${b.path}`;
}

function findStartingLabel(remaining: string, sortedLabels: string[]): string | null {
  for (const label of sortedLabels) {
    if (
      remaining === label ||
      remaining.startsWith(label + ",") ||
      remaining.startsWith(label + ", ")
    ) {
      return label;
    }
  }
  return null;
}

function findNextLabelIndex(remaining: string, sortedLabels: string[]): number {
  let nextKnownIdx = -1;
  for (const label of sortedLabels) {
    const idxCommaSpace = remaining.indexOf(", " + label);
    const idxComma = remaining.indexOf("," + label);
    let candidateIdx = -1;
    let sepLen = 1;
    if (idxCommaSpace !== -1 && (idxComma === -1 || idxCommaSpace <= idxComma)) {
      candidateIdx = idxCommaSpace;
      sepLen = 2;
    } else if (idxComma !== -1) {
      candidateIdx = idxComma;
      sepLen = 1;
    }
    if (candidateIdx !== -1 && (nextKnownIdx === -1 || candidateIdx < nextKnownIdx)) {
      nextKnownIdx = candidateIdx + sepLen;
    }
  }
  return nextKnownIdx;
}

export function decodeMultiSelectString(rawValue: string, knownLabels?: Set<string>): string[] {
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  if (!knownLabels || knownLabels.size === 0) {
    return trimmed
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  if (knownLabels.has(trimmed)) {
    return [trimmed];
  }

  const sortedLabels = [...knownLabels].sort((a, b) => b.length - a.length);
  const results: string[] = [];
  let remaining = trimmed;

  while (remaining.length > 0) {
    const matched = findStartingLabel(remaining, sortedLabels);
    if (matched !== null) {
      results.push(matched);
      remaining = remaining.slice(matched.length).replace(/^,\s*/, "").trim();
      continue;
    }

    const nextKnownIdx = findNextLabelIndex(remaining, sortedLabels);
    if (nextKnownIdx !== -1) {
      const prefixPart = remaining.slice(0, nextKnownIdx).trim();
      if (prefixPart) {
        for (const part of prefixPart
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)) {
          results.push(part);
        }
      }
      remaining = remaining.slice(nextKnownIdx).replace(/^,\s*/, "").trim();
    } else {
      for (const part of remaining
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        results.push(part);
      }
      break;
    }
  }

  return results;
}

export function extractPromptText(promptInput: unknown): string {
  if (typeof promptInput === "string") {
    const trimmed = promptInput.trim();
    return trimmed || "Please continue.";
  }

  const textParts: string[] = [];
  const imagePaths: string[] = [];

  const processBlock = (block: unknown) => {
    if (!block) return;
    if (typeof block === "string") {
      if (block.trim()) textParts.push(block.trim());
      return;
    }
    if (typeof block !== "object") return;

    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
      const ext = b.externalResource as { title?: string; url?: string } | undefined;
      const title = (typeof b.title === "string" && b.title.trim()) || ext?.title || "";
      const url = ext?.url ? ` (${ext.url})` : "";
      if (title || url) {
        textParts.push(`[${title || "Context"}${url}]\n${b.text.trim()}`);
      } else {
        textParts.push(b.text.trim());
      }
      return;
    }
    if (b.type === "review") {
      textParts.push(formatReviewBlock(b));
      return;
    }
    if (b.type === "github_issue" || b.type === "forge_issue") {
      textParts.push(formatIssueBlock(b));
      return;
    }
    if (b.type === "github_pr" || b.type === "forge_change_request") {
      textParts.push(formatPullRequestBlock(b));
      return;
    }
    if (b.type === "uploaded_file") {
      textParts.push(formatUploadedFileBlock(b));
      return;
    }
    if (b.type === "image") {
      if (typeof b.uri === "string" && b.uri.startsWith("file://")) {
        try {
          imagePaths.push(fileURLToPath(b.uri));
        } catch {
          logger.warn("Ignoring invalid file:// image URI");
        }
      } else if (typeof b.path === "string" && b.path.trim()) {
        imagePaths.push(b.path.trim());
      } else if (typeof b.data === "string" && b.data.length > 0) {
        const mime = typeof b.mimeType === "string" ? b.mimeType : "image/png";
        const savedPath = saveBase64Image(b.data, mime);
        if (savedPath) imagePaths.push(savedPath);
      }
      return;
    }
    if (b.type === "resource_link" && typeof b.uri === "string") {
      textParts.push(`[Resource: ${b.uri}]`);
    } else if (typeof b.content === "string" && b.content.trim()) {
      textParts.push(b.content.trim());
    }
  };

  if (Array.isArray(promptInput)) {
    for (const item of promptInput) processBlock(item);
  } else {
    processBlock(promptInput);
  }

  const imageInstructions = imagePaths.map(
    (imgPath) =>
      `[Attached Image: ${imgPath}]\n(The user attached an image saved at "${imgPath}". Please inspect and view it using the \`view_file\` tool with AbsolutePath="${imgPath}".)`
  );

  if (textParts.length > 0) {
    if (imageInstructions.length > 0) {
      return `${textParts.join("\n\n")}\n\n${imageInstructions.join("\n\n")}`;
    }
    return textParts.join("\n\n");
  }
  if (imageInstructions.length > 0) {
    return `Please inspect and analyze the attached image(s) using the \`view_file\` tool.\n\n${imageInstructions.join("\n\n")}`;
  }
  return "Please continue.";
}

export interface ModelDefinition {
  modelId: string;
  name: string;
  description?: string;
  supportedEfforts: string[];
  contextWindowMaxTokens?: number;
}

export interface ModelPricing {
  inputCostPerM: number;
  outputCostPerM: number;
  cachedInputCostPerM: number;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  "gemini-4-neon": { inputCostPerM: 1.25, outputCostPerM: 5.00, cachedInputCostPerM: 0.3125 },
  "gemini-4-carbon": { inputCostPerM: 0.15, outputCostPerM: 0.60, cachedInputCostPerM: 0.0375 },
  "gemini-4-hydrogen": { inputCostPerM: 0.50, outputCostPerM: 2.00, cachedInputCostPerM: 0.125 },
  "gemini-pro-orchestrator-neon": { inputCostPerM: 1.25, outputCostPerM: 5.00, cachedInputCostPerM: 0.3125 },
  "gemini-pro-orchestrator": { inputCostPerM: 0.50, outputCostPerM: 2.00, cachedInputCostPerM: 0.125 },
  "gemini-pro-orchestrator-argon": { inputCostPerM: 1.25, outputCostPerM: 5.00, cachedInputCostPerM: 0.3125 },
  "gemini-4-argon": { inputCostPerM: 1.25, outputCostPerM: 5.00, cachedInputCostPerM: 0.3125 },
  "gemini-3.8-flash": { inputCostPerM: 0.10, outputCostPerM: 0.40, cachedInputCostPerM: 0.025 },
  "gemini-3.7-flash": { inputCostPerM: 0.10, outputCostPerM: 0.40, cachedInputCostPerM: 0.025 },
  "gemini-3.6-flash": { inputCostPerM: 0.10, outputCostPerM: 0.40, cachedInputCostPerM: 0.025 },
  "gemini-3.1-pro": { inputCostPerM: 1.25, outputCostPerM: 5.00, cachedInputCostPerM: 0.3125 },
  "claude-opus-5-5": { inputCostPerM: 15.00, outputCostPerM: 75.00, cachedInputCostPerM: 1.50 },
  "claude-sonnet-5-5": { inputCostPerM: 3.00, outputCostPerM: 15.00, cachedInputCostPerM: 0.30 },
  "claude-sonnet-4-6": { inputCostPerM: 3.00, outputCostPerM: 15.00, cachedInputCostPerM: 0.30 },
  "claude-opus-4-6-thinking": { inputCostPerM: 15.00, outputCostPerM: 75.00, cachedInputCostPerM: 1.50 },
  "gpt-oss-120b": { inputCostPerM: 0.15, outputCostPerM: 0.60, cachedInputCostPerM: 0.0375 },
};

export const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "gemini-4-neon": 1_048_576,
  "gemini-4-carbon": 1_048_576,
  "gemini-4-hydrogen": 1_048_576,
  "gemini-pro-orchestrator-neon": 1_048_576,
  "gemini-pro-orchestrator": 1_048_576,
  "gemini-pro-orchestrator-argon": 1_048_576,
  "gemini-4-argon": 1_048_576,
  "gemini-3.8-flash": 1_048_576,
  "gemini-3.7-flash": 1_048_576,
  "gemini-3.6-flash": 1_048_576,
  "gemini-3.1-pro": 2_097_152,
  "claude-opus-5-5": 200_000,
  "claude-sonnet-5-5": 200_000,
  "claude-sonnet-4-6": 200_000,
  "claude-opus-4-6-thinking": 200_000,
  "gpt-oss-120b": 128_000,
};

function stripEffortSuffix(modelId: string): string {
  return modelId.replace(/^antigravity\//i, "").replace(/-(xhigh|max|high|medium|low)$/i, "");
}

export function getModelContextWindow(modelId?: string): number {
  if (!modelId) return 1_048_576;
  const clean = stripEffortSuffix(modelId);
  if (MODEL_CONTEXT_WINDOWS[clean]) return MODEL_CONTEXT_WINDOWS[clean];

  const lower = clean.toLowerCase();
  if (lower.includes("neon") || lower.includes("carbon") || lower.includes("hydrogen") || lower.includes("argon")) {
    return 1_048_576;
  }
  if (lower.includes("orchestrator")) return 1_048_576;
  if (lower.includes("pro")) return 2_097_152;
  if (lower.includes("claude")) return 200_000;
  if (lower.includes("gpt")) return 128_000;
  if (lower.includes("flash")) return 1_048_576;

  return 1_048_576;
}

export function getModelPricing(modelId?: string): ModelPricing | null {
  if (!modelId) return null;
  const clean = stripEffortSuffix(modelId);
  if (MODEL_PRICING[clean]) return MODEL_PRICING[clean];

  const lower = clean.toLowerCase();
  if (lower.includes("neon")) return MODEL_PRICING["gemini-4-neon"];
  if (lower.includes("carbon")) return MODEL_PRICING["gemini-4-carbon"];
  if (lower.includes("hydrogen")) return MODEL_PRICING["gemini-4-hydrogen"];
  if (lower.includes("argon")) return MODEL_PRICING["gemini-4-argon"];
  if (lower.includes("orchestrator")) return MODEL_PRICING["gemini-pro-orchestrator"];
  if (lower.includes("opus")) return MODEL_PRICING["claude-opus-5-5"];
  if (lower.includes("claude") || lower.includes("sonnet")) return MODEL_PRICING["claude-sonnet-5-5"];
  if (lower.includes("pro")) return MODEL_PRICING["gemini-3.1-pro"];
  if (lower.includes("flash")) return MODEL_PRICING["gemini-3.8-flash"];
  if (lower.includes("gpt-oss")) return MODEL_PRICING["gpt-oss-120b"];

  return null;
}

// Keep costs at full JavaScript floating-point precision. Rounding happens
// only when values are serialized for the UI so micro-costs accumulate.
export function calculateUsageCostUsd(
  modelId: string = "gemini-4-neon",
  inputTokens: number = 0,
  outputTokens: number = 0,
  cachedInputTokens: number = 0
): number {
  const pricing = getModelPricing(modelId);
  if (!pricing) return 0;
  const inputCost = (inputTokens / 1_000_000) * pricing.inputCostPerM;
  const outputCost = (outputTokens / 1_000_000) * pricing.outputCostPerM;
  const cachedCost = (cachedInputTokens / 1_000_000) * pricing.cachedInputCostPerM;
  return inputCost + outputCost + cachedCost;
}

export function roundUsageCostUsd(costUsd: number, decimals: number = 6): number {
  const factor = 10 ** decimals;
  return Math.round(costUsd * factor) / factor;
}

export interface QuotaWindow {
  id: string;
  label: string;
  usedPct: number;
  remainingPct: number;
  resetsAt: string | null;
  tone: "ok" | "warning" | "danger" | "default";
}

export function deriveUsageTone(usedPct: number): "ok" | "warning" | "danger" | "default" {
  if (usedPct >= 90) return "danger";
  if (usedPct >= 75) return "warning";
  return "ok";
}

export function parseAgyQuotaOutput(raw: string): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const lines = raw.split(/[\r\n]+/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.toLowerCase().startsWith("quota:")) continue;

    let scope = "";
    let limitType = "";
    let remainingMatch: RegExpMatchArray | null = null;
    let resetsAt: string | null = null;

    const m = trimmed.match(/^(.*?)\s{2,}(.*?)\s+(\d+%)(?:\s+(.*))?$/i);
    if (m) {
      scope = m[1].trim();
      limitType = m[2].trim();
      remainingMatch = m[3].match(/(\d+)%/);
      resetsAt = m[4]?.trim() || null;
    } else {
      const parts = trimmed.split(/\t+|\s{2,}/).map((p) => p.trim());
      if (parts.length >= 3) {
        scope = parts[0];
        limitType = parts[1];
        remainingMatch = parts[2].match(/(\d+)%/);
        resetsAt = parts[3] || null;
      }
    }

    if (remainingMatch) {
      const remainingPct = parseInt(remainingMatch[1], 10);
      const usedPct = Math.max(0, Math.min(100, 100 - remainingPct));
      const isFiveHour = /session|five\s*hour|5-?hour|5h/i.test(limitType);
      const isWeekly = /week|7-?day/i.test(limitType);
      const isArgon = /argon/i.test(scope) || /argon/i.test(limitType);
      const isClaude = /claude|gpt/i.test(scope);
      const isGemini = (/gemini/i.test(scope) || !isClaude) && !isArgon;

      let id = isFiveHour ? "session" : isWeekly ? "weekly" : "quota";
      let label = isFiveHour ? "Session (5h)" : isWeekly ? "Weekly" : limitType;
      if (isArgon) {
        id = `argon_${id}`;
        label = `Gemini 4 Argon ${isFiveHour ? "Session (5h)" : isWeekly ? "Weekly" : limitType.replace(/^Gemini 4 Argon\s+/i, "")}`;
      } else if (!isGemini) {
        id = `claude_${id}`;
        label = `Claude ${label}`;
      }

      windows.push({
        id,
        label,
        usedPct,
        remainingPct,
        resetsAt,
        tone: deriveUsageTone(usedPct),
      });
    }
  }
  return windows;
}

export interface CreditsBalance {
  id: string;
  label: string;
  remaining: number;
  unit: "usd";
  tone: "ok" | "warning" | "danger" | "default";
}

export function parseAgyCreditsOutput(raw: string): CreditsBalance {
  const match = raw.match(/Remaining\s+credits\s+([\d.]+)/i);
  const remaining = match ? parseFloat(match[1]) : 0;
  return {
    id: "credits",
    label: "Credits",
    remaining,
    unit: "usd",
    tone: remaining > 0 ? "ok" : "default",
  };
}

export interface ProviderUsage {
  providerId: string;
  displayName: string;
  status: "available" | "unavailable";
  planLabel: string | null;
  windows: QuotaWindow[];
  balances: CreditsBalance[];
  details: Array<{ id: string; label: string; value: string }>;
  error: string | null;
}

let cachedProviderUsage: ProviderUsage | null = null;
let cachedProviderUsageBinaryPath: string | null = null;
let lastProviderUsageFetch = 0;
const PROVIDER_USAGE_CACHE_TTL_MS = 30_000;

function errorMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason || "unknown error");
}

function cacheProviderUsage(binaryPath: string, result: ProviderUsage, now: number): ProviderUsage {
  cachedProviderUsage = result;
  cachedProviderUsageBinaryPath = binaryPath;
  lastProviderUsageFetch = now;
  return result;
}

export function formatExecBinaryPath(binaryPath: string, shell?: boolean): string {
  const isWin = process.platform === "win32";
  const needsShell = shell ?? (isWin && isWindowsBatchScript(binaryPath));
  if (needsShell && isWin && binaryPath.includes(" ") && !binaryPath.startsWith('"')) {
    return `"${binaryPath}"`;
  }
  return binaryPath;
}

export interface ResolvedCommandExecution {
  cmd: string;
  shell: boolean;
}

export function resolveCommandExecution(binaryPath: string): ResolvedCommandExecution {
  const isBatch = process.platform === "win32" && isWindowsBatchScript(binaryPath);
  const cmd = isBatch && binaryPath.includes(" ") && !binaryPath.startsWith('"') ? `"${binaryPath}"` : binaryPath;
  return { cmd, shell: isBatch };
}

export async function fetchAntigravityUsage(
  binaryPath: string = "agy",
  force: boolean = false
): Promise<ProviderUsage> {
  const now = Date.now();
  if (
    !force &&
    cachedProviderUsage &&
    cachedProviderUsageBinaryPath === binaryPath &&
    now - lastProviderUsageFetch < PROVIDER_USAGE_CACHE_TTL_MS
  ) {
    return cachedProviderUsage;
  }

  const isBatch = process.platform === "win32" && (isWindowsBatchScript(binaryPath) || binaryPath === "agy");
  const cmd = isBatch && binaryPath.includes(" ") && !binaryPath.startsWith('"') ? `"${binaryPath}"` : binaryPath;
  try {
    const [usageResult, creditsResult] = await Promise.allSettled([
      execFileAsync(cmd, ["--print", "/usage"], {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        env: process.env,
        shell: isBatch,
        windowsHide: true,
      }),
      execFileAsync(cmd, ["--print", "/credits"], {
        timeout: 6_000,
        maxBuffer: 1024 * 1024,
        env: process.env,
        shell: isBatch,
        windowsHide: true,
      }),
    ]);

    const balances: CreditsBalance[] = [];
    if (creditsResult.status === "fulfilled") {
      const creditsOutput = creditsResult.value.stdout || creditsResult.value.stderr || "";
      if (creditsOutput.trim()) balances.push(parseAgyCreditsOutput(creditsOutput));
    }

    // /usage is the primary provider-availability probe. allSettled never
    // throws for an exec failure, so rejected results must be handled here.
    if (usageResult.status === "rejected") {
      if (cachedProviderUsage && cachedProviderUsage.status === "available" && cachedProviderUsageBinaryPath === binaryPath) {
        logger.warn("Transient failure in /usage; returning cached provider usage", { error: errorMessage(usageResult.reason) });
        return cachedProviderUsage;
      }
      const error = `Unable to fetch Antigravity quota: ${errorMessage(usageResult.reason)}`;
      logger.warn("Failed to fetch Antigravity provider usage", { error });
      return cacheProviderUsage(binaryPath, {
        providerId: "antigravity",
        displayName: "Antigravity",
        status: "unavailable",
        planLabel: null,
        windows: [],
        balances,
        details: [],
        error,
      }, now);
    }

    const quotaOutput = usageResult.value.stdout || usageResult.value.stderr || "";
    const windows = parseAgyQuotaOutput(quotaOutput);
    const partialError = creditsResult.status === "rejected"
      ? `Credits unavailable: ${errorMessage(creditsResult.reason)}`
      : null;

    return cacheProviderUsage(binaryPath, {
      providerId: "antigravity",
      displayName: "Antigravity",
      status: "available",
      planLabel: "Google Gemini",
      windows,
      balances,
      details: [],
      error: partialError,
    }, now);
  } catch (err) {
    const error = errorMessage(err);
    logger.warn("Failed to fetch Antigravity provider usage", { error });
    return cacheProviderUsage(binaryPath, {
      providerId: "antigravity",
      displayName: "Antigravity",
      status: "unavailable",
      planLabel: null,
      windows: [],
      balances: [],
      details: [],
      error,
    }, now);
  }
}

export const DEFAULT_MODEL = "gemini-4-neon";

export const ALL_THINKING_LEVELS: Record<string, { name: string; description: string }> = {
  low: { name: "Low", description: "Fast response with minimal reasoning latency" },
  medium: { name: "Medium", description: "Balanced reasoning effort and speed" },
  high: { name: "High", description: "Deep reasoning effort for complex tasks" },
  xhigh: { name: "XHigh", description: "Extra-high reasoning effort for the hardest tasks" },
  max: { name: "Max", description: "Maximum reasoning effort" },
};

export const FALLBACK_MODELS: ModelDefinition[] = [
  { modelId: "gemini-4-neon", name: "Gemini 4 Neon", description: "Google Gemini 4 Neon", supportedEfforts: ["high", "xhigh", "medium", "low"], contextWindowMaxTokens: 1_048_576 },
  { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon", description: "Google Gemini 4 Carbon", supportedEfforts: ["high", "medium", "low"], contextWindowMaxTokens: 1_048_576 },
  { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", description: "Google Gemini 4 Hydrogen", supportedEfforts: ["high", "xhigh", "medium", "low"], contextWindowMaxTokens: 1_048_576 },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", description: "Orchestrator (Neon)", supportedEfforts: [], contextWindowMaxTokens: 1_048_576 },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", description: "Orchestrator (Carbon)", supportedEfforts: [], contextWindowMaxTokens: 1_048_576 },
  { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)", description: "Orchestrator (Argon)", supportedEfforts: [], contextWindowMaxTokens: 1_048_576 },
  { modelId: "claude-opus-5-5", name: "Claude Opus 5.5", description: "Anthropic Claude Opus 5.5", supportedEfforts: ["high", "medium", "low"], contextWindowMaxTokens: 200_000 },
  { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", description: "Anthropic Claude Sonnet 5.5", supportedEfforts: ["high", "medium", "low"], contextWindowMaxTokens: 200_000 },
];

export const RETIRED_MODEL_MIGRATIONS: Record<string, string[]> = {
  "gemini-4-argon": ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"],
  "gemini-3.8-flash": ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"],
  "gemini-3.7-flash": ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"],
  "gemini-3.6-flash": ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"],
  "gemini-3.1-pro": ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"],
  "claude-sonnet-4-6": ["claude-sonnet-5-5", "claude-opus-5-5", "gemini-4-neon"],
  "claude-opus-4-6-thinking": ["claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-neon"],
  "gpt-oss-120b": ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"],
};

export function resolveCompatibleModel(
  modelId: string,
  availableModels: ModelDefinition[]
): { model: ModelDefinition | null; migratedFrom?: string } {
  const exact = availableModels.find((candidate) => candidate.modelId === modelId);
  if (exact) {
    return { model: exact };
  }

  const migrationTargets = RETIRED_MODEL_MIGRATIONS[modelId];
  if (migrationTargets) {
    for (const targetId of migrationTargets) {
      const replacement = availableModels.find((candidate) => candidate.modelId === targetId);
      if (replacement) {
        return { model: replacement, migratedFrom: modelId };
      }
    }
    if (availableModels.length > 0) {
      return { model: availableModels[0], migratedFrom: modelId };
    }
  }

  return { model: null };
}

let cachedModels: ModelDefinition[] | null = null;
let cachedModelsBinaryPath: string | null = null;
let lastModelFetch = 0;
let inFlightModelFetch: Promise<ModelDefinition[]> | null = null;
const MODEL_CACHE_TTL_MS = 60_000;

export function getCachedAvailableModels(binaryPath: string = "agy"): ModelDefinition[] | null {
  if (
    cachedModels &&
    cachedModelsBinaryPath === binaryPath &&
    Date.now() - lastModelFetch < MODEL_CACHE_TTL_MS
  ) {
    return cachedModels;
  }
  return null;
}

export function parseAgyModelsOutput(rawOutput: string): ModelDefinition[] {
  const modelsMap = new Map<string, ModelDefinition>();
  for (const line of rawOutput.split(/[\r\n]+/)) {
    const trimmed = line
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
      .replace(/[\u2800-\u28ff]+/g, "")
      .replace(/Fetching available models\.\.\./gi, "")
      .trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\t+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const modelId = parts[0];
    const label = parts[1];
    const effortMatch = modelId.match(/-(xhigh|max|high|medium|low)$/);
    const baseId = effortMatch ? modelId.replace(/-(xhigh|max|high|medium|low)$/, "") : modelId;
    const effort = effortMatch ? effortMatch[1] : undefined;
    const cleanLabel = effortMatch
      ? label.replace(/\s*\((XHigh|Max|High|Medium|Low)\)$/i, "").trim()
      : label;

    if (!modelsMap.has(baseId)) {
      modelsMap.set(baseId, {
        modelId: baseId,
        name: cleanLabel,
        description: label,
        supportedEfforts: effort ? [effort] : [],
        contextWindowMaxTokens: getModelContextWindow(baseId),
      });
    } else if (effort) {
      const entry = modelsMap.get(baseId)!;
      if (!entry.supportedEfforts.includes(effort)) entry.supportedEfforts.push(effort);
    }
  }
  const result = Array.from(modelsMap.values());
  return result.length > 0 ? result : FALLBACK_MODELS;
}

export async function fetchAvailableModels(binaryPath: string = "agy", force = false): Promise<ModelDefinition[]> {
  const now = Date.now();
  if (
    !force &&
    cachedModels &&
    cachedModelsBinaryPath === binaryPath &&
    now - lastModelFetch < MODEL_CACHE_TTL_MS
  ) {
    return cachedModels;
  }
  if (inFlightModelFetch) {
    return inFlightModelFetch;
  }
  inFlightModelFetch = (async () => {
    const isBatch = process.platform === "win32" && (isWindowsBatchScript(binaryPath) || binaryPath === "agy");
    const cmd = isBatch && binaryPath.includes(" ") && !binaryPath.startsWith('"') ? `"${binaryPath}"` : binaryPath;
    try {
      const { stdout } = await execFileAsync(cmd, ["models"], {
        timeout: 10_000,
        env: process.env,
        maxBuffer: 4 * 1024 * 1024,
        shell: isBatch,
        windowsHide: true,
      });
      const parsed = parseAgyModelsOutput(stdout);
      cachedModels = parsed;
      cachedModelsBinaryPath = binaryPath;
      lastModelFetch = Date.now();
      return parsed;
    } catch (err) {
      logger.warn("Failed to fetch models from agy CLI, using fallback models", {
        error: (err as Error).message,
      });
      cachedModels = FALLBACK_MODELS;
      cachedModelsBinaryPath = binaryPath;
      lastModelFetch = Date.now();
      return FALLBACK_MODELS;
    } finally {
      inFlightModelFetch = null;
    }
  })();
  return inFlightModelFetch;
}

export function getEffectiveEffortForModel(
  modelId?: string,
  requestedEffort?: string,
  models?: ModelDefinition[]
): string | undefined {
  if (!modelId) return undefined;
  const modelList = models || cachedModels || FALLBACK_MODELS;
  const modelDef = modelList.find((m) => m.modelId === modelId);
  if (!modelDef || modelDef.supportedEfforts.length === 0) return undefined;
  if (requestedEffort && modelDef.supportedEfforts.includes(requestedEffort)) return requestedEffort;
  if (modelDef.supportedEfforts.includes("high")) return "high";
  return modelDef.supportedEfforts[0];
}

export const AVAILABLE_MODES = [
  { id: "default", name: "Default (Accept Edits)", description: "Standard autonomous execution and coding mode" },
  { id: "plan", name: "Plan Mode", description: "Planning and read-only analysis without file modifications" },
  { id: "accept-edits", name: "Accept Edits", description: "Run agy with --mode accept-edits" },
];

export const AVAILABLE_PERMISSIONS = [
  { id: "default", name: "Default", description: "Standard permission flow" },
  { id: "sandbox", name: "Sandbox", description: "Run agy with --sandbox" },
  { id: "bypass", name: "Bypass", description: "Run agy with --dangerously-skip-permissions" },
];

export function buildConfigOptionsForModel(
  modelId: string,
  currentEffort = "high",
  availableModels?: ModelDefinition[]
) {
  const modelList = availableModels || cachedModels || FALLBACK_MODELS;
  const modelDef = modelList.find((m) => m.modelId === modelId);
  const supported = modelDef ? modelDef.supportedEfforts : ["high", "medium", "low"];
  if (!supported || supported.length === 0) return [];
  const effectiveEffort = supported.includes(currentEffort)
    ? currentEffort
    : supported.includes("high")
      ? "high"
      : supported[0];
  const options = supported.map((effortId) => ({
    value: effortId,
    name: ALL_THINKING_LEVELS[effortId]?.name || effortId.toUpperCase(),
    description: ALL_THINKING_LEVELS[effortId]?.description || `${effortId} effort`,
  }));
  return [
    {
      id: "thought_level",
      name: "Thinking Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: effectiveEffort,
      options,
    },
  ];
}

export function buildConfigOptionsForSession(options: {
  modelId: string;
  currentEffort?: string;
  currentMode?: string;
  currentPermission?: string;
  availableModels?: ModelDefinition[];
}) {
  const modelOptions = buildConfigOptionsForModel(
    options.modelId,
    options.currentEffort,
    options.availableModels
  );

  const modeOption = {
    id: "mode",
    name: "Execution Mode",
    category: "mode",
    type: "select" as const,
    currentValue: options.currentMode || "default",
    options: AVAILABLE_MODES.map((m) => ({
      value: m.id,
      name: m.name,
      description: m.description,
    })),
  };

  const permissionOption = {
    id: "permission",
    name: "Permission Policy",
    category: "permission",
    type: "select" as const,
    currentValue: options.currentPermission || "default",
    options: AVAILABLE_PERMISSIONS.map((p) => ({
      value: p.id,
      name: p.name,
      description: p.description,
    })),
  };

  return [...modelOptions, modeOption, permissionOption];
}

/**
 * Escapes characters in URLs/paths for Markdown image/link syntax.
 * Escapes backslashes `\` and parentheses `)` to prevent premature link termination,
 * especially crucial for Windows paths (e.g. C:\path\img (1).png).
 */
export function escapeMarkdownUrl(urlOrPath: string): string {
  return urlOrPath.replace(/\\/g, "\\\\").replace(/\)/g, "\\)");
}

/**
 * Normalizes an image path or file URL and formats it as an inline Markdown image link.
 */
export function formatImageMarkdown(filePathOrUrl: string): string {
  let clean = filePathOrUrl.trim();
  if (clean.startsWith("file://")) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      clean = clean.replace(/^file:\/\//, "");
      if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(clean)) {
        clean = clean.slice(1);
      }
    }
  }
  return `![Generated image](${escapeMarkdownUrl(clean)})`;
}

/**
 * Extracts an image reference from a tool execution output or parameters,
 * returning a formatted Markdown image string if detected.
 */
export function extractImageMarkdownLink(
  toolName: string,
  output: unknown,
  parameters?: Record<string, unknown>
): string | null {
  const name = toolName.toLowerCase();
  const isImageTool = name.includes("image") || name.includes("generate_image");

  let rawPath: string | null = null;

  if (typeof output === "string") {
    const fileUriMatch = output.match(/file:\/\/[^\s)"]+\.(png|jpe?g|webp|gif|svg|bmp)/i);
    if (fileUriMatch) {
      rawPath = fileUriMatch[0];
    } else {
      const winPathMatch = output.match(/[a-zA-Z]:\\[^\s)"]+\.(png|jpe?g|webp|gif|svg|bmp)/i);
      if (winPathMatch) {
        rawPath = winPathMatch[0];
      } else {
        const posixPathMatch = output.match(/\/[^\s)"]+\.(png|jpe?g|webp|gif|svg|bmp)/i);
        if (posixPathMatch) {
          rawPath = posixPathMatch[0];
        }
      }
    }
  } else if (output && typeof output === "object") {
    const obj = output as Record<string, unknown>;
    if (typeof obj.path === "string") rawPath = obj.path;
    else if (typeof obj.filePath === "string") rawPath = obj.filePath;
    else if (typeof obj.uri === "string") rawPath = obj.uri;
  }

  if (!rawPath && isImageTool && parameters) {
    if (
      typeof parameters.TargetFile === "string" &&
      /\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(parameters.TargetFile)
    ) {
      rawPath = parameters.TargetFile;
    }
  }

  if (!rawPath) return null;
  return formatImageMarkdown(rawPath);
}

/**
 * Detects whether text consists entirely of conversational narration (e.g. "I will...", "I'll...").
 */
export function isNarrationText(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every((l) => {
    const lower = l.toLowerCase();
    return (
      lower.startsWith("i will") ||
      lower.startsWith("i'll") ||
      lower.startsWith("i’ll") ||
      lower.startsWith("let me") ||
      lower.startsWith("i am going to")
    );
  });
}
