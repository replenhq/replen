export type ProviderInput = {
  sensitivity?: string | null;
  llmProvider?: string | null;
};

export function resolveProvider(project: ProviderInput): "deepseek" | "anthropic" {
  const override = project.llmProvider;
  if (override === "deepseek" || override === "anthropic") return override;
  return project.sensitivity === "high" ? "anthropic" : "deepseek";
}

export function resolveClusterProvider(projects: ProviderInput[]): "deepseek" | "anthropic" {
  return projects.some((p) => resolveProvider(p) === "anthropic") ? "anthropic" : "deepseek";
}
