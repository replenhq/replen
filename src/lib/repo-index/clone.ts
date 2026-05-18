import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLONE_TIMEOUT_MS = 60_000;
const MAX_CLONE_BYTES = 250 * 1024 * 1024;

export type ClonedRepo = {
  path: string;
  cleanup: () => Promise<void>;
};

export async function shallowClone(
  owner: string,
  name: string,
  opts: { token?: string | null } = {},
): Promise<ClonedRepo> {
  if (!/^[\w.-]+$/.test(owner)) throw new Error(`shallowClone: invalid owner`);
  if (!/^[\w.-]+$/.test(name)) throw new Error(`shallowClone: invalid name`);
  if (opts.token != null && opts.token !== "" && !/^[A-Za-z0-9_]+$/.test(opts.token)) {
    throw new Error(`shallowClone: invalid token shape`);
  }
  const dir = await mkdtemp(join(tmpdir(), `replen-clone-`));
  const auth = opts.token ? `${opts.token}@` : "";
  const url = `https://${auth}github.com/${owner}/${name}.git`;

  const cleanup = async () => {
    try { await rm(dir, { recursive: true, force: true }); } catch { }
  };

  try {
    await runGit(
      ["clone", "--depth", "1", "--no-tags", "--no-recurse-submodules", "--single-branch", url, dir],
      { timeoutMs: CLONE_TIMEOUT_MS, maxBytes: MAX_CLONE_BYTES },
    );
  } catch (err) {
    await cleanup();
    throw err;
  }

  return { path: dir, cleanup };
}

type GitOpts = { timeoutMs: number; maxBytes: number };

function runGit(args: string[], opts: GitOpts): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderrBytes = 0;
    let stderrBuf = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString("utf8");
      if (stderrBytes > opts.maxBytes) {
        child.kill("SIGKILL");
      }
    });
    child.stdout.on("data", () => { });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`git ${args[0]} timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`git ${args[0]} exited ${code}: ${stderrBuf.trim().slice(0, 500)}`));
    });
  });
}
