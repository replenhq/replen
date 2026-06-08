import { readRunOrEnv, hasUserBaseUrlOverride } from "./run-context";
import { resolveSafeWithPinnedDispatcher, validateWebhookUrl } from "../lib/url-guard";
import type { Agent } from "undici";

function primaryBase(): string {
  return (readRunOrEnv("llmPrimaryBaseUrl", "LLM_PRIMARY_BASE_URL", "DEEPSEEK_BASE_URL") ?? "https://api.deepseek.com").replace(/\/$/, "");
}
function sensitiveBase(): string {
  return (readRunOrEnv("llmSensitiveBaseUrl", "LLM_SENSITIVE_BASE_URL", "ANTHROPIC_BASE_URL") ?? "https://api.anthropic.com").replace(/\/$/, "");
}
function sensitiveWire(): string {
  return (readRunOrEnv("llmSensitiveWireFormat", "LLM_SENSITIVE_WIRE_FORMAT") ?? "anthropic").toLowerCase();
}

async function safeLlmUrl(base: string, path: string, slot: "primary" | "sensitive"): Promise<{ url: URL; dispatcher: Agent }> {
  const target = base.replace(/\/$/, "") + path;
  const syntactic = validateWebhookUrl(target);
  if (!syntactic.ok) throw new Error(`refusing ${slot} LLM call: ${syntactic.error} (${target})`);
  const pinned = await resolveSafeWithPinnedDispatcher(syntactic.url);
  if (!pinned.ok) throw new Error(`refusing ${slot} LLM call: ${pinned.error} (${target})`);
  return { url: pinned.url, dispatcher: pinned.dispatcher };
}

function pickApiKey(slot: "primary" | "sensitive"): string {
  const cfgKey = slot === "primary"
    ? readRunOrEnv("llmPrimaryApiKey")
    : readRunOrEnv("llmSensitiveApiKey");
  if (cfgKey) return cfgKey;
  if (hasUserBaseUrlOverride(slot)) {
    throw new Error(
      `refusing to send shared ${slot} key to a user-overridden base URL — set a per-user API key on /settings to use a custom endpoint`
    );
  }
  if (slot === "primary") {
    const k = readRunOrEnv("deepseekApiKey", "LLM_PRIMARY_API_KEY", "DEEPSEEK_API_KEY");
    if (k) return k;
    if (/(^|\.)openai\.com/i.test(primaryBase())) {
      const oa = process.env.OPENAI_API_KEY ?? process.env.OPENAI_EMBEDDING_KEY;
      if (oa) return oa;
    }
    throw new Error("LLM_PRIMARY_API_KEY (or legacy DEEPSEEK_API_KEY) not set");
  }
  const k = readRunOrEnv("anthropicApiKey", "LLM_SENSITIVE_API_KEY", "ANTHROPIC_API_KEY");
  if (!k) throw new Error("LLM_SENSITIVE_API_KEY (or legacy ANTHROPIC_API_KEY) not set; required for high-sensitivity projects");
  return k;
}

export function triageModel(): string {
  return (
    readRunOrEnv("llmPrimaryModel", "TRIAGE_MODEL", "LLM_PRIMARY_MODEL") ??
    "deepseek-v4-flash"
  );
}
export function reasoningModel(): string {
  return (
    readRunOrEnv("llmPrimaryModel", "REASONING_MODEL", "LLM_PRIMARY_MODEL") ??
    "deepseek-v4-flash"
  );
}
export function reasoningModelHigh(): string {
  return (
    readRunOrEnv("llmSensitiveModel", "REASONING_MODEL_HIGH", "LLM_SENSITIVE_MODEL") ??
    "claude-opus-4-7"
  );
}

export type Provider = "deepseek" | "anthropic";

function scrubLlmErrorBody(text: string): string {
  if (!text) return "";
  let scrubbed = text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-[redacted]")
    .replace(/ghp_[A-Za-z0-9_-]{8,}/g, "ghp_[redacted]")
    .replace(/github_pat_[A-Za-z0-9_-]{8,}/g, "github_pat_[redacted]")
    .replace(/ing_[A-Za-z0-9_-]{8,}/g, "ing_[redacted]");
  if (scrubbed.length > 200) scrubbed = scrubbed.slice(0, 200) + "…";
  return scrubbed;
}

