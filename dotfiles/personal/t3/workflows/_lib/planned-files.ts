/**
 * The files a ticket's work is expected to edit, kept in the ticket's body in one format whichever
 * workflow wrote it, and the one comparison of two file lists. `start-check.ts` holds tickets by it.
 */
import { matchesRepoPath, type RepoPolicy } from "./config.ts";

export function normalizeRepoPath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
}

/** Normalized, without duplicates or empty entries, sorted. */
export function normalizeRepoPaths(files: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(files.map(normalizeRepoPath).filter(Boolean))].sort();
}

/** `arch-review-files` is what `arch-review` wrote before every ticket shared one format. */
const PLANNED_FILES_PATTERN = /<!--\s*(?:planned-files|arch-review-files):\s*(\[[\s\S]*?\])\s*-->/g;

/** The line that records a ticket's planned files. Goes at the end of the issue body. */
export function formatPlannedFiles(files: ReadonlyArray<string>): string {
  return `<!-- planned-files: ${JSON.stringify(normalizeRepoPaths(files))} -->`;
}

/** A ticket's planned files; empty when its body records none. The last list in the body counts. */
export function extractPlannedFiles(body: string): ReadonlyArray<string> {
  const list = [...body.matchAll(PLANNED_FILES_PATTERN)].at(-1)?.[1];
  if (!list) return [];
  try {
    const parsed = JSON.parse(list) as unknown;
    if (!Array.isArray(parsed)) return [];
    return normalizeRepoPaths(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return [];
  }
}

/**
 * The files both lists name, apart from the repo's `trivialFiles`: any at all means the work on one
 * would conflict with the work on the other. Sharing only a folder does not count.
 */
export function findFileOverlap(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  policy: Pick<RepoPolicy, "trivialFiles">,
): ReadonlyArray<string> {
  const other = new Set(normalizeRepoPaths(b));
  return normalizeRepoPaths(a).filter(
    (file) => other.has(file) && !matchesRepoPath(file, policy.trivialFiles),
  );
}

/** How many different files the list names, apart from the repo's `trivialFiles`. */
export function countNonTrivialFiles(
  files: ReadonlyArray<string>,
  policy: Pick<RepoPolicy, "trivialFiles">,
): number {
  return normalizeRepoPaths(files).filter((file) => !matchesRepoPath(file, policy.trivialFiles)).length;
}
