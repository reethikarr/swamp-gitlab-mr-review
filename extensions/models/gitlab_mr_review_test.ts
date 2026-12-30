import { assertEquals } from "jsr:@std/assert@1";
import {
  authHeader,
  checkoutDir,
  cloneArgs,
  collectThreadChanges,
  compareUrl,
  countUnresolved,
  decide,
  diffStats,
  isGroupNamespace,
  issueBody,
  isUnclaimed,
  markName,
  type MrState,
  noticeName,
  parseIssueMr,
  riskReasons,
  staleReason,
  threadBlock,
  threadBody,
  threadResponse,
} from "./gitlab_mr_review.ts";

const base: MrState = {
  approvedByMe: false,
  headSha: "abc",
  markedSha: "abc",
  unresolved: 0,
  unresolvedOthers: 0,
  needsHuman: false,
  pipeline: "success",
  markedAgeMinutes: 120,
};

Deno.test("decide skips an MR already approved by me", () => {
  assertEquals(
    decide({ ...base, approvedByMe: true, markedSha: null }),
    "skip",
  );
});

Deno.test("decide asks for a review when the head was never reviewed", () => {
  assertEquals(decide({ ...base, markedSha: null }), "review");
});

Deno.test("decide asks for a review again after a new commit", () => {
  assertEquals(decide({ ...base, headSha: "def" }), "review");
});

Deno.test("decide waits while any thread is unresolved", () => {
  assertEquals(decide({ ...base, unresolved: 2 }), "wait-threads");
});

Deno.test("decide waits while a pipeline runs or after it failed", () => {
  assertEquals(decide({ ...base, pipeline: "running" }), "wait-pipeline");
  assertEquals(decide({ ...base, pipeline: "failed" }), "wait-pipeline");
});

// No pipeline is not a failing one: repos without CI would never be approved.
// Right after review a pipeline may just not have started, so give it time.
Deno.test("decide approves an MR with no pipeline once it has had time to start", () => {
  assertEquals(decide({ ...base, pipeline: null }), "approve");
});

Deno.test("decide still waits for a pipeline that may not have started yet", () => {
  assertEquals(
    decide({ ...base, pipeline: null, markedAgeMinutes: 5 }),
    "wait-pipeline",
  );
});

Deno.test("decide approves when reviewed, resolved and green", () => {
  assertEquals(decide(base), "approve");
});

Deno.test("markName is a safe instance name", () => {
  assertEquals(
    markName("group/project", 12),
    "mark_group_project_12",
  );
});

const refs = { base_sha: "b", head_sha: "h", start_sha: "s" };

Deno.test("threadBody without a file is a plain resolvable thread", () => {
  assertEquals(threadBody("why?", undefined, undefined, refs), {
    body: "why?",
  });
});

Deno.test("threadBody with file and line anchors to the new side of the diff", () => {
  assertEquals(threadBody("why?", "a/b.ts", 7, refs), {
    body: "why?",
    position: {
      position_type: "text",
      base_sha: "b",
      head_sha: "h",
      start_sha: "s",
      new_path: "a/b.ts",
      old_path: "a/b.ts",
      new_line: 7,
    },
  });
});

const thread = (author: string, resolvable: boolean, resolved: boolean) => ({
  notes: [{ author: { username: author }, resolvable, resolved }],
});

Deno.test("countUnresolved splits open threads into mine and others", () => {
  const threads = [
    thread("me", true, false),
    thread("me", true, true),
    thread("someone", true, false),
    thread("someone", true, false),
    thread("me", false, false),
  ];
  assertEquals(countUnresolved(threads, "me"), { mine: 1, others: 2 });
});

Deno.test("decide waits on other people's open threads too", () => {
  assertEquals(decide({ ...base, unresolvedOthers: 1 }), "wait-others");
});

Deno.test("decide puts my threads ahead of other people's", () => {
  assertEquals(
    decide({ ...base, unresolved: 1, unresolvedOthers: 3 }),
    "wait-threads",
  );
});

Deno.test("decide holds a flagged MR for me even when everything else is green", () => {
  assertEquals(decide({ ...base, needsHuman: true }), "needs-human");
});

Deno.test("decide still waits for threads before it reports needs-human", () => {
  assertEquals(
    decide({ ...base, needsHuman: true, unresolved: 1 }),
    "wait-threads",
  );
});

