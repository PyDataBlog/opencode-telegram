import path from "node:path";

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;

export interface CloneTarget {
  readonly owner: string;
  readonly repo: string;
  readonly httpsUrl: string;
  readonly targetDir: string;
}

export function assertPathInside(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (
    resolvedCandidate === resolvedRoot ||
    !resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error(`Path escapes allowed root: ${candidate}`);
  }
  return resolvedCandidate;
}

export function validateRepoName(raw: string): string {
  const name = raw.trim();
  if (
    !REPO_RE.test(name) ||
    name === "." ||
    name === ".." ||
    name.startsWith("-") ||
    name.includes("..")
  ) {
    throw new Error(`Invalid repository name: "${raw}"`);
  }
  return name;
}

export function parseCloneTarget(
  raw: string,
  workspacesRoot: string,
  allowedOwners: readonly string[] = [],
): CloneTarget {
  const trimmed = raw.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) {
    throw new Error('Expected "owner/repo" (arbitrary URLs are not allowed).');
  }
  const [owner, rawRepo] = parts;
  if (!owner || !rawRepo) {
    throw new Error('Expected "owner/repo".');
  }
  if (!OWNER_RE.test(owner)) {
    throw new Error(`Invalid GitHub owner: "${owner}"`);
  }
  const repoWithoutGit = rawRepo.endsWith(".git")
    ? rawRepo.slice(0, -4)
    : rawRepo;
  const repo = validateRepoName(repoWithoutGit);

  if (
    allowedOwners.length > 0 &&
    !allowedOwners.includes(owner.toLowerCase())
  ) {
    throw new Error(`GitHub owner "${owner}" is not in ALLOWED_GITHUB_OWNERS.`);
  }

  const targetDir = assertPathInside(
    workspacesRoot,
    path.join(workspacesRoot, repo),
  );

  return {
    owner,
    repo,
    httpsUrl: `https://github.com/${owner}/${repo}.git`,
    targetDir,
  };
}

export function sanitizeTaskSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid task slug "${raw}". Use lowercase letters, numbers, and hyphens.`,
    );
  }
  return slug;
}

export function validateBranchName(raw: string): string {
  const branch = raw.trim();
  if (
    !BRANCH_RE.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{")
  ) {
    throw new Error(`Invalid Git branch name: "${raw}"`);
  }
  return branch;
}

export function buildWorktreeParentDir(
  worktreesRoot: string,
  repo: string,
): string {
  const validRepo = validateRepoName(repo);
  return assertPathInside(worktreesRoot, path.join(worktreesRoot, validRepo));
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
  /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, // Telegram bot token pattern
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function extractDeviceCode(instructions: string): string | undefined {
  const match = instructions.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
  return match?.[1];
}

export function buildHardenedCloneCommand(target: CloneTarget): string {
  // All fields in CloneTarget are strictly validated against safe character sets above
  return [
    "git",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.sshCommand=/bin/false",
    "clone",
    "--",
    target.httpsUrl,
    target.targetDir,
  ].join(" ");
}
