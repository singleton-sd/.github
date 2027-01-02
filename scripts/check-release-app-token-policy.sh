#!/usr/bin/env bash
# Release-key policy for this repository's workflows (.github#110):
#   - only actions/release-app-token mints the singleton-release App token:
#     no workflow step uses actions/create-github-app-token directly, except
#     the generated never-run nested pins, the allowlisted workflows below and
#     autofix.yml's push job, for the singleton-autofix App (.github#154);
#   - secrets.RELEASE_APP_PRIVATE_KEY only ever reaches release-app-token's
#     private-key input (the transition fallback), never an env or run line;
#   - a job that uses release-app-token requests id-token: write, and in the
#     release workflows no other job does, except lib-publish's optional
#     storybook-deploy (.github#125, .github#173): exactly a call to
#     ./.github/workflows/pages-deploy-app.yml, the one job allowed to read
#     the Cloudflare Pages token (rules/ci.md), with contents: read and
#     id-token: write, no secrets: and no steps.
#   - no release-app-token step passes app-id, key-vault-name or
#     azure-subscription-id, or any of vars.RELEASE_APP_ID,
#     vars.AZURE_RELEASE_KEY_VAULT_NAME, vars.AZURE_RELEASE_CLIENT_ID and
#     vars.AZURE_TENANT_ID: the action reads its settings from App
#     Configuration and has the IDs built in (.github#275).
# Usage: check-release-app-token-policy.sh [repo-root]
set -euo pipefail

ROOT="$(cd "${1:-$(dirname "$0")/..}" && pwd)"

python3 -I - "$ROOT" <<'PY'
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(sys.argv[1])
WORKFLOWS = ROOT / ".github" / "workflows"
# Different Apps (template read App, write App on the repos made from it), not singleton-release.
DIRECT_TOKEN_ALLOWED = {"db-template-sync.yml", "app-template-update.yml"}
# autofix.yml's push job, for the singleton-autofix App (.github#154): exactly
# these inputs and this if:, so it cannot get another App, repository or
# permission, or run without the key.
AUTOFIX_TOKEN = ("autofix.yml", "push")
AUTOFIX_TOKEN_IF = "${{ steps.repo.outputs.app == 'true' }}"
AUTOFIX_TOKEN_WITH = {
    "app-id": "${{ vars.AUTOFIX_APP_ID }}",
    "private-key": "${{ secrets.autofix_app_private_key }}",
    "owner": "${{ github.repository_owner }}",
    "repositories": "${{ steps.repo.outputs.name }}",
    "permission-contents": "write",
}
# Marketing Pages deploys: the retired preview mode (.github#277, still on @v1
# until .github#301 and #283) runs on pull requests, which the main-only
# credential can never serve, and the callers are not on Key Vault yet.
DEFERRED = {"pages-deploy.yml"}
# Jobs here may hold id-token: write only to mint the App token.
RELEASE_WORKFLOWS = {"release-version.yml", "lib-publish.yml"}
# The only other jobs in RELEASE_WORKFLOWS that may hold id-token: write:
# each must be exactly a call to pages-deploy-app.yml (.github#173).
CLOUDFLARE_DEPLOY_JOBS = {("lib-publish.yml", "storybook-deploy")}
DEPLOY_CALL = "./.github/workflows/pages-deploy-app.yml"
DEPLOY_CALL_KEYS = {"name", "needs", "if", "permissions", "concurrency", "uses", "with"}
DEPLOY_CALL_PERMISSIONS = {"contents": "read", "id-token": "write"}
# The gate that keeps a live, token-reading deploy off pull requests and
# other refs, and its queue: pinned exactly too.
DEPLOY_CALL_NEEDS = ["plan", "storybook-build"]
DEPLOY_CALL_IF = (
    "${{ !cancelled() && needs.storybook-build.result == 'success' && (inputs.dry_run || "
    "((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && "
    "github.ref == format('refs/heads/{0}', github.event.repository.default_branch))) }}"
)
DEPLOY_CALL_CONCURRENCY = {
    "group": "lib-publish-storybook-${{ github.repository }}-${{ inputs.storybook_pages_project }}-${{ inputs.dry_run && format('dry-run-{0}', github.run_id) || 'live' }}",
    "cancel-in-progress": False,
}
# Exactly what lib-publish passes: no functions, the deploy app by default,
# dry_run from the caller. Any change here is a policy change.
DEPLOY_CALL_WITH = {
    "projects": "${{ inputs.storybook_pages_project }}=${{ needs.storybook-build.outputs.artifact }}",
    "production_branch": "${{ github.event.repository.default_branch }}",
    "account_id": "${{ inputs.storybook_cloudflare_account_id }}",
    "key_vault_name": "${{ inputs.storybook_key_vault_name }}",
    "token_secret_name": "${{ inputs.storybook_token_secret_name }}",
    "client_id": "${{ inputs.storybook_azure_client_id || '12e5d608-a6c7-4a4a-8aaf-c068e14daa48' }}",
    "newest_release_tag": "${{ needs.plan.outputs.tag }}",
    "tag_prefix": "${{ inputs.tag_prefix }}",
    "commit_hash": "${{ needs.storybook-build.outputs.sha }}",
    "dry_run": "${{ inputs.dry_run }}",
}
TOKEN_ACTION = re.compile(r"(^|/)actions/release-app-token(@|$)")
SECRET = re.compile(r"secrets\.RELEASE_APP_PRIVATE_KEY")
# Settings the action reads itself since .github#275.
RETIRED_INPUTS = ("app-id", "key-vault-name", "azure-subscription-id")
RETIRED_VARS = re.compile(r"(vars|secrets)\.(RELEASE_APP_ID|AZURE_RELEASE_KEY_VAULT_NAME|AZURE_RELEASE_CLIENT_ID|AZURE_TENANT_ID)\b")
errors = []