Deno.test("diffStats counts added and removed lines and files, not headers", () => {
  const diffs = [
    { new_path: "a.ts", diff: "@@ -1,2 +1,2 @@\n-old\n+new\n same\n" },
    { new_path: "b.ts", diff: "@@ -0,0 +1,2 @@\n+x\n+y\n" },
  ];
  assertEquals(diffStats(diffs), {
    lines: 4,
    files: 2,
    paths: ["a.ts", "b.ts"],
  });
});

Deno.test("riskReasons is empty for a small comment-only change", () => {
  assertEquals(
    riskReasons({ lines: 5, files: 2, paths: ["scripts/a.ps1", "README.md"] }),
    [],
  );
});

Deno.test("riskReasons flags size", () => {
  assertEquals(
    riskReasons({ lines: 201, files: 1, paths: ["a.ts"] }).length,
    1,
  );
  assertEquals(
    riskReasons({ lines: 10, files: 11, paths: ["a.ts"] }).length,
    1,
  );
});

Deno.test("riskReasons flags sensitive paths", () => {
  for (
    const path of [
      ".gitlab-ci.yml",
      "terraform/main.tf",
      "cookbooks/x/Policyfile.rb",
      "Dockerfile",
      "package-lock.json",
      "deno.lock",
      "src/auth/login.ts",
      "certs/ca.pem",
      "config/secrets.yml",
    ]
  ) {
    assertEquals(
      riskReasons({ lines: 3, files: 1, paths: [path] }).length,
      1,
      path,
    );
  }
});

Deno.test("riskReasons includes the reason I recorded", () => {
  assertEquals(
    riskReasons({ lines: 3, files: 1, paths: ["a.ts"] }, "Changes retry logic"),
    ["Flagged in review: Changes retry logic"],
  );
});

Deno.test("noticeName is a safe instance name", () => {
  assertEquals(noticeName("a/b.c", 7), "notice_a_b_c_7");
});

Deno.test("issueBody links the MR and lists every reason", () => {
  const body = issueBody(
    {
      project: "p/q",
      iid: 3,
      title: "T",
      url: "https://x/3",
      sha: "abcdef123456",
    },
    ["Large change: 300 lines", "Touches sensitive path: .gitlab-ci.yml"],
  );
  assertEquals(body.includes("https://x/3"), true);
  assertEquals(body.includes("abcdef12"), true);
  assertEquals(body.includes("- Large change: 300 lines"), true);
  assertEquals(body.includes("- Touches sensitive path: .gitlab-ci.yml"), true);
});

Deno.test("checkoutDir is predictable and safe for any project path", () => {
  assertEquals(
    checkoutDir("group/project", 335),
    "/tmp/swamp-mr-review/group_project-335",
  );
  assertEquals(checkoutDir("../x y", 1), "/tmp/swamp-mr-review/_x_y-1");
});

Deno.test("authHeader is Basic auth with the token as password", () => {
  assertEquals(authHeader("tok"), "Authorization: Basic " + btoa("oauth2:tok"));
});

Deno.test("parseIssueMr reads project, iid and short sha from a notice issue", () => {
  const body = [
    "Approve? https://gitlab.example.com/group/project/-/merge_requests/1",
    "",
    "group/project!1: T",
    "Head commit: 029eda80",
  ].join("\n");
  assertEquals(parseIssueMr(body), {
    project: "group/project",
    iid: 1,
    sha: "029eda80",
  });
  assertEquals(parseIssueMr("just a note"), null);
});

Deno.test("staleReason says why a notice issue no longer needs me", () => {
  const live = {
    mrState: "opened",
    approvedByMe: false,
    headSha: "029eda80ffff",
    issueSha: "029eda80",
    reasons: ["Large change: 300 changed lines"],
  };
  assertEquals(staleReason(live), null);
  assertEquals(staleReason({ ...live, mrState: "merged" }), "MR is merged");
  assertEquals(staleReason({ ...live, mrState: "closed" }), "MR is closed");
  assertEquals(
    staleReason({ ...live, approvedByMe: true }),
    "MR is already approved",
  );
  assertEquals(
    staleReason({ ...live, headSha: "bbbbbbbb1111" }),
    "A new commit landed after this issue",
  );
  assertEquals(
    staleReason({ ...live, reasons: [] }),
    "No reason left to hold this MR",
  );
});

const hunk = (body: string) => ({ new_path: "a.sh", diff: body });

Deno.test("threadResponse counts replies from other people, not mine", () => {
  const r = threadResponse(
    {
      id: "d1",
      notes: [
        {
          author: { username: "me" },
          position: { new_path: "a.sh", new_line: 10, head_sha: "old" },
        },
        { author: { username: "dev" } },
        { author: { username: "me" } },
        { author: { username: "dev" } },
      ],
    },
    "me",
    [],
  );
  assertEquals(r.replies, 2);
  assertEquals(r.startedByMe, true);
});

