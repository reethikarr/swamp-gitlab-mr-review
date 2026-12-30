/**
 * Extends @webframp/gitlab with the pieces a scheduled review sweep needs:
 *
 * - `plan_reviews`: MRs where I am a reviewer whose head commit has not been
 *   handed to a review yet.
 * - `mark_reviewed`: remember the head commit of each planned MR, once the
 *   review step succeeded.
 * - `approve_ready`: approve MRs that were reviewed at their current head, have
 *   no open thread (mine or anyone's) and a green pipeline.
 *
 * "Reviewed" is a stored mark of the head sha, not a guess from comments, so a
 * clean MR with no comments is not reviewed again on every sweep.
 *
 * @module
 */

import { z } from "npm:zod@4.4.3";

/** What the sweep decides to do with one MR. */
export type Action =
  | "skip"
  | "review"
  | "wait-threads"
  | "wait-others"
  | "needs-human"
  | "wait-pipeline"
  | "approve";

/** What the sweep remembers about one MR between runs. */
export interface MrState {
  approvedByMe: boolean;
  headSha: string;
  /** Head sha last handed to a review, or null if never. */
  markedSha: string | null;
  /** Open resolvable threads that I started. */
  unresolved: number;
  /** Open resolvable threads started by anyone else. */
  unresolvedOthers: number;
  /** Too big or too sensitive for me to approve without the user. */
  needsHuman: boolean;
  /** Head pipeline status, or null when the MR has no pipeline. */
  pipeline: string | null;
  /** Minutes since this head commit was marked reviewed. */
  markedAgeMinutes: number;
}

/** A pipeline that has not shown up this long after review is taken as "no CI". */
export const NO_PIPELINE_GRACE_MINUTES = 30;

/** What the sweep does with one MR. Order matters: first match wins. */
export function decide(mr: MrState): Action {
  if (mr.approvedByMe) return "skip";
  if (mr.markedSha !== mr.headSha) return "review";
  if (mr.unresolved > 0) return "wait-threads";
  if (mr.unresolvedOthers > 0) return "wait-others";
  if (mr.pipeline === null) {
    if (mr.markedAgeMinutes < NO_PIPELINE_GRACE_MINUTES) return "wait-pipeline";
  } else if (mr.pipeline !== "success") return "wait-pipeline";
  if (mr.needsHuman) return "needs-human";
  return "approve";
}

/** Body for POST .../discussions: a resolvable thread, inline when file and line are given. */
export function threadBody(
  body: string,
  filePath: string | undefined,
  line: number | undefined,
  refs: { base_sha: string; head_sha: string; start_sha: string },
): Record<string, unknown> {
  if (!filePath || !line) return { body };
  return {
    body,
    position: {
      position_type: "text",
      ...refs,
      new_path: filePath,
      old_path: filePath,
      new_line: line,
    },
  };
}

/** Size of an MR diff: changed lines and changed files. */
export interface DiffStats {
  lines: number;
  files: number;
  paths: string[];
}

/** Added plus removed lines and the files touched, from GitLab's per-file diffs. */
export function diffStats(
  diffs: { new_path: string; diff: string }[],
): DiffStats {
  let lines = 0;
  for (const d of diffs) {
    for (const line of d.diff.split("\n")) {
      if (line.startsWith("+") || line.startsWith("-")) lines++;
    }
  }
  return { lines, files: diffs.length, paths: diffs.map((d) => d.new_path) };
}

const MAX_LINES = 200;
const MAX_FILES = 10;

