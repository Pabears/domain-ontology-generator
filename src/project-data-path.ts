import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

function isToolPackage(directory: string) {
  if (!existsSync(join(directory, "plugins", "dog", "plugin.json"))) return false;
  try {
    const { name } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return name === "domain-ontology-generator" || name === "dog-dsh";
  } catch {
    return false;
  }
}

function isToolWorktree(directory: string) {
  if (isToolPackage(directory)) return true;
  const marker = join(directory, ".git");
  if (!existsSync(marker) || !lstatSync(marker).isFile()) return false;

  // A linked worktree may have no files checked out yet. Its common Git directory still identifies the tool.
  const binding = readFileSync(marker, "utf8").trim().match(/^gitdir: (.+)$/);
  if (!binding?.[1]) return false;
  const gitDir = resolve(directory, binding[1]);
  const commonFile = join(gitDir, "commondir");
  if (!existsSync(commonFile)) return false;
  const commonDir = realpathSync(resolve(gitDir, readFileSync(commonFile, "utf8").trim()));
  return basename(commonDir) === ".git" && isToolPackage(dirname(commonDir));
}

function assertOutsideToolWorktree(path: string) {
  for (let directory = path; ; directory = dirname(directory)) {
    if (isToolWorktree(directory)) {
      throw new Error("DOG_TOOL_CHECKOUT_DATA_PATH: Place DOG project data and databases outside the tool checkout.");
    }
    if (dirname(directory) === directory) return;
  }
}

export function assertProjectDataPath(path: string) {
  const absolute = resolve(path);
  assertOutsideToolWorktree(absolute);

  // Resolve the nearest existing component before creating directories. An existing dangling link
  // must fail here rather than being treated as a new path beneath its lexical parent.
  let existing = absolute;
  while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
  const physical = resolve(realpathSync(existing), relative(existing, absolute));
  if (physical !== absolute) assertOutsideToolWorktree(physical);
  return physical;
}
