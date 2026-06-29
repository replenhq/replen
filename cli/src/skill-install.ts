import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const BUNDLED_SKILLS_ROOT = join(SELF_DIR, "..", "extras", "skills");

const CLAUDE_SKILLS_ROOT = join(homedir(), ".claude", "skills");
const CLAUDE_COMMANDS_ROOT = join(homedir(), ".claude", "commands");

type SkillSpec = {
  name: string;
  files: string[];
};

const SKILLS: SkillSpec[] = [
  {
    name: "replen",
    files: ["replen/SKILL.md"],
  },
  {
    name: "replen-onboard",
    files: ["replen-onboard/SKILL.md"],
  },
];

const LEGACY_SKILL_DIRS = ["replen-match"];

export function installSkills(): void {
  if (!existsSync(BUNDLED_SKILLS_ROOT)) {
    console.warn(`  · skills bundle not found at ${BUNDLED_SKILLS_ROOT}; skipping skill install`);
    return;
  }
  mkdirSync(CLAUDE_SKILLS_ROOT, { recursive: true });
  for (const old of LEGACY_SKILL_DIRS) {
    const oldFile = join(CLAUDE_SKILLS_ROOT, old, "SKILL.md");
    if (existsSync(oldFile)) {
      try { rmSync(join(CLAUDE_SKILLS_ROOT, old), { recursive: true, force: true }); } catch { }
    }
  }
  try {
    const legacyCmd = join(CLAUDE_COMMANDS_ROOT, "replen.md");
    if (existsSync(legacyCmd) && readFileSync(legacyCmd, "utf8").includes("replen-match")) {
      rmSync(legacyCmd, { force: true });
    }
  } catch { }
  let installed = 0;
  for (const skill of SKILLS) {
    for (const rel of skill.files) {
      const src = join(BUNDLED_SKILLS_ROOT, rel);
      const dst = join(CLAUDE_SKILLS_ROOT, rel);
      if (!existsSync(src)) {
        console.warn(`  · missing in bundle: ${rel}`);
        continue;
      }
      mkdirSync(dirname(dst), { recursive: true });
      const body = readFileSync(src);
      writeFileSync(dst, body);
      installed++;
    }
    console.log(`  ✓ Installed skill: ${skill.name} → ~/.claude/skills/${skill.name}/`);
  }
  if (installed === 0) {
    console.warn(`  · no skill files installed (bundle present but empty)`);
  }
}
