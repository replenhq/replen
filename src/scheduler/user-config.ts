import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { readUserSecret } from "../lib/user-secrets";

export type UserConfig = {
  userId: number;
  githubToken: string | undefined;
  llmPrimaryApiKey: string | undefined;
  llmPrimaryBaseUrl: string | undefined;
  llmPrimaryModel: string | undefined;
  llmSensitiveApiKey: string | undefined;
  llmSensitiveBaseUrl: string | undefined;
  llmSensitiveModel: string | undefined;
  llmSensitiveWireFormat: string | undefined;
  deepseekApiKey: string | undefined;
  anthropicApiKey: string | undefined;
  threadsHandles: string;
  redditSubs: string;
  tiktokHandles: string;
  emailToAddress: string | undefined;
  detectedLanguages: string | null;
};

export async function resolveUserConfig(userId: number): Promise<UserConfig> {
  const user = await db.select().from(schema.users).where(eq(schema.users.id, userId)).get();
  if (!user) throw new Error(`user ${userId} not found`);

  const settings = await db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, userId)).get();
  const curated = await db.select().from(schema.curatedSources);

  const curatedThreads = curated.filter((c) => c.kind === "threads").map((c) => c.value);
  const curatedReddit = curated.filter((c) => c.kind === "reddit").map((c) => c.value);
  const curatedTiktok = curated.filter((c) => c.kind === "tiktok").map((c) => c.value);
  const userThreads = (settings?.threadsHandles ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const userReddit = (settings?.redditSubs ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const userTiktok = (settings?.tiktokHandles ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const mergedThreads = Array.from(new Set([...userThreads, ...curatedThreads]));
  const mergedReddit = Array.from(new Set([...userReddit, ...curatedReddit]));
  const mergedTiktok = Array.from(new Set([...userTiktok, ...curatedTiktok]));

  const canUseShared = !!user.canUseSharedLlm;

  const decGithub = await safeRead(userId, "githubToken", settings?.githubToken);
  const decPrimary = await safeRead(userId, "llmPrimaryApiKey", settings?.llmPrimaryApiKey);
  const decSensitive = await safeRead(userId, "llmSensitiveApiKey", settings?.llmSensitiveApiKey);
  const decDeepseek = await safeRead(userId, "deepseekApiKey", settings?.deepseekApiKey);
  const decAnthropic = await safeRead(userId, "anthropicApiKey", settings?.anthropicApiKey);

  const primaryKey = decPrimary || decDeepseek || (canUseShared ? process.env.LLM_PRIMARY_API_KEY ?? process.env.DEEPSEEK_API_KEY : undefined) || undefined;
  const sensitiveKey = decSensitive || decAnthropic || (canUseShared ? process.env.LLM_SENSITIVE_API_KEY ?? process.env.ANTHROPIC_API_KEY : undefined) || undefined;

  return {
    userId,
    githubToken: decGithub || undefined,
    llmPrimaryApiKey: primaryKey,
    llmPrimaryBaseUrl: settings?.llmPrimaryBaseUrl || undefined,
    llmPrimaryModel: settings?.llmPrimaryModel || undefined,
    llmSensitiveApiKey: sensitiveKey,
    llmSensitiveBaseUrl: settings?.llmSensitiveBaseUrl || undefined,
    llmSensitiveModel: settings?.llmSensitiveModel || undefined,
    llmSensitiveWireFormat: settings?.llmSensitiveWireFormat || undefined,
    deepseekApiKey: primaryKey,
    anthropicApiKey: sensitiveKey,
    threadsHandles: mergedThreads.join(","),
    redditSubs: mergedReddit.join(","),
    tiktokHandles: mergedTiktok.join(","),
    emailToAddress: settings?.emailToAddress || process.env.EMAIL_TO_ADDRESS || undefined,
    detectedLanguages: settings?.detectedLanguages ?? null,
  };
}

async function safeRead(userId: number, column: string, stored: string | null | undefined): Promise<string | null> {
  if (!stored) return null;
  try {
    return await readUserSecret(userId, column, stored, "pipeline-run");
  } catch (e) {
    console.error(`[user-config] decrypt failed for user=${userId} column=${column}: ${(e as Error).message}`);
    return null;
  }
}
