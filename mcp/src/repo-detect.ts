import { execFileSync } from "node:child_process";

export type DetectedRepo = {
  ownerRepo: string;
  toplevel: string;
};

export function gitHead(dir: string): string | null {
  try {
    const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{7,64}$/i.test(head) ? head.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function detectCurrentRepo(cwd: string = process.cwd()): DetectedRepo | null {
  let toplevel: string;
  try {
    toplevel = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
  if (!toplevel) return null;

  let remoteUrl: string;
  try {
    remoteUrl = execFileSync("git", ["-C", toplevel, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }

  const ownerRepo = parseGithubOwnerRepo(remoteUrl);
  if (!ownerRepo) return null;

  return { ownerRepo, toplevel };
}

export function parseGithubOwnerRepo(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, "");
  const httpsMatch = trimmed.match(/^(?:https?|ssh):\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/]+)$/i);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+)\/([^/]+)$/i);
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
  return null;
}