export class LlmQuotaError extends Error {
  readonly slot: "primary" | "sensitive";
  readonly httpStatus: number;
  readonly detail: string;
  constructor(slot: "primary" | "sensitive", httpStatus: number, detail: string) {
    super(`${slot} LLM out of credits (HTTP ${httpStatus}): ${scrubLlmErrorBody(detail)}`);
    this.name = "LlmQuotaError";
    this.slot = slot;
    this.httpStatus = httpStatus;
    this.detail = detail.slice(0, 500);
  }
}

function isQuotaError(status: number, body: string): boolean {
  if (status === 402) return true;
  const lower = body.toLowerCase();
  return (
    lower.includes("insufficient_quota") ||
    lower.includes("insufficient balance") ||
    lower.includes("insufficient_balance") ||
    lower.includes("exceeded your current quota") ||
    lower.includes("credit_balance_too_low") ||
    lower.includes("billing_hard_limit_reached") ||
    lower.includes("you have run out of credits") ||
    lower.includes("no_credit_balance")
  );
}

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
export type ChatRequest = {
  model: string;
  messages: ChatMessage[];
  max_tokens?: number;
  temperature?: number;
  response_format?: { type: "json_object" | "text" };
  provider?: Provider;
};
export type ChatResponse = {
  id: string;
  choices: { message: { role: string; content: string }; finish_reason: string }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
};

type AnthropicMessagesResponse = {
  id: string;
  stop_reason?: string;
  content?: Array<{ type: string; text?: string }>;
  usage?: { input_tokens: number; output_tokens: number };
};

export async function chatCompletion(
  req: ChatRequest,
  opts: { timeoutMs?: number; retries?: number } = {}
): Promise<ChatResponse> {
  const provider = req.provider ?? "deepseek";
  const res = provider === "anthropic"
    ? await anthropicCompletion(req, opts)
    : await deepseekCompletion(req, opts);
  const usage = usageStore.getStore();
  if (usage && res.usage) {
    usage.calls.push({
      provider,
      model: req.model,
      inputTokens: res.usage.prompt_tokens ?? 0,
      outputTokens: res.usage.completion_tokens ?? 0,
    });
  }
  return res;
}

export type LlmCall = {
  provider: Provider;
  model: string;
  inputTokens: number;
  outputTokens: number;
};

export type UsageSummary = {
  deepseekInputTokens: number;
  deepseekOutputTokens: number;
  anthropicInputTokens: number;
  anthropicOutputTokens: number;
  calls: LlmCall[];
};

import { AsyncLocalStorage } from "node:async_hooks";
const usageStore = new AsyncLocalStorage<{ calls: LlmCall[] }>();

let pendingUsage: { calls: LlmCall[] } | null = null;
let usageExit: (() => void) | null = null;

export function beginUsageTracking(): void {
  pendingUsage = { calls: [] };
  const store = pendingUsage;
  usageStore.enterWith(store);
  usageExit = () => { pendingUsage = null; };
}

export function endUsageTracking(): UsageSummary {
  const calls = pendingUsage?.calls ?? [];
  if (usageExit) usageExit();
  usageExit = null;
  const summary: UsageSummary = {
    deepseekInputTokens: 0,
    deepseekOutputTokens: 0,
    anthropicInputTokens: 0,
    anthropicOutputTokens: 0,
    calls,
  };
  for (const c of calls) {
    if (c.provider === "deepseek") {
      summary.deepseekInputTokens += c.inputTokens;
      summary.deepseekOutputTokens += c.outputTokens;
    } else if (c.provider === "anthropic") {
      summary.anthropicInputTokens += c.inputTokens;
      summary.anthropicOutputTokens += c.outputTokens;
    }
  }
  return summary;
}

export function hasAnthropicKey(): boolean {
  return !!(readRunOrEnv("llmSensitiveApiKey", "LLM_SENSITIVE_API_KEY", "ANTHROPIC_API_KEY")
    ?? readRunOrEnv("anthropicApiKey", "ANTHROPIC_API_KEY"));
}