def steps_of(job):
    steps = job.get("steps") if isinstance(job, dict) else None
    return steps if isinstance(steps, list) else []


def mentions_secret(value):
    if isinstance(value, str):
        return bool(SECRET.search(value))
    if isinstance(value, dict):
        return any(mentions_secret(v) for v in value.values())
    if isinstance(value, list):
        return any(mentions_secret(v) for v in value)
    return False


for path in sorted(WORKFLOWS.glob("*.yml")):
    name = path.name
    try:
        loaded = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        errors.append(f"{name}: YAML parse error: {exc}")
        continue
    jobs = loaded.get("jobs") if isinstance(loaded, dict) else None
    if not isinstance(jobs, dict):
        continue
    # A called workflow with no top-level permissions lets every job without
    # its own inherit the caller's grant, id-token: write included.
    if name in RELEASE_WORKFLOWS and not isinstance(loaded.get("permissions"), (dict, str)):
        errors.append(f"{name}: set top-level permissions (for example permissions: {{}}); without it jobs inherit the caller's id-token: write")
    for job_id, job in jobs.items():
        if not isinstance(job, dict):
            continue
        # A job without its own permissions inherits the workflow's.
        perms = job.get("permissions") if "permissions" in job else loaded.get("permissions")
        # write-all grants id-token: write too.
        id_token = (isinstance(perms, dict) and perms.get("id-token") == "write") or perms == "write-all"
        uses_token_action = False
        for index, step in enumerate(steps_of(job)):
            if not isinstance(step, dict):
                continue
            where = f"{name}: job '{job_id}' step {index + 1} ({step.get('name', 'unnamed')})"
            uses = step.get("uses") if isinstance(step.get("uses"), str) else ""
            never_runs = str(step.get("name", "")).startswith("Lock nested pin ") and "run_attempt == 0" in str(step.get("if", ""))
            if "actions/create-github-app-token" in uses and not never_runs and name not in DIRECT_TOKEN_ALLOWED | DEFERRED:
                if (name, job_id) == AUTOFIX_TOKEN:
                    if step.get("with") != AUTOFIX_TOKEN_WITH or step.get("if") != AUTOFIX_TOKEN_IF:
                        errors.append(f"{where}: the singleton-autofix token step's if: and with: must be exactly AUTOFIX_TOKEN_IF and AUTOFIX_TOKEN_WITH")
                else:
                    errors.append(f"{where}: mint the singleton-release token with actions/release-app-token, not actions/create-github-app-token")
            is_token_action = bool(TOKEN_ACTION.search(uses))
            uses_token_action = uses_token_action or is_token_action
            if name in DEFERRED:
                continue
            for key in ("env", "run"):
                if mentions_secret(step.get(key)):
                    errors.append(f"{where}: secrets.RELEASE_APP_PRIVATE_KEY in {key}; pass it only as release-app-token's private-key")
            with_block = step.get("with") if isinstance(step.get("with"), dict) else {}
            for key, value in with_block.items():
                if is_token_action and key in RETIRED_INPUTS:
                    errors.append(f"{where}: release-app-token's {key} input is retired; the action reads it from App Configuration (.github#275)")
                if is_token_action and RETIRED_VARS.search(str(value)):
                    errors.append(f"{where}: with.{key} passes a retired release variable; the action has its settings built in or reads them from App Configuration (.github#275)")
                if mentions_secret(value) and not (is_token_action and key == "private-key"):
                    errors.append(f"{where}: secrets.RELEASE_APP_PRIVATE_KEY in with.{key}; pass it only as release-app-token's private-key")
        if mentions_secret(job.get("env")):
            errors.append(f"{name}: job '{job_id}': secrets.RELEASE_APP_PRIVATE_KEY in job env")
        if uses_token_action and not id_token:
            errors.append(f"{name}: job '{job_id}' uses release-app-token but does not request id-token: write")
        if (name, job_id) in CLOUDFLARE_DEPLOY_JOBS:
            where = f"{name}: job '{job_id}'"
            if job.get("uses") != DEPLOY_CALL:
                errors.append(f"{where} holds id-token: write only to call {DEPLOY_CALL} (rules/ci.md, .github#173); it may not run steps or call another workflow")
            extra = sorted(set(job) - DEPLOY_CALL_KEYS)
            if extra:
                errors.append(f"{where}: the pages-deploy-app call may set only {', '.join(sorted(DEPLOY_CALL_KEYS))}; found {', '.join(extra)}")
            if job.get("permissions") != DEPLOY_CALL_PERMISSIONS:
                errors.append(f"{where}: the pages-deploy-app call grants exactly contents: read and id-token: write")
            if job.get("needs") != DEPLOY_CALL_NEEDS or job.get("if") != DEPLOY_CALL_IF or job.get("concurrency") != DEPLOY_CALL_CONCURRENCY:
                errors.append(f"{where}: the pages-deploy-app call's needs, if and concurrency must be exactly DEPLOY_CALL_NEEDS, DEPLOY_CALL_IF and DEPLOY_CALL_CONCURRENCY in scripts/check-release-app-token-policy.sh (live only on push or workflow_dispatch from the default branch)")
            if job.get("with") != DEPLOY_CALL_WITH:
                errors.append(f"{where}: the pages-deploy-app call's with: must be exactly DEPLOY_CALL_WITH in scripts/check-release-app-token-policy.sh (no functions, the deploy app's client id by default)")
            continue
        if name in RELEASE_WORKFLOWS and id_token and not uses_token_action:
            errors.append(f"{name}: job '{job_id}' requests id-token: write but does not mint the App token; keep id-token in the token job only")

if errors:
    for item in errors:
        print(f"::error::{item}", file=sys.stderr)
        print(item, file=sys.stderr)
    sys.exit(1)

print("check-release-app-token-policy: passed")
PY
