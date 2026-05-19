const BASE = "https://api.github.com";

export class GitHubApiError extends Error {
  constructor(
    public status: number,
    public detail: string,
    public retryAfterMs?: number,
  ) {
    super(`github api ${status}: ${detail}`);
  }
}

export type GitHubRepoMeta = {
  defaultBranch: string;
  headSha: string;
  pushedAt: string | null;
  archived: boolean;
  size: number;
};

export async function fetchRepoHead(
  owner: string,
  name: string,
  token: string,
): Promise<GitHubRepoMeta | null> {
  const repo = await ghGet(token, `${BASE}/repos/${enc(owner)}/${enc(name)}`, true);
  if (!repo) return null;
  const branch = String(repo.default_branch ?? "main");
  const ref = await ghGet(token, `${BASE}/repos/${enc(owner)}/${enc(name)}/git/ref/heads/${enc(branch)}`, true);
  if (!ref) return null;
  const refObj = (ref.object as { sha?: string } | undefined) ?? {};
  return {
    defaultBranch: branch,
    headSha: String(refObj.sha ?? ""),
    pushedAt: typeof repo.pushed_at === "string" ? repo.pushed_at : null,
    archived: Boolean(repo.archived),
    size: Number(repo.size ?? 0),
  };
}

export async function fetchFile(
  owner: string,
  name: string,
  path: string,
  token: string,
  ref?: string,
): Promise<string | null> {
  const url = `${BASE}/repos/${enc(owner)}/${enc(name)}/contents/${path
    .split("/")
    .map(enc)
    .join("/")}${ref ? `?ref=${enc(ref)}` : ""}`;
  const r = await ghGet(token, url, true);
  if (!r) return null;
  if (Array.isArray(r)) return null;
  if (r.type !== "file") return null;
  if (typeof r.content !== "string") return null;
  const cleaned = r.content.replace(/\s+/g, "");
  try {
    return Buffer.from(cleaned, "base64").toString("utf8");
  } catch {
    return null;
  }
}

export type TreeEntry = { path: string; type: "blob" | "tree"; size?: number; sha: string };

export async function fetchTree(
  owner: string,
  name: string,
  ref: string,
  token: string,
): Promise<{ entries: TreeEntry[]; truncated: boolean } | null> {
  const r = await ghGet(token, `${BASE}/repos/${enc(owner)}/${enc(name)}/git/trees/${enc(ref)}?recursive=1`, true);
  if (!r) return null;
  const raw = Array.isArray(r.tree) ? r.tree : [];
  const entries: TreeEntry[] = raw
    .filter((e: { type?: unknown }) => e && (e.type === "blob" || e.type === "tree"))
    .map((e: { path: string; type: "blob" | "tree"; size?: number; sha: string }) => ({
      path: e.path,
      type: e.type,
      size: e.size,
      sha: e.sha,
    }));
  return { entries, truncated: Boolean(r.truncated) };
}

async function ghGet(token: string, url: string, allow404: boolean): Promise<Record<string, unknown> | null> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "replen",
      },
    });
  } catch (e) {
    throw new GitHubApiError(0, `network: ${(e as Error).message}`);
  }
  if (res.status === 404 && allow404) return null;
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const resetAt = Number(res.headers.get("x-ratelimit-reset") ?? 0) * 1000;
    const retryAfterHeader = Number(res.headers.get("retry-after") ?? 0) * 1000;
    const retryAfterMs = retryAfterHeader || (resetAt ? Math.max(0, resetAt - Date.now()) : undefined);
    const detail = remaining === "0" ? "primary rate limit exhausted" : "forbidden or secondary rate limit";
    throw new GitHubApiError(res.status, detail, retryAfterMs);
  }
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.text()).slice(0, 200); } catch { }
    throw new GitHubApiError(res.status, detail || res.statusText);
  }
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch (e) {
    throw new GitHubApiError(res.status, `bad json: ${(e as Error).message}`);
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}
