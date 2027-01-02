/**
 * The files a ticket's work is expected to edit, kept in the ticket's body in one format whichever
 * workflow wrote it, and the one comparison of two file lists. `start-check.ts` holds tickets by it.
 */
import { matchesRepoPath, PLANNED_FILES_MAX_AGE_MS, type RepoPolicy } from "./config.ts";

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

/**
 * `arch-review-files` is what `arch-review` wrote before every ticket shared one format. Older lists
 * also have no `listed-at` time. The array holds no comment marker, so a match can't start at a
 * quoted one and run on to a later list.
 */
const LIST = String.raw`<!--\s*(?:planned-files|arch-review-files):\s*(\[(?:(?!<!--|-->)[\s\S])*?\])(?:\s+listed-at:\s*(\S+?))?\s*-->`;
const LIST_ANYWHERE = new RegExp(LIST, "g");
/** A list that stands on lines of its own, unlike one quoted within a line of text. */
const LIST_LINES = new RegExp(`^[ \\t]*${LIST}[ \\t\r]*$`, "gm");

/** The last list in the body counts. */
const lastList = (body: string) => [...body.matchAll(LIST_ANYWHERE)].at(-1);

/** The line that records a ticket's planned files and when they were listed. Goes at the end of the issue body. */
export function formatPlannedFiles(files: ReadonlyArray<string>, listedAt = new Date()): string {
  return `<!-- planned-files: ${JSON.stringify(normalizeRepoPaths(files))} listed-at: ${listedAt.toISOString()} -->`;
}

/** The body with `files` as its list, at the end, in place of the lists it had. */
export function replacePlannedFiles(body: string, files: ReadonlyArray<string>): string {
  return [body.replace(LIST_LINES, "").trimEnd(), formatPlannedFiles(files)].filter(Boolean).join("\n\n");
}

/** A ticket's planned files; empty when its body records none. */
export function extractPlannedFiles(body: string): ReadonlyArray<string> {
  const list = lastList(body)?.[1];
  if (!list) return [];
  try {
    const parsed = JSON.parse(list) as unknown;
    if (!Array.isArray(parsed)) return [];
    return normalizeRepoPaths(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return [];
  }
}

/** When a ticket's planned files were listed, in epoch milliseconds; null when the list records no time. */
export function extractPlannedFilesTime(body: string): number | null {
  const time = Date.parse(lastList(body)?.[2] ?? "");
  return Number.isNaN(time) ? null : time;
}

/** Whether the ticket has planned files listed recently enough to check work in progress against. */
export function hasRecentPlannedFiles(body: string, now = Date.now()): boolean {
  const listedAt = extractPlannedFilesTime(body);
  return (
    listedAt !== null && now - listedAt <= PLANNED_FILES_MAX_AGE_MS && extractPlannedFiles(body).length > 0
  );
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