Deno.test("threadResponse sees the commented line change since the thread", () => {
  const diff = "@@ -8,5 +8,5 @@\n a\n b\n-old line\n+new line\n c\n d\n";
  const r = threadResponse(
    {
      id: "d1",
      notes: [{
        author: { username: "me" },
        position: { new_path: "a.sh", new_line: 10, head_sha: "old" },
      }],
    },
    "me",
    [hunk(diff)],
  );
  assertEquals(r.fileChanged, true);
  assertEquals(r.lineChanged, true);
});

Deno.test("threadResponse says a change far from the line did not answer it", () => {
  const diff = "@@ -40,3 +40,3 @@\n a\n-x\n+y\n b\n";
  const r = threadResponse(
    {
      id: "d1",
      notes: [{
        author: { username: "me" },
        position: { new_path: "a.sh", new_line: 10, head_sha: "old" },
      }],
    },
    "me",
    [hunk(diff)],
  );
  assertEquals(r.fileChanged, true);
  assertEquals(r.lineChanged, false);
});

Deno.test("threadResponse has no line signal for a thread without a position", () => {
  const r = threadResponse(
    { id: "d1", notes: [{ author: { username: "me" } }] },
    "me",
    [hunk("@@ -1,1 +1,1 @@\n-a\n+b\n")],
  );
  assertEquals(r.fileChanged, false);
  assertEquals(r.lineChanged, false);
});

const thread10 = {
  id: "d1",
  notes: [{
    author: { username: "me" },
    position: { new_path: "a.sh", new_line: 10, head_sha: "old" },
  }],
};

Deno.test("threadResponse treats a change 3 lines away as near and 4 as far", () => {
  const at = (n: number) => `@@ -${n},1 +${n},1 @@\n-x\n+y\n`;
  assertEquals(
    threadResponse(thread10, "me", [hunk(at(13))]).lineChanged,
    true,
  );
  assertEquals(
    threadResponse(thread10, "me", [hunk(at(14))]).lineChanged,
    false,
  );
});

Deno.test("threadResponse finds a file that was renamed after the thread", () => {
  const renamed = {
    new_path: "b.sh",
    old_path: "a.sh",
    diff: "@@ -10,1 +10,1 @@\n-x\n+y\n",
  };
  const r = threadResponse(thread10, "me", [renamed]);
  assertEquals(r.fileChanged, true);
  assertEquals(r.lineChanged, true);
});

Deno.test("threadResponse says unknown when GitLab withheld the diff text", () => {
  for (const f of [{ too_large: true }, { collapsed: true }, { diff: "" }]) {
    const r = threadResponse(thread10, "me", [
      { new_path: "a.sh", diff: "x", ...f },
    ]);
    assertEquals(r.fileChanged, true);
    assertEquals(r.diffUnknown, true);
  }
  assertEquals(
    threadResponse(thread10, "me", [hunk("@@ -1,1 +1,1 @@\n-x\n+y\n")])
      .diffUnknown,
    false,
  );
});

Deno.test("threadResponse anchors on old_line when the comment is on a deleted line", () => {
  const deleted = {
    id: "d1",
    notes: [{
      author: { username: "me" },
      position: {
        new_path: "a.sh",
        new_line: null,
        old_line: 10,
        head_sha: "old",
      },
    }],
  };
  const r = threadResponse(deleted, "me", [
    hunk("@@ -10,1 +10,1 @@\n-x\n+y\n"),
  ]);
  assertEquals(r.lineChanged, true);
});

Deno.test("threadResponse is not fooled by lines added above the comment", () => {
  // Old-side numbers: three lines added at old line 1 do not touch line 10.
  const r = threadResponse(thread10, "me", [
    hunk("@@ -1,0 +1,3 @@\n+a\n+b\n+c\n"),
  ]);
  assertEquals(r.fileChanged, true);
  assertEquals(r.lineChanged, false);
});

Deno.test("compareUrl diffs the two commits directly, not from the merge base", () => {
  assertEquals(
    compareUrl(7, "aaa", "bbb"),
    "/projects/7/repository/compare?from=aaa&to=bbb&straight=true",
  );
});

const mine = (sha: string, line = 10) => ({
  id: `d-${sha}`,
  notes: [{
    author: { username: "me" },
    position: { new_path: "a.sh", new_line: line, head_sha: sha },
  }],
});

