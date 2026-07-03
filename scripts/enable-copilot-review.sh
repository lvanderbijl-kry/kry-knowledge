#!/usr/bin/env bash
#
# enable-copilot-review.sh
#
# Creates (or updates) a repo-level GitHub branch ruleset on the default branch
# that automatically requests a GitHub Copilot code review on every pull request
# — including on new pushes to an open PR.
#
# This backs the Kry PR flow: `kry-pr-comment-handler` waits for Copilot's
# automatic review before handling comments, so the review must fire on open and
# on every subsequent push.
#
# Idempotent: if a repo-level ruleset with the target name already exists it is
# updated in place (PUT); otherwise it is created (POST). Org-level rulesets
# (source_type "Organization") that happen to surface on this repo are left
# untouched.
#
# Prerequisites:
#   * `gh` CLI, authenticated (`gh auth status`).
#   * Repo-admin rights — creating/updating a ruleset requires admin. A human
#     with admin may need to run this, or click through the UI steps in
#     docs/copilot-code-review.md.
#   * A Copilot Pro / Pro+ / Enterprise plan on the account/org. Without a
#     Copilot plan the ruleset is still created, but no review is posted.
#
# Usage:
#   scripts/enable-copilot-review.sh [owner/repo]
#
# If owner/repo is omitted it is inferred from the current git repo via `gh`.
# Environment overrides:
#   RULESET_NAME   name of the ruleset (default: "Automatic Copilot Code Review")
#   REVIEW_ON_PUSH review new pushes: true|false (default: true)
#   REVIEW_DRAFTS  review draft PRs: true|false  (default: false)
#
set -euo pipefail

RULESET_NAME="${RULESET_NAME:-Automatic Copilot Code Review}"
REVIEW_ON_PUSH="${REVIEW_ON_PUSH:-true}"
REVIEW_DRAFTS="${REVIEW_DRAFTS:-false}"

DOCS_HINT="See docs/copilot-code-review.md for the manual UI steps."

err()  { printf '\033[31m%s\033[0m\n' "$*" >&2; }
info() { printf '%s\n' "$*"; }

# Escape an arbitrary string so it can be embedded in a JSON double-quoted
# value. RULESET_NAME is env-overridable, so a name with quotes/backslashes or
# newlines would otherwise produce an invalid (or unintentionally extended)
# request body.
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"    # backslash first
  s="${s//\"/\\\"}"    # double quote
  s="${s//$'\n'/\\n}"  # newline
  s="${s//$'\r'/\\r}"  # carriage return
  s="${s//$'\t'/\\t}"  # tab
  printf '%s' "$s"
}

# The boolean parameters are injected into JSON as raw tokens, so they must be
# exactly true/false or the payload becomes invalid JSON.
for var in REVIEW_ON_PUSH REVIEW_DRAFTS; do
  case "${!var}" in
    true|false) ;;
    *) err "$var must be 'true' or 'false' (got: '${!var}')."; exit 1 ;;
  esac
done

manual_steps() {
  cat <<EOF

────────────────────────────────────────────────────────────────────────────
Fall back to the GitHub UI (repo Settings → Rules → Rulesets):

  1. New ruleset → New branch ruleset.
  2. Name it "${RULESET_NAME}", set Enforcement status to "Active".
  3. Target branches → Add target → "Include default branch".
  4. Under Rules, enable "Automatically request Copilot code review".
       - Tick "Review new pushes" so a push to an open PR re-triggers a review.
  5. Save changes.

Prerequisite: a Copilot Pro / Pro+ / Enterprise plan must be active on the
account/org, otherwise the ruleset saves but no review is posted.
Docs: https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/configure-automatic-review
────────────────────────────────────────────────────────────────────────────
EOF
}

# ---- preflight ---------------------------------------------------------------

if ! command -v gh >/dev/null 2>&1; then
  err "gh CLI not found. Install it: https://cli.github.com/"
  err "Cannot configure the ruleset automatically."
  manual_steps
  exit 0
fi

if ! gh auth status >/dev/null 2>&1; then
  err "gh is not authenticated. Run: gh auth login"
  manual_steps
  exit 0
