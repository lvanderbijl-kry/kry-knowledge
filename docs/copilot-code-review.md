# Automatic Copilot code review on PRs

This repo **can be configured so every pull request automatically gets a GitHub
Copilot code review** — on PR open and on each subsequent push. The ruleset that
enables this lives in GitHub repo settings, not in the repo, so it must be
applied once (via the script or UI below) before it takes effect. This backs the
Kry PR flow: the `kry-pr-comment-handler` step waits for Copilot's automatic
review before handling comments, so once enabled the review must fire reliably.

As of September 2025 this is a **standalone branch-ruleset rule** — it is no
longer tied to "require a pull request before merging". A branch ruleset on the
default branch with **"Automatically request Copilot code review"** (plus
**"Review new pushes"**) triggers a Copilot review on PR open and on subsequent
pushes.

## Prerequisites

- A **Copilot Pro / Pro+ / Enterprise** plan must be active on the account or
  org. Without it the ruleset still saves, but no review is posted.
- **Repo-admin rights** to create or update the ruleset (via script or UI).

## Apply it with the script (recommended)

```bash
scripts/enable-copilot-review.sh            # infers the repo from the checkout
scripts/enable-copilot-review.sh owner/repo # or target an explicit repo
```

The script uses `gh api` to create — or, if it already exists, update — a
repo-level branch ruleset named **"Automatic Copilot Code Review"** targeting
the default branch, with the automatic-Copilot-review rule enabled and "review
new pushes" on. It is idempotent, so re-running it is safe. It only touches
repo-level rulesets; any org-level ruleset that surfaces on the repo is left
alone.

If the rulesets API on this account/org does not expose the Copilot-review rule
type, the script prints the manual UI steps below instead of failing silently.

Applying the ruleset requires repo-admin rights — a human with admin may need
to run the script or click through the UI.

## Fallback: apply it in the GitHub UI

Repo **Settings → Rules → Rulesets**:

1. **New ruleset → New branch ruleset**.
2. Name it **"Automatic Copilot Code Review"**, set **Enforcement status** to
   **Active**.
3. **Target branches → Add target → Include default branch**.
4. Under **Rules**, enable **"Automatically request Copilot code review"**.
   - Tick **"Review new pushes"** so a push to an open PR re-triggers a review.
5. **Save changes**.

## Verify

1. Run the script with an admin token (or apply the UI steps).
2. Open a throwaway PR — confirm **Copilot** is auto-requested as a reviewer and
   posts a review.
3. Push another commit to that PR — confirm a re-review is triggered.

## References

- GitHub docs — [Configure automatic code review by Copilot](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/configure-automatic-review)
