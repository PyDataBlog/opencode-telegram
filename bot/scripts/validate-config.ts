import { readFileSync } from "node:fs";
import path from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";

const repoRoot = path.resolve(import.meta.dir, "../..");

function loadJsonc(relPath: string): Record<string, unknown> {
  const fullPath = path.join(repoRoot, relPath);
  const raw = readFileSync(fullPath, "utf8");
  const errors: ParseError[] = [];
  const parsed = parse(raw, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as Record<string, unknown>;

  if (errors.length > 0) {
    const details = errors
      .map((e) => `${printParseErrorCode(e.error)} at offset ${e.offset}`)
      .join(", ");
    throw new Error(`Invalid JSONC in ${relPath}: ${details}`);
  }
  return parsed;
}

const etcConfig = loadJsonc("server/config/etc-opencode.jsonc");
const globalConfig = loadJsonc("server/config/global-opencode.jsonc");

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

console.log("OK: server/config JSONC files and invariants validated.");