const SENSITIVE: [RegExp, string][] = [
  [/(^|\/)\.gitlab-ci\.ya?ml$|(^|\/)\.gitlab\//, "CI config"],
  [
    /\.(tf|tfvars)$|(^|\/)(Policyfile|Berksfile)|(^|\/)cookbooks?\//,
    "infrastructure code",
  ],
  [/(^|\/)(Dockerfile|docker-compose)|\.dockerfile$/i, "container image"],
  [
    /(^|\/)(package-lock\.json|deno\.lock|go\.sum|Gemfile\.lock|poetry\.lock|requirements.*\.txt|package\.json|deno\.json)$/,
    "dependencies",
  ],
  [
    /(^|\/)(auth|authn|authz|iam|rbac|permissions?)(\/|\.|$)/i,
    "authentication or permissions",
  ],
  [
    /secret|credential|\.(pem|key|crt|cer|p12|pfx)$/i,
    "secrets or certificates",
  ],
];

/** Why an MR should wait for the user. Empty means I may approve it. */
export function riskReasons(stats: DiffStats, flagged?: string): string[] {
  const reasons: string[] = [];
  if (stats.lines > MAX_LINES) {
    reasons.push(`Large change: ${stats.lines} changed lines`);
  }
  if (stats.files > MAX_FILES) {
    reasons.push(`Many files: ${stats.files} files`);
  }
  for (const path of stats.paths) {
    const hit = SENSITIVE.find(([re]) => re.test(path));
    if (hit) reasons.push(`Touches ${hit[1]}: ${path}`);
  }
  if (flagged) reasons.push(`Flagged in review: ${flagged}`);
  return reasons;
}

/** Header for git over HTTPS; GitLab wants Basic auth, with any user name. */
export function authHeader(token: string): string {
  return `Authorization: Basic ${btoa(`oauth2:${token}`)}`;
}

/**
 * Arguments for the shallow, read-only clone of an MR branch. The LFS filter
 * is turned off (not just skipped) so a scheduled run, whose PATH lacks
 * git-lfs, still checks out repos that use it. Pointers stay as text.
 */
export function cloneArgs(
  token: string,
  depth: number,
  branch: string,
  url: string,
  dir: string,
): string[] {
  return [
    // Token goes in a header on the command line, never into .git/config.
    "-c",
    `http.extraHeader=${authHeader(token)}`,
    "-c",
    "filter.lfs.process=",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.required=false",
    "clone",
    "--depth",
    String(depth),
    "--no-tags",
    "--branch",
    branch,
    url,
    dir,
  ];
}

/** Where the read-only checkout of an MR branch lives. Predictable so the reviewer can find it. */
export function checkoutDir(project: string, iid: number): string {
  return `/tmp/swamp-mr-review/${
    project.replace(/[^A-Za-z0-9-]+/g, "_")
  }-${iid}`;
}

/** Project, iid and short sha written into a notice issue by issueBody. */
export function parseIssueMr(
  description: string,
): { project: string; iid: number; sha: string } | null {
  const url = description.match(
    /https?:\/\/[^/\s]+\/(\S+?)\/-\/merge_requests\/(\d+)/,
  );
  const sha = description.match(/Head commit: ([0-9a-f]+)/);
  if (!url || !sha) return null;
  return { project: url[1], iid: Number(url[2]), sha: sha[1] };
}

/** Why a notice issue no longer needs me, or null while it still does. */
export function staleReason(state: {
  mrState: string;
  approvedByMe: boolean;
  headSha: string;
  issueSha: string;
  reasons: string[];
}): string | null {
  if (state.mrState === "merged") return "MR is merged";
  if (state.mrState === "closed") return "MR is closed";
  if (state.approvedByMe) return "MR is already approved";
  if (!state.headSha.startsWith(state.issueSha)) {
    return "A new commit landed after this issue";
  }
  if (state.reasons.length === 0) return "No reason left to hold this MR";
  return null;
}

/** Instance name for the stored notice of one MR; safe as a data name. */
export function noticeName(project: string, iid: number): string {
  return `notice_${project.replace(/[^A-Za-z0-9-]+/g, "_")}_${iid}`;
}

/** Issue text asking the user to look at an MR before I approve it. */
export function issueBody(
  item: {
    project: string;
    iid: number;
    title: string;
    url: string;
    sha: string;
  },
  reasons: string[],
): string {
  return [
    `Approve? ${item.url}`,
    "",
    `${item.project}!${item.iid}: ${item.title}`,
    `Head commit: ${item.sha.slice(0, 8)}`,
    "",
    "I will not approve this one until you have looked. Why:",
    ...reasons.map((r) => `- ${r}`),
  ].join("\n");
}

/** Instance name for the stored mark of one MR; safe as a data name. */
export function markName(project: string, iid: number): string {
  return `mark_${project.replace(/[^A-Za-z0-9-]+/g, "_")}_${iid}`;
}

interface MethodContext {
  globalArgs: { host: string; token: string };
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
}

interface RawMr {
  iid: number;
  project_id: number;
  title: string;
  sha: string;
  web_url: string;
  references: { full: string };
  draft?: boolean;
  reviewers?: { username: string }[];
}

/** Teammates whose MRs I review even before anyone asks me to. */
export const WATCHED_AUTHORS: string[] = [];

/** Only MRs created inside this many days are watched. */
export const WATCH_WINDOW_DAYS = 7;

/** Group projects are watched; personal (user) namespaces never are. */
export function isGroupNamespace(kind: string | undefined): boolean {
  return kind === "group";
}

/** True for an open MR nobody has claimed: not a draft, no reviewer, no approval. */
export function isUnclaimed(
  mr: { reviewers?: unknown[]; draft?: boolean },
  approvedBy: unknown[],
): boolean {
  return !mr.draft && (mr.reviewers ?? []).length === 0 &&
    approvedBy.length === 0;
}

interface RawNote {
  author?: { username: string };
  resolvable?: boolean;
  resolved?: boolean;
}

/** Open resolvable threads, split into the ones I started and everyone else's. */
export function countUnresolved(
  threads: { notes: RawNote[] }[],
  me: string,
): { mine: number; others: number } {
  const out = { mine: 0, others: 0 };
  for (const t of threads) {
    const resolvable = t.notes.filter((n) => n.resolvable);
    if (resolvable.length === 0 || resolvable.every((n) => n.resolved)) {
      continue;
    }
    if (t.notes[0]?.author?.username === me) out.mine++;
    else out.others++;
  }
  return out;
}

/** Most threads I may have on one MR, open or resolved. */
export const MAX_MY_THREADS = 4;

/**
 * Why a new thread must not be posted, or null when it may be. Blocks a fifth
 * thread of mine on the MR and a second one on the same file and line.
 */
export function threadBlock(
  threads: {
    notes: (RawNote & {
      position?: { new_path?: string; new_line?: number | null };
    })[];
  }[],
  me: string,
  filePath: string | undefined,
  line: number | undefined,
): string | null {
  const mine = threads.filter((t) => t.notes[0]?.author?.username === me);
  if (mine.length >= MAX_MY_THREADS) {
    return `already ${mine.length} threads of mine on this MR (max ${MAX_MY_THREADS})`;
  }
  if (filePath && line) {
    const dup = mine.some((t) =>
      t.notes[0]?.position?.new_path === filePath &&
      t.notes[0]?.position?.new_line === line
    );
    if (dup) return `a thread of mine already exists at ${filePath}:${line}`;
  }
  return null;
}

/** A discussion thread as GitLab returns it, with the position of its first note. */
export interface RawThread {
  id: string;
  notes: (RawNote & {
    position?: {
      new_path?: string;
      new_line?: number | null;
      old_line?: number | null;
      head_sha?: string;
    };
  })[];
}

/** How a thread I started has moved on: replies and whether the code changed. */
export interface ThreadResponse {
  discussionId: string;
  startedByMe: boolean;
  /** Notes from other people after my first note. */
  replies: number;
  /** The file my thread points at changed since the thread's commit. */
  fileChanged: boolean;
  /** A change landed within a few lines of the commented line. */
  lineChanged: boolean;
  /** GitLab withheld the diff text, so lineChanged=false proves nothing. */
  diffUnknown: boolean;
}

/** One file in an MR diff, with its diff text and GitLab's size flags. */
export interface ChangedFile {
  new_path: string;
  old_path?: string;
  diff: string;
  too_large?: boolean;
  collapsed?: boolean;
}

const LINE_WINDOW = 3;

/** Old-side line numbers that a unified diff removed or added next to. */
function changedOldLines(diff: string): number[] {
  const out: number[] = [];
  let old = 0;
  for (const line of diff.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+\d+/.exec(line);
    if (h) {
      old = Number(h[1]);
    } else if (line.startsWith("-")) {
      out.push(old++);
    } else if (line.startsWith("+")) {
      out.push(old);
    } else if (line.startsWith(" ")) {
      old++;
    }
  }
  return out;
}

/**
 * What happened to one thread since I opened it. `changedFiles` is the diff
 * from the thread's commit to the MR head. A reply or a nearby change is a
 * signal for the follow-up step, not a verdict.
 */
export function threadResponse(
  thread: RawThread,
  me: string,
  changedFiles: ChangedFile[],
): ThreadResponse {
  const first = thread.notes[0];
  const pos = first?.position;
  const file = pos?.new_path
    ? changedFiles.find((f) =>
      f.new_path === pos.new_path || f.old_path === pos.new_path
    )
    : undefined;
  const unknown = file !== undefined &&
    (file.too_large === true || file.collapsed === true || file.diff === "");
  // A comment on a deleted line has no new_line. old_line is relative to the
  // MR base, so this anchor is a best effort, not exact.
  const line = pos?.new_line ?? pos?.old_line;
  return {
    discussionId: thread.id,
    startedByMe: first?.author?.username === me,
    replies: thread.notes.slice(1).filter((n) => n.author?.username !== me)
      .length,
    fileChanged: file !== undefined,
    diffUnknown: unknown,
    lineChanged: file !== undefined && !unknown && typeof line === "number" &&
      changedOldLines(file.diff).some((n) => Math.abs(n - line) <= LINE_WINDOW),
  };
}

/** The code-change part of a thread response, without who started it. */
export type ThreadChange = Omit<ThreadResponse, "startedByMe">;

/**
 * Report each thread, with one compare per distinct starting commit. A compare
 * that fails or times out marks only its threads diffUnknown; the rest still
 * report.
 */
export async function collectThreadChanges(
  threads: RawThread[],
  me: string,
  headSha: string,
  fetchDiffs: (
    from: string,
  ) => Promise<{ diffs: ChangedFile[]; timedOut: boolean }>,
): Promise<ThreadChange[]> {
  const byCommit = new Map<
    string,
    { diffs: ChangedFile[]; unknown: boolean }
  >();
  const out: ThreadChange[] = [];
  for (const t of threads) {
    const from = t.notes[0]?.position?.head_sha;
    let diffs: ChangedFile[] = [];
    let unknown = false;
    if (from && from !== headSha) {
      if (!byCommit.has(from)) {
        try {
          const r = await fetchDiffs(from);
          byCommit.set(from, { diffs: r.diffs, unknown: r.timedOut });
        } catch {
          byCommit.set(from, { diffs: [], unknown: true });
        }
      }
      ({ diffs, unknown } = byCommit.get(from)!);
    }
    const { startedByMe: _mine, ...r } = threadResponse(t, me, diffs);
    out.push({ ...r, diffUnknown: r.diffUnknown || unknown });
  }
  return out;
}

/** Straight compare, so a force-push does not pull in changes from main. */
export function compareUrl(
  projectId: number,
  from: string,
  to: string,
): string {
  return `/projects/${projectId}/repository/compare?from=${from}&to=${to}&straight=true`;
}

interface Item {
  project: string;
  projectId: number;
  iid: number;
  title: string;
  url: string;
  sha: string;
}

async function api(
  ctx: MethodContext,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await fetch(`https://${ctx.globalArgs.host}/api/v4${path}`, {
    ...init,
    headers: { "PRIVATE-TOKEN": ctx.globalArgs.token, ...init.headers },
  });
  if (!response.ok) {
    throw new Error(
      `GitLab ${init.method ?? "GET"} ${path} failed (${response.status})`,
    );
  }
  return response;
}

/** Every page of a list endpoint. */
async function getAll<T>(ctx: MethodContext, path: string): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= 20; page++) {
    const response = await api(ctx, `${path}${sep}per_page=100&page=${page}`);
    out.push(...(await response.json()) as T[]);
    if (!response.headers.get("x-next-page")) break;
  }
  return out;
}

