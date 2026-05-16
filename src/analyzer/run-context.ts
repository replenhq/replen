import { AsyncLocalStorage } from "node:async_hooks";

export type RunConfig = {
  llmPrimaryApiKey?: string | null;
  llmPrimaryBaseUrl?: string | null;
  llmPrimaryModel?: string | null;
  llmSensitiveApiKey?: string | null;
  llmSensitiveBaseUrl?: string | null;
  llmSensitiveModel?: string | null;
  llmSensitiveWireFormat?: string | null;
  deepseekApiKey?: string | null;
  anthropicApiKey?: string | null;
  githubToken?: string | null;
  redditSubs?: string | null;
  threadsHandles?: string | null;
  tiktokHandles?: string | null;
};

const store = new AsyncLocalStorage<RunConfig>();

export function withRunConfig<T>(cfg: RunConfig, fn: () => Promise<T>): Promise<T> {
  return store.run(cfg, fn);
}

export function currentRunConfig(): RunConfig | undefined {
  return store.getStore();
}

export function readRunOrEnv(key: keyof RunConfig, ...envKeys: string[]): string | undefined {
  const cfg = store.getStore();
  const fromCfg = cfg?.[key];
  if (fromCfg) return fromCfg;
  for (const k of envKeys) {
    const v = process.env[k];
    if (v) return v;
  }
  return undefined;
}

export function hasUserBaseUrlOverride(slot: "primary" | "sensitive"): boolean {
  const cfg = store.getStore();
  if (!cfg) return false;
  return slot === "primary" ? !!cfg.llmPrimaryBaseUrl : !!cfg.llmSensitiveBaseUrl;
}