fi

REPO="${1:-}"
if [ -z "$REPO" ]; then
  if ! REPO="$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null)"; then
    err "Could not infer the repo. Pass it explicitly: $0 owner/repo"
    manual_steps
    exit 0
  fi
fi
info "Repo: $REPO"
info "Ruleset: \"$RULESET_NAME\" (review_on_push=$REVIEW_ON_PUSH, review_drafts=$REVIEW_DRAFTS)"

# ---- payload -----------------------------------------------------------------
# Target the default branch via the ~DEFAULT_BRANCH meta-ref so this keeps
# working if the default branch is ever renamed. The ruleset name is JSON-escaped
# because it is env-overridable; the booleans were validated above.

RULESET_NAME_JSON="$(json_escape "$RULESET_NAME")"

payload="$(cat <<EOF
{
  "name": "${RULESET_NAME_JSON}",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": {
      "include": ["~DEFAULT_BRANCH"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "copilot_code_review",
      "parameters": {
        "review_on_push": ${REVIEW_ON_PUSH},
        "review_draft_pull_requests": ${REVIEW_DRAFTS}
      }
    }
  ]
}
EOF
)"

# ---- find existing repo-level ruleset by name --------------------------------
# The list endpoint also returns org-sourced rulesets; only ones with
# source_type "Repository" can be updated through the repo endpoint, so filter
# to those before matching on name. `gh api` bundles jq via its --jq flag.

existing_id="$(RULESET_NAME="$RULESET_NAME" gh api "repos/${REPO}/rulesets" \
  --jq '[.[] | select(.source_type=="Repository" and .name==env.RULESET_NAME)][0].id // empty' \
  2>/dev/null || true)"

# ---- create or update --------------------------------------------------------

run_api() {  # method endpoint  -> writes response to stdout, errors to $api_err
  local method="$1" endpoint="$2"
  api_err="$(mktemp)"
  printf '%s' "$payload" | gh api -X "$method" "$endpoint" --input - 2>"$api_err"
}

if [ -n "$existing_id" ]; then
  info "Updating existing repo ruleset id=$existing_id ..."
  action="update"
  endpoint="repos/${REPO}/rulesets/${existing_id}"
  method="PUT"
else
  info "Creating repo ruleset ..."
  action="create"
  endpoint="repos/${REPO}/rulesets"
  method="POST"
fi

if run_api "$method" "$endpoint" >/dev/null; then
  info "✅ Ruleset ${action}d on $REPO — Copilot will auto-review PRs on the default branch."
  [ "$REVIEW_ON_PUSH" = "true" ] && info "   New pushes to an open PR will trigger a re-review."
  info ""
  info "Note: applying this required repo-admin rights. Confirm a Copilot plan is"
  info "active on the account/org, then open a throwaway PR to verify a review is"
  info "auto-requested."
  rm -f "$api_err"
  exit 0
fi

# ---- failure handling --------------------------------------------------------

reason="$(cat "$api_err" 2>/dev/null || true)"
rm -f "$api_err"
err "GitHub API ${method} ${endpoint} failed:"
err "$reason"

# If the API doesn't recognise the Copilot rule type, don't fail silently —
# print the manual UI steps and exit 0 with guidance.
if printf '%s' "$reason" | grep -qiE 'copilot|rule type|invalid.*rule|unknown.*rule|not.*support'; then
  err ""
  err "The rulesets API may not expose the automatic-Copilot-review rule on this"
  err "account/org yet. $DOCS_HINT"
  manual_steps
  exit 0
fi

# Permission problems are actionable but genuinely blocking — surface them.
if printf '%s' "$reason" | grep -qiE 'permission|admin|403|not accessible|Resource not accessible'; then
  err ""
  err "This looks like a permissions problem — creating a ruleset needs repo-admin."
  err "Ask a repo admin to run this script, or apply it via the UI. $DOCS_HINT"
  manual_steps
  exit 1
fi

err ""
err "Unexpected failure. $DOCS_HINT"
manual_steps
exit 1
