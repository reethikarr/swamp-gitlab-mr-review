# @reethikarr/gitlab-mr-review

Review-sweep methods for the `@webframp/gitlab` model. Plan which MRs
need a review, read them, post threads, and approve the ones that are
safe. Every approval needs a reviewed head commit, no open thread, no
flag for a human, and a green or absent pipeline.

## Use

Create the model once, then call the methods from a workflow:

```bash
swamp model create @webframp/gitlab gitlab
swamp model method run gitlab plan_reviews
swamp model method run gitlab approve_ready
```

Keep the GitLab token in a swamp vault, not in the definition:

```yaml
globalArguments:
  host: gitlab.example.com
  token: '${{ vault.get("default", "GITLAB_TOKEN") }}'
```

## Methods

- `plan_reviews`: list open MRs where you are reviewer and the head
  commit is not reviewed yet.
- `checkout_mr`: shallow-clone each queued MR branch, read-only.
- `add_mr_thread`: start a resolvable thread, inline when a file and
  line are given.
- `mark_reviewed`: remember the head commit of every queued MR.
- `thread_changes`: report replies and code changes on your threads.
- `flag_for_human`: record that an MR is too big or sensitive to approve
  alone. It applies to the current head commit only.
- `notify_needs_human`: open one issue per flagged MR.
- `close_stale_notices`: close notice issues that no longer apply.
- `approve_ready`: approve the MRs that meet every rule above.

## Watched authors

`WATCHED_AUTHORS` in the source is empty by default. Add usernames to
also queue unclaimed MRs from those authors.
