#!/usr/bin/env bash
# Release-key policy for this repository's workflows (.github#110):
#   - only actions/release-app-token mints the singleton-release App token:
#     no workflow step uses actions/create-github-app-token directly, except
#     the generated never-run nested pins and the allowlisted workflows below;
#   - secrets.RELEASE_APP_PRIVATE_KEY only ever reaches release-app-token's
#     private-key input (the transition fallback), never an env or run line;
#   - a job that uses release-app-token requests id-token: write, and in the
#     release workflows no other job does, except lib-publish's optional
#     storybook-deploy (.github#125), which reads the Cloudflare Pages token
#     over OIDC: it may not mint the App token, check out anything but this
#     repository at the workflow's own SHA, use an action other than
#     checkout, setup-node, download-artifact and azure/login, or have a
#     run: step other than a reviewed id or exactly
#     `bash|node .github-workflows-src/scripts/<file>`. The whole job is
#     pinned by sha256 (DEPLOY_JOB_SHA256), and its workflow has no
#     workflow-level env: or defaults:.
#   - no release-app-token step passes app-id, key-vault-name or
#     azure-subscription-id, or any of vars.RELEASE_APP_ID,
#     vars.AZURE_RELEASE_KEY_VAULT_NAME, vars.AZURE_RELEASE_CLIENT_ID and
#     vars.AZURE_TENANT_ID: the action reads its settings from App
#     Configuration and has the IDs built in (.github#275).
# Usage: check-release-app-token-policy.sh [repo-root]
set -euo pipefail

ROOT="$(cd "${1:-$(dirname "$0")/..}" && pwd)"

python3 - "$ROOT" <<'PY'
import hashlib
import json
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(sys.argv[1])
WORKFLOWS = ROOT / ".github" / "workflows"
# Different Apps (db-template read App, per-copy write App), not singleton-release.
DIRECT_TOKEN_ALLOWED = {"db-template-sync.yml"}
# Marketing Pages deploys: the retired preview mode (.github#277, still on @v1
# until .github#301 and #283) runs on pull requests, which the main-only
# credential can never serve, and the callers are not on Key Vault yet.
DEFERRED = {"pages-deploy.yml"}
# Jobs here may hold id-token: write only to mint the App token.
RELEASE_WORKFLOWS = {"release-version.yml", "lib-publish.yml"}
# The only other jobs in RELEASE_WORKFLOWS that may hold id-token: write.
CLOUDFLARE_DEPLOY_JOBS = {("lib-publish.yml", "storybook-deploy")}
WORKFLOW_REPO = "${{ job.workflow_repository }}"
WORKFLOW_SHA = "${{ job.workflow_sha }}"
# Actions the Cloudflare deploy job may use (pinned by SHA elsewhere).
DEPLOY_ACTIONS = ("actions/checkout@", "actions/setup-node@", "actions/download-artifact@", "azure/login@")
# The deploy job is pinned whole: the sha256 of its canonical JSON (every
# key: steps with their run, with, env and if; container, services,
# defaults, env...). Any edit fails self-ci until it is reviewed and this
# hash updated (the error prints the new one). The checks below keep clear
# messages for the common mistakes: inline run: steps only under these ids,
# otherwise exactly one helper of this repository (no '..', no arguments).
DEPLOY_JOB_SHA256 = {
    ("lib-publish.yml", "storybook-deploy"): "62b0f30dcbf2ac685a7f6ff672221a10f35c74b2bb96c40fea769a4ab36cc2a8",
}
DEPLOY_RUN_IDS = {"clear-helper", "install-wrangler", "check-output", "logout", "deploy", "summary"}
HELPER_RUN = re.compile(r"^(bash \.github-workflows-src/scripts/[A-Za-z0-9_-]+\.sh|node \.github-workflows-src/scripts/[A-Za-z0-9_-]+\.mjs)$")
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
            if uses_token_action:
                errors.append(f"{name}: job '{job_id}' is the Cloudflare deploy job; it must not mint the App token")
            for index, step in enumerate(steps_of(job)):
                if not isinstance(step, dict):
                    continue
                where = f"{name}: job '{job_id}' step {index + 1} ({step.get('name', 'unnamed')})"
                uses = step.get("uses") if isinstance(step.get("uses"), str) else ""
                with_block = step.get("with") if isinstance(step.get("with"), dict) else {}
                if "actions/checkout@" in uses and (with_block.get("repository") != WORKFLOW_REPO or with_block.get("ref") != WORKFLOW_SHA):
                    errors.append(f"{where}: the Cloudflare deploy job checks out this repository only (repository: {WORKFLOW_REPO}, ref: {WORKFLOW_SHA})")
                if uses and not uses.startswith(DEPLOY_ACTIONS):
                    errors.append(f"{where}: the Cloudflare deploy job may use only {', '.join(a.rstrip('@') for a in DEPLOY_ACTIONS)}")
                if "run" in step:
                    run = str(step.get("run", "")).strip()
                    if step.get("id") not in DEPLOY_RUN_IDS and not HELPER_RUN.fullmatch(run):
                        errors.append(f"{where}: the Cloudflare deploy job allows a run: step only under a reviewed id ({', '.join(sorted(DEPLOY_RUN_IDS))}) or as exactly 'bash|node .github-workflows-src/scripts/<file>'")
            canonical = json.dumps(job, sort_keys=True, separators=(",", ":"), default=str)
            digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            if digest != DEPLOY_JOB_SHA256.get((name, job_id)):
                errors.append(f"{name}: job '{job_id}' changed (sha256 {digest}); the Cloudflare deploy job is pinned whole: review the change, then update DEPLOY_JOB_SHA256")
            for key in ("env", "defaults"):
                if key in loaded:
                    errors.append(f"{name}: workflow-level {key}: would reach the Cloudflare deploy job '{job_id}'; set it per job")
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
