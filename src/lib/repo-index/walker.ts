import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import ignore from "ignore";

const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  ".idea",
  ".vscode",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  "dist",
  "build",
  "target",
  ".eggs",
  "out",
  "coverage",
  ".coverage",
  ".gradle",
  ".replen",
  "projects-mirror",
  "backups",
]);

export const DEFAULT_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py",
  ".rb", ".php",
  ".rs", ".go", ".c", ".cpp", ".cc", ".cxx", ".h", ".hpp",
  ".java", ".kt", ".scala", ".swift",
  ".cs", ".fs",
  ".lua",
  ".sh", ".bash", ".zsh",
  ".sql",
  ".dart",
  ".elm", ".ex", ".exs",
  ".clj", ".cljs",
]);

const MAX_FILE_BYTES = 1_000_000;

export type WalkedFile = {
  relativePath: string;
  absolutePath: string;
  extension: string;
};

export type WalkOpts = {
  extraIgnore?: string[];
  extensions?: ReadonlySet<string>;
};

export async function* walkRepo(
  root: string,
  opts: WalkOpts = {},
): AsyncGenerator<WalkedFile> {
  const extensions = opts.extensions ?? DEFAULT_CODE_EXTENSIONS;
  const ig = ignore();
  for (const dir of DEFAULT_IGNORED_DIRS) ig.add(`${dir}/`);
  if (opts.extraIgnore?.length) ig.add(opts.extraIgnore);
  try {
    const text = await readFile(join(root, ".gitignore"), "utf8");
    ig.add(text);
  } catch {
  }
  try {
    const text = await readFile(join(root, ".replenignore"), "utf8");
    ig.add(text);
  } catch {
  }

  yield* walk(root, root, ig, extensions);
}

async function* walk(
  root: string,
  current: string,
  ig: ReturnType<typeof ignore>,
  extensions: ReadonlySet<string>,
): AsyncGenerator<WalkedFile> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absolutePath = join(current, entry.name);
    const relativePath = toPosixRel(root, absolutePath);
    const checkPath = entry.isDirectory() ? `${relativePath}/` : relativePath;
    if (ig.ignores(checkPath)) continue;

    if (entry.isDirectory()) {
      yield* walk(root, absolutePath, ig, extensions);
      continue;
    }
    if (!entry.isFile()) continue;

    const extension = extractExtension(entry.name);
    if (!extensions.has(extension)) continue;

    let size: number;
    try {
      size = (await stat(absolutePath)).size;
    } catch {
      continue;
    }
    if (size > MAX_FILE_BYTES) continue;
    if (size === 0) continue;

    yield { relativePath, absolutePath, extension };
  }
}

function extractExtension(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0) return "";
  return name.slice(i).toLowerCase();
}

function toPosixRel(root: string, absolute: string): string {
  return relative(root, absolute).split(/[\\/]+/).join("/");
}
