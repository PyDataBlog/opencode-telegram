import { readFileSync } from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "../..");

function loadJsonc(relPath: string): Record<string, unknown> {
  const raw = readFileSync(path.join(repoRoot, relPath), "utf8");
  return Bun.JSONC.parse(raw) as Record<string, unknown>;
}

const etcConfig = loadJsonc("k8s/base/config/etc-opencode.jsonc");
const globalConfig = loadJsonc("k8s/base/config/global-opencode.jsonc");

// Assert critical managed-config invariants
if (etcConfig.update !== "disable") {
  throw new Error('etc-opencode.jsonc must set "update": "disable"');
}
const worktree = etcConfig.worktree as Record<string, unknown> | undefined;
if (worktree?.directory !== "/workspaces/.worktrees") {
  throw new Error(
    'etc-opencode.jsonc must set worktree.directory to "/workspaces/.worktrees"',
  );
}
if (/\{env:|\{file:~/.test(JSON.stringify(etcConfig))) {
  throw new Error(
    "etc-opencode.jsonc must not contain {env:...} or {file:~/...} substitutions",
  );
}

const mcp = globalConfig.mcp as
  | { servers?: Record<string, Record<string, unknown>> }
  | undefined;
const github = mcp?.servers?.github;
if (!github || github.oauth !== false || github.type !== "remote") {
  throw new Error(
    'global-opencode.jsonc must configure remote github MCP with "oauth": false',
  );
}

console.log("OK: k8s/base/config JSONC files and invariants validated.");