Deno.test("collectThreadChanges fetches one compare per starting commit", async () => {
  const calls: string[] = [];
  const out = await collectThreadChanges(
    [mine("s1"), mine("s1", 20), mine("s2")],
    "me",
    "head",
    (from) => {
      calls.push(from);
      return Promise.resolve({ diffs: [], timedOut: false });
    },
  );
  assertEquals(calls, ["s1", "s2"]);
  assertEquals(out.length, 3);
});

Deno.test("collectThreadChanges skips the compare when the thread is at head", async () => {
  let called = false;
  const out = await collectThreadChanges([mine("head")], "me", "head", () => {
    called = true;
    return Promise.resolve({ diffs: [], timedOut: false });
  });
  assertEquals(called, false);
  assertEquals(out[0].diffUnknown, false);
});

Deno.test("collectThreadChanges marks one failed compare unknown and keeps the rest", async () => {
  const out = await collectThreadChanges(
    [mine("gone"), mine("ok")],
    "me",
    "head",
    (from) =>
      from === "gone" ? Promise.reject(new Error("404")) : Promise.resolve({
        diffs: [{ new_path: "a.sh", diff: "@@ -10,1 +10,1 @@\n-x\n+y\n" }],
        timedOut: false,
      }),
  );
  assertEquals(out[0].diffUnknown, true);
  assertEquals(out[1].diffUnknown, false);
  assertEquals(out[1].lineChanged, true);
});

Deno.test("collectThreadChanges marks a timed-out compare unknown", async () => {
  const out = await collectThreadChanges(
    [mine("s1")],
    "me",
    "head",
    () => Promise.resolve({ diffs: [], timedOut: true }),
  );
  assertEquals(out[0].diffUnknown, true);
});

Deno.test("isUnclaimed accepts an open MR with no reviewer and no approval", () => {
  assertEquals(isUnclaimed({ reviewers: [], draft: false }, []), true);
});

Deno.test("isUnclaimed rejects an MR that already has a reviewer", () => {
  assertEquals(
    isUnclaimed({ reviewers: [{ username: "x" }], draft: false }, []),
    false,
  );
});

Deno.test("isUnclaimed rejects an MR someone approved", () => {
  assertEquals(isUnclaimed({ reviewers: [], draft: false }, ["x"]), false);
});

Deno.test("isUnclaimed rejects a draft", () => {
  assertEquals(isUnclaimed({ reviewers: [], draft: true }, []), false);
});

Deno.test("isGroupNamespace accepts a group project", () => {
  assertEquals(isGroupNamespace("group"), true);
});

Deno.test("isGroupNamespace rejects a personal namespace", () => {
  assertEquals(isGroupNamespace("user"), false);
  assertEquals(isGroupNamespace(undefined), false);
});

Deno.test("cloneArgs turns off the LFS filter so git-lfs need not be on PATH", () => {
  const args = cloneArgs("tok", 1, "feat", "https://h/p.git", "/tmp/d");
  for (
    const c of [
      "filter.lfs.process=",
      "filter.lfs.smudge=",
      "filter.lfs.required=false",
    ]
  ) {
    assertEquals(args.includes(c), true, c);
  }
  assertEquals(args.slice(-2), ["https://h/p.git", "/tmp/d"]);
});

const mineAt = (file?: string, line?: number) => ({
  notes: [{
    author: { username: "me" },
    resolvable: true,
    position: file ? { new_path: file, new_line: line } : undefined,
  }],
});

Deno.test("threadBlock allows a first thread", () => {
  assertEquals(threadBlock([], "me", undefined, undefined), null);
});

Deno.test("threadBlock refuses a fifth thread of mine, resolved or not", () => {
  const four = [1, 2, 3, 4].map((n) => mineAt("a.ts", n));
  assertEquals(typeof threadBlock(four, "me", "b.ts", 9), "string");
});

Deno.test("threadBlock does not count other people's threads", () => {
  const theirs = [1, 2, 3, 4].map(() => ({
    notes: [{ author: { username: "x" }, resolvable: true }],
  }));
  assertEquals(threadBlock(theirs, "me", undefined, undefined), null);
});

Deno.test("threadBlock refuses a second thread on the same file and line", () => {
  assertEquals(
    typeof threadBlock([mineAt("a.ts", 5)], "me", "a.ts", 5),
    "string",
  );
  assertEquals(threadBlock([mineAt("a.ts", 5)], "me", "a.ts", 6), null);
});