async function myMrs(
  ctx: MethodContext,
): Promise<{ me: string; items: Item[] }> {
  const me = (await (await api(ctx, "/user")).json()).username as string;
  const assigned = await getAll<RawMr>(
    ctx,
    `/merge_requests?scope=all&state=opened&wip=no&reviewer_username=${
      encodeURIComponent(me)
    }`,
  );
  // Watched authors' MRs that nobody has claimed yet join the same queue.
  const unclaimed: RawMr[] = [];
  const since = new Date(Date.now() - WATCH_WINDOW_DAYS * 86_400_000)
    .toISOString();
  for (const author of WATCHED_AUTHORS) {
    const theirs = await getAll<RawMr>(
      ctx,
      `/merge_requests?scope=all&state=opened&wip=no&reviewer_id=None&created_after=${since}&author_username=${
        encodeURIComponent(author)
      }`,
    );
    for (const mr of theirs) {
      const project = await (await api(ctx, `/projects/${mr.project_id}`))
        .json();
      if (!isGroupNamespace(project.namespace?.kind)) continue;
      const approvals = await (await api(
        ctx,
        `/projects/${mr.project_id}/merge_requests/${mr.iid}/approvals`,
      )).json();
      if (isUnclaimed(mr, approvals.approved_by ?? [])) unclaimed.push(mr);
    }
  }
  const seen = new Set<string>();
  const items: Item[] = [];
  for (const m of [...assigned, ...unclaimed]) {
    const key = `${m.project_id}!${m.iid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      project: m.references.full.replace(/!\d+$/, ""),
      projectId: m.project_id,
      iid: m.iid,
      title: m.title,
      url: m.web_url,
      sha: m.sha,
    });
  }
  return { me, items };
}

async function unresolvedThreads(
  ctx: MethodContext,
  item: Item,
  me: string,
): Promise<{ mine: number; others: number }> {
  const threads = await getAll<{ notes: RawNote[] }>(
    ctx,
    `/projects/${item.projectId}/merge_requests/${item.iid}/discussions`,
  );
  return countUnresolved(threads, me);
}

async function markedSha(
  ctx: MethodContext,
  item: Item,
): Promise<string | null> {
  const mark = await ctx.readResource(markName(item.project, item.iid));
  return (mark?.sha as string | undefined) ?? null;
}

/** Minutes since the head commit was marked reviewed; 0 when never marked. */
async function markedAgeMinutes(
  ctx: MethodContext,
  item: Item,
): Promise<number> {
  const mark = await ctx.readResource(markName(item.project, item.iid));
  const at = Date.parse((mark?.markedAt as string | undefined) ?? "");
  return Number.isNaN(at) ? 0 : (Date.now() - at) / 60_000;
}

function flagName(project: string, iid: number): string {
  return `flag_${project.replace(/[^A-Za-z0-9-]+/g, "_")}_${iid}`;
}

/** Reasons this MR should wait for the user: size, sensitive paths, my own flag. */
async function mrReasons(
  ctx: MethodContext,
  item: Item,
): Promise<string[]> {
  const diffs = await getAll<{ new_path: string; diff: string }>(
    ctx,
    `/projects/${item.projectId}/merge_requests/${item.iid}/diffs`,
  );
  const flag = await ctx.readResource(flagName(item.project, item.iid));
  // A flag belongs to one head commit; a new commit needs a fresh look.
  const flagged = flag?.sha === item.sha ? (flag.reason as string) : undefined;
  return riskReasons(diffStats(diffs), flagged);
}

const itemSchema = z.object({
  project: z.string(),
  projectId: z.number(),
  iid: z.number(),
  title: z.string(),
  url: z.string(),
  sha: z.string(),
});

/** The extension definition: the sweep methods that plan, review, approve and flag MRs. */
export const extension = {
  type: "@webframp/gitlab",
  resources: {
    reviewQueue: {
      description:
        "MRs where I am reviewer and the head commit still needs a review",
      schema: z.object({
        reviewer: z.string(),
        items: z.array(itemSchema),
        plannedAt: z.string(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    reviewScope: {
      description:
        "Every open MR the sweep covers: mine as reviewer plus unclaimed watched ones",
      schema: z.object({
        reviewer: z.string(),
        items: z.array(itemSchema),
        listedAt: z.string(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    reviewMark: {
      description: "The head commit of an MR that went through a review",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        sha: z.string(),
        markedAt: z.string(),
      }),
      lifetime: "90d",
      garbageCollection: 3,
    },
    threadChanges: {
      description:
        "For each of my open threads on an MR: replies, and whether the commented code changed since",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        headSha: z.string(),
        threads: z.array(z.object({
          discussionId: z.string(),
          replies: z.number(),
          fileChanged: z.boolean(),
          lineChanged: z.boolean(),
          diffUnknown: z.boolean(),
        })),
        checkedAt: z.string(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    threadPosted: {
      description: "A review thread started on an MR",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        discussionId: z.string(),
        filePath: z.string(),
        line: z.number(),
        postedAt: z.string(),
      }),
      lifetime: "30d",
      garbageCollection: 20,
    },
    mrCheckout: {
      description:
        "A shallow read-only checkout of an MR branch for the reviewer",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        sha: z.string(),
        dir: z.string(),
        clonedAt: z.string(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    humanFlag: {
      description: "I judged this MR too big or sensitive to approve alone",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        sha: z.string(),
        reason: z.string(),
        flaggedAt: z.string(),
      }),
      lifetime: "30d",
      garbageCollection: 3,
    },
    humanNotice: {
      description: "The workboard issue opened for an MR at one head commit",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        sha: z.string(),
        issueUrl: z.string(),
        noticedAt: z.string(),
      }),
      lifetime: "90d",
      garbageCollection: 3,
    },
    approvalResult: {
      description: "What approve_ready did with each MR",
      schema: z.object({
        approved: z.array(z.string()),
        waiting: z.array(z.string()),
        failed: z.array(z.string()),
        ranAt: z.string(),
      }),
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: [{
    plan_reviews: {
      description:
        "List open MRs where I am reviewer and the head commit has not been reviewed yet",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: MethodContext) => {
        const { me, items } = await myMrs(ctx);
        const due: Item[] = [];
        for (const item of items) {
          const approvals = await (await api(
            ctx,
            `/projects/${item.projectId}/merge_requests/${item.iid}/approvals`,
          )).json();
          const approvedByMe = (approvals.approved_by ?? []).some(
            (a: { user: { username: string } }) => a.user.username === me,
          );
          // Only the review decision matters here; threads and pipeline do not.
          const action = decide({
            approvedByMe,
            headSha: item.sha,
            markedSha: await markedSha(ctx, item),
            unresolved: 0,
            unresolvedOthers: 0,
            needsHuman: false,
            pipeline: "success",
            markedAgeMinutes: 0,
          });
          if (action === "review") due.push(item);
        }
        ctx.logger.info("{n} of {total} MRs need a review", {
          n: due.length,
          total: items.length,
        });
        const handle = await ctx.writeResource("reviewQueue", "review_queue", {
          reviewer: me,
          items: due,
          plannedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  }, {
    list_review_scope: {
      description:
        "List every open MR the sweep covers, reviewed already or not, so follow-up reaches unclaimed watched MRs too",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: MethodContext) => {
        const { me, items } = await myMrs(ctx);
        const handle = await ctx.writeResource("reviewScope", "review_scope", {
          reviewer: me,
          items,
          listedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  }, {
    add_mr_thread: {
      description:
        "Start a resolvable discussion thread on an MR, inline on a line of the new file when filePath and line are given",
      arguments: z.object({
        project: z.string().min(1).describe("Project path"),
        iid: z.number().int().positive(),
        body: z.string().min(1),
        filePath: z.string().optional().describe("File in the diff"),
        line: z.number().int().positive().optional().describe(
          "Line in the new file",
        ),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          body: string;
          filePath?: string;
          line?: number;
        },
        ctx: MethodContext,
      ) => {
        const path = `/projects/${
          encodeURIComponent(args.project)
        }/merge_requests/${args.iid}`;
        const me = (await (await api(ctx, "/user")).json()).username as string;
        const existing = await getAll<
          Parameters<typeof threadBlock>[0][number]
        >(ctx, `${path}/discussions`);
        const block = threadBlock(existing, me, args.filePath, args.line);
        if (block) {
          ctx.logger.info("Not posting thread: {block}", { block });
          return { dataHandles: [] };
        }
        const refs = (await (await api(ctx, path)).json()).diff_refs;
        const response = await api(ctx, `${path}/discussions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            threadBody(args.body, args.filePath, args.line, refs),
          ),
        });
        const thread = await response.json();
        const handle = await ctx.writeResource(
          "threadPosted",
          `thread_${thread.id}`,
          {
            project: args.project,
            iid: args.iid,
            discussionId: thread.id,
            filePath: args.filePath ?? "",
            line: args.line ?? 0,
            postedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  }, {
    mark_reviewed: {
      description:
        "Remember the head commit of every MR in the last review queue",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: MethodContext) => {
        const queue = await ctx.readResource("review_queue");
        const items = (queue?.items ?? []) as Item[];
        const handles = [];
        for (const item of items) {
          handles.push(
            await ctx.writeResource(
              "reviewMark",
              markName(item.project, item.iid),
              {
                project: item.project,
                iid: item.iid,
                sha: item.sha,
                markedAt: new Date().toISOString(),
              },
            ),
          );
        }
        return { dataHandles: handles };
      },
    },
  }, {
    checkout_mr: {
      description:
        "Shallow-clone the branch of every MR in the review queue into /tmp/swamp-mr-review, read-only, so the reviewer can search the whole repo",
      arguments: z.object({
        depth: z.number().int().positive().default(50),
      }),
      execute: async (args: { depth: number }, ctx: MethodContext) => {
        const queue = await ctx.readResource("review_queue");
        const items = (queue?.items ?? []) as Item[];
        const handles = [];
        for (const item of items) {
          const mr = await (await api(
            ctx,
            `/projects/${item.projectId}/merge_requests/${item.iid}`,
          )).json();
          // Fork MRs live in another project.
          const source = await (await api(
            ctx,
            `/projects/${mr.source_project_id}`,
          )).json();
          const dir = checkoutDir(item.project, item.iid);
          await Deno.remove(dir, { recursive: true }).catch(() => {});
          await Deno.mkdir(dir.replace(/\/[^/]+$/, ""), { recursive: true });
          const out = await new Deno.Command("git", {
            args: cloneArgs(
              ctx.globalArgs.token,
              args.depth,
              mr.source_branch,
              source.http_url_to_repo,
              dir,
            ),
            env: { GIT_LFS_SKIP_SMUDGE: "1" },
            stdout: "null",
            stderr: "piped",
          }).output();
          if (!out.success) {
            const detail = new TextDecoder().decode(out.stderr)
              .replaceAll(ctx.globalArgs.token, "***")
              .replaceAll(btoa(`oauth2:${ctx.globalArgs.token}`), "***");
            throw new Error(
              `git clone of ${item.project}!${item.iid} failed: ${
                detail.slice(0, 300)
              }`,
            );
          }
          handles.push(
            await ctx.writeResource(
              "mrCheckout",
              `checkout_${
                item.project.replace(/[^A-Za-z0-9-]+/g, "_")
              }_${item.iid}`,
              {
                project: item.project,
                iid: item.iid,
                sha: item.sha,
                dir,
                clonedAt: new Date().toISOString(),
              },
            ),
          );
        }
        ctx.logger.info("{n} MR branches checked out", { n: handles.length });
        return { dataHandles: handles };
      },
    },
  }, {
    close_stale_notices: {
      description:
        "Close workboard notice issues whose MR is approved, merged, closed, has a new commit, or no longer needs me",
      arguments: z.object({
        workboard: z.string().default("your-group/workboard"),
        label: z.string().default("needs-approval"),
      }),
      execute: async (
        args: { workboard: string; label: string },
        ctx: MethodContext,
      ) => {
        const me = (await (await api(ctx, "/user")).json()).username as string;
        const board = `/projects/${encodeURIComponent(args.workboard)}`;
        const issues = await getAll<
          { iid: number; description: string | null }
        >(
          ctx,
          `${board}/issues?state=opened&labels=${
            encodeURIComponent(args.label)
          }`,
        );
        let closed = 0;
        for (const issue of issues) {
          const ref = parseIssueMr(issue.description ?? "");
          if (!ref) continue;
          const mrPath = `/projects/${
            encodeURIComponent(ref.project)
          }/merge_requests/${ref.iid}`;
          const mr = await (await api(ctx, mrPath)).json();
          const approvals = await (await api(ctx, `${mrPath}/approvals`))
            .json();
          const item: Item = {
            project: ref.project,
            projectId: mr.project_id,
            iid: ref.iid,
            title: mr.title,
            url: mr.web_url,
            sha: mr.sha,
          };
          const reason = staleReason({
            mrState: mr.state,
            approvedByMe: (approvals.approved_by ?? []).some(
              (a: { user: { username: string } }) => a.user.username === me,
            ),
            headSha: mr.sha,
            issueSha: ref.sha,
            reasons: mr.state === "opened" ? await mrReasons(ctx, item) : [],
          });
          if (!reason) continue;
          await api(ctx, `${board}/issues/${issue.iid}/notes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ body: `Closing: ${reason}.` }),
          });
          await api(ctx, `${board}/issues/${issue.iid}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ state_event: "close" }),
          });
          closed++;
        }
        ctx.logger.info("{n} stale notices closed", { n: closed });
        return { dataHandles: [] };
      },
    },
  }, {
    flag_for_human: {
      description:
        "Record that an MR is too big or sensitive for me to approve alone, with the reason. Applies to its current head commit only.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        reason: z.string().min(1).describe("One short sentence, why"),
      }),
      execute: async (
        args: { project: string; iid: number; reason: string },
        ctx: MethodContext,
      ) => {
        const mr = await (await api(
          ctx,
          `/projects/${
            encodeURIComponent(args.project)
          }/merge_requests/${args.iid}`,
        )).json();
        const handle = await ctx.writeResource(
          "humanFlag",
          flagName(args.project, args.iid),
          {
            project: args.project,
            iid: args.iid,
            sha: mr.sha,
            reason: args.reason,
            flaggedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  }, {
    notify_needs_human: {
      description:
        "Open one workboard issue per reviewed MR head commit that I will not approve alone",
      arguments: z.object({
        workboard: z.string().default("your-group/workboard").describe(
          "Project that receives the issues",
        ),
        label: z.string().default("needs-approval"),
      }),
      execute: async (
        args: { workboard: string; label: string },
        ctx: MethodContext,
      ) => {
        const { me, items } = await myMrs(ctx);
        const myId = (await (await api(ctx, "/user")).json()).id as number;
        const handles = [];
        for (const item of items) {
          if ((await markedSha(ctx, item)) !== item.sha) continue;
          const approvals = await (await api(
            ctx,
            `/projects/${item.projectId}/merge_requests/${item.iid}/approvals`,
          )).json();
          if (
            (approvals.approved_by ?? []).some(
              (a: { user: { username: string } }) => a.user.username === me,
            )
          ) continue;
          const reasons = await mrReasons(ctx, item);
          if (reasons.length === 0) continue;
          const name = noticeName(item.project, item.iid);
          if ((await ctx.readResource(name))?.sha === item.sha) continue;
          const issue = await (await api(
            ctx,
            `/projects/${encodeURIComponent(args.workboard)}/issues`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                title: `Approve? ${item.project}!${item.iid} ${item.title}`,
                description: issueBody(item, reasons),
                labels: `${args.label},status::todo`,
                assignee_ids: [myId],
              }),
            },
          )).json();
          handles.push(
            await ctx.writeResource("humanNotice", name, {
              project: item.project,
              iid: item.iid,
              sha: item.sha,
              issueUrl: issue.web_url,
              noticedAt: new Date().toISOString(),
            }),
          );
        }
        ctx.logger.info("{n} workboard issues opened", { n: handles.length });
        return { dataHandles: handles };
      },
    },
  }, {
    thread_changes: {
      description:
        "For my open threads on one MR, report replies and whether the code near each commented line changed since the thread was opened",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number },
        ctx: MethodContext,
      ) => {
        const { me, items } = await myMrs(ctx);
        const item = items.find((i) =>
          i.project === args.project && i.iid === args.iid
        );
        if (!item) {
          // Dropped off my list since planning: nothing to report, not a failure.
          ctx.logger.info("{ref} is not in my review list, skipping", {
            ref: `${args.project}!${args.iid}`,
          });
          return { dataHandles: [] };
        }
        const all = await getAll<RawThread>(
          ctx,
          `/projects/${item.projectId}/merge_requests/${item.iid}/discussions`,
        );
        const open = all.filter((t) => {
          const resolvable = t.notes.filter((n) => n.resolvable);
          return resolvable.length > 0 && !resolvable.every((n) =>
            n.resolved
          ) &&
            t.notes[0]?.author?.username === me;
        });
        const threads = await collectThreadChanges(
          open,
          me,
          item.sha,
          async (from) => {
            const r = await (await api(
              ctx,
              compareUrl(item.projectId, from, item.sha),
            )).json();
            return { diffs: r.diffs ?? [], timedOut: !!r.compare_timeout };
          },
        );
        const handle = await ctx.writeResource(
          "threadChanges",
          `changes_${args.project.replace(/[^A-Za-z0-9-]+/g, "_")}_${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            headSha: item.sha,
            threads,
            checkedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    approve_ready: {
      description:
        "Approve my reviewer MRs that were reviewed at their head, have no open thread (mine or anyone's), were not flagged for me, and have a green pipeline or none",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: MethodContext) => {
        const { me, items } = await myMrs(ctx);
        const approved: string[] = [];
        const waiting: string[] = [];
        const failed: string[] = [];
        for (const item of items) {
          const ref = `${item.project}!${item.iid}`;
          try {
            const path =
              `/projects/${item.projectId}/merge_requests/${item.iid}`;
            const detail = await (await api(ctx, path)).json();
            const approvals = await (await api(ctx, `${path}/approvals`))
              .json();
            const open = await unresolvedThreads(ctx, item, me);
            const reasons = await mrReasons(ctx, item);
            const action = decide({
              approvedByMe: (approvals.approved_by ?? []).some(
                (a: { user: { username: string } }) => a.user.username === me,
              ),
              headSha: item.sha,
              markedSha: await markedSha(ctx, item),
              unresolved: open.mine,
              unresolvedOthers: open.others,
              needsHuman: reasons.length > 0,
              pipeline: detail.head_pipeline?.status ?? null,
              markedAgeMinutes: await markedAgeMinutes(ctx, item),
            });
            if (action !== "approve") {
              if (action !== "skip") waiting.push(`${ref}: ${action}`);
              continue;
            }
            // sha makes GitLab refuse if a commit landed since the check.
            await api(ctx, `${path}/approve`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sha: item.sha }),
            });
            approved.push(ref);
          } catch (error) {
            failed.push(`${ref}: ${(error as Error).message}`);
          }
        }
        ctx.logger.info("Approved {a}, waiting {w}, failed {f}", {
          a: approved.length,
          w: waiting.length,
          f: failed.length,
        });
        const handle = await ctx.writeResource(
          "approvalResult",
          "approval_result",
          {
            approved,
            waiting,
            failed,
            ranAt: new Date().toISOString(),
          },
        );
        if (failed.length > 0) {
          throw new Error(`Approve failed for: ${failed.join("; ")}`);
        }
        return { dataHandles: [handle] };
      },
    },
  }],
};