export function hasPrimaryKey(): boolean {
  if (readRunOrEnv("llmPrimaryApiKey", "LLM_PRIMARY_API_KEY", "DEEPSEEK_API_KEY")
    ?? readRunOrEnv("deepseekApiKey", "DEEPSEEK_API_KEY")) return true;
  if (/(^|\.)openai\.com/i.test(primaryBase())) {
    return !!(process.env.OPENAI_API_KEY ?? process.env.OPENAI_EMBEDDING_KEY);
  }
  return false;
}

async function deepseekCompletion(req: ChatRequest, opts: { timeoutMs?: number; retries?: number }): Promise<ChatResponse> {
  const apiKey = pickApiKey("primary");
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const retries = opts.retries ?? 3;

  const body = {
    model: req.model,
    messages: req.messages,
    max_tokens: req.max_tokens,
    temperature: req.temperature,
    response_format: req.response_format,
  };

  const pinned = await safeLlmUrl(primaryBase(), "/chat/completions", "primary");
  return doWithRetry(
    () =>
      fetch(pinned.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        dispatcher: pinned.dispatcher,
      } as any),
    "primary",
    timeoutMs,
    retries
  );
}

async function anthropicCompletion(req: ChatRequest, opts: { timeoutMs?: number; retries?: number }): Promise<ChatResponse> {
  const apiKey = pickApiKey("sensitive");
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const retries = opts.retries ?? 2;

  const wire = sensitiveWire();
  if (wire === "openai-compatible" || wire === "openai") {
    const body = {
      model: req.model,
      messages: req.messages,
      max_tokens: req.max_tokens,
      temperature: req.temperature,
      response_format: req.response_format,
    };
    const pinned = await safeLlmUrl(sensitiveBase(), "/chat/completions", "sensitive");
    return doWithRetry(
      () =>
        fetch(pinned.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          dispatcher: pinned.dispatcher,
        } as any),
      "sensitive",
      timeoutMs,
      retries
    );
  }

  const systemMsgs = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const userAssistant = req.messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: m.content }));

  const jsonNote = req.response_format?.type === "json_object" ? "\n\nReply with a single JSON object only. No prose before or after." : "";

  const body = {
    model: req.model,
    max_tokens: req.max_tokens ?? 4096,
    system: systemMsgs + jsonNote,
    messages: userAssistant,
    temperature: req.temperature,
  };

  const pinned = await safeLlmUrl(sensitiveBase(), "/v1/messages", "sensitive");
  return doWithRetry(
    async () => {
      const res = await fetch(pinned.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        dispatcher: pinned.dispatcher,
      } as any);
      if (!res.ok) return res;
      const j = (await res.json()) as AnthropicMessagesResponse;
      const text = (j.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("");
      const adapted: ChatResponse = {
        id: j.id,
        choices: [
          {
            message: { role: "assistant", content: text },
            finish_reason: j.stop_reason ?? "stop",
          },
        ],
        usage: j.usage
          ? { prompt_tokens: j.usage.input_tokens, completion_tokens: j.usage.output_tokens, total_tokens: j.usage.input_tokens + j.usage.output_tokens }
          : undefined,
      };
      return new Response(JSON.stringify(adapted), { status: 200, headers: { "content-type": "application/json" } });
    },
    "anthropic",
    timeoutMs,
    retries
  );
}

async function doWithRetry(
  fetchFn: () => Promise<Response>,
  label: string,
  timeoutMs: number,
  retries: number
): Promise<ChatResponse> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await Promise.race([fetchFn(), neverResolves(ctrl)]);
      clearTimeout(t);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (isQuotaError(res.status, text)) {
          throw new LlmQuotaError(label as "primary" | "sensitive", res.status, text);
        }
        throw new Error(`${label} ${res.status}: ${scrubLlmErrorBody(text)}`);
      }
      return (await res.json()) as ChatResponse;
    } catch (e) {
      clearTimeout(t);
      lastErr = e;
      if (e instanceof LlmQuotaError) throw e;
      if (attempt === retries) break;
      const backoff = 1500 * (attempt + 1);
      console.warn(`[llm:${label}] attempt ${attempt + 1}/${retries + 1} failed: ${describe(e)}; retrying in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastErr;
}

function neverResolves(ctrl: AbortController): Promise<Response> {
  return new Promise((_, rej) => {
    ctrl.signal.addEventListener("abort", () => rej(new Error("timeout")));
  });
}

function describe(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as any).message);
  return String(e);
}
