#!/usr/bin/env python3
"""Fail if a job that may mint an OIDC token runs code fetched at run time.

.github#209: a job that holds id-token: write must not run npx, pnpm dlx,
npm install, pip install or similar. Third-party code there could mint an
OIDC token and log in to any Azure app that trusts the subject
(rules/ci.md). Pinned tools run from a lockfile with --ignore-scripts
(npm ci --ignore-scripts), or in a digest-pinned container that gets no
environment.

A job holds id-token: write when its own permissions grant it, or it sets
none and the workflow's do, or it sets none in a reusable workflow that sets
none (it then inherits the caller's). Scanned per job: every step's run: and
shell:, the job's and the workflow's defaults.run.shell, and the run: and
shell: steps of local composite actions (./actions/<name>, also through the
.github-workflows-src checkout), one level deep.

Usage: id-token-jobs.py <repo root> <workflow file>...  Exit 1 on a finding.
"""
import os
import re
import sys

import yaml

FLAGS = r"(?:\s+--?[\w-]+(?:=\S+)?)*"
FETCH = re.compile(
    r"(?:^|[\s;&|(`\"'])(?:npx|bunx|pnpx|uvx)\s"
    rf"|\bnpm{FLAGS}\s+(?:install|i|add|exec|x|init|create)\b"
    rf"|\bpnpm{FLAGS}\s+(?:dlx|add|create)\b"
    rf"|\byarn{FLAGS}\s+(?:dlx|add|create)\b"
    rf"|\bbun{FLAGS}\s+(?:add|x|install|i|create)\b"
    rf"|\b(?:uv\s+)?pip3?{FLAGS}\s+install\b"
    r"|\bpython3?\s+-m\s+pip\s+install\b"
    r"|\bpipx\s+run\b|\buv\s+tool\s+run\b"
    r"|\bgo\s+(?:install|run)\s+\S+@"
    r"|\b(?:gem|cargo)\s+install\b"
    r"|\bcorepack\s+enable\b"
    r"|\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b",
    re.M,
)
# Installs from a lockfile are allowed only without lifecycle scripts.
LOCK_INSTALL = re.compile(
    rf"\b(?:npm{FLAGS}\s+ci|pnpm{FLAGS}\s+(?:install|i)|yarn{FLAGS}\s+install)\b[^\n;&|]*"
)


def grants_id_token(perms):
    if perms in ("write-all",):
        return True
    return isinstance(perms, dict) and perms.get("id-token") == "write"


def commands(steps):
    """(label, text) for every run: and shell: in steps."""
    for index, step in enumerate(steps or []):
        label = step.get("name") or step.get("uses") or f"step {index + 1}"
        for key in ("run", "shell"):
            if step.get(key):
                yield f"{label} ({key})", str(step[key])


def local_action(root, uses):
    for prefix in ("./.github-workflows-src/actions/", "./actions/"):
        if uses.startswith(prefix):
            name = uses[len(prefix):].split("@")[0].strip("/")
            for file in ("action.yml", "action.yaml"):
                path = os.path.join(root, "actions", name, file)
                if os.path.isfile(path):
                    return path
    return None


def problems(text):
    out = []
    match = FETCH.search(text)
    if match:
        out.append(f"fetches code at run time ({match.group(0).strip()!r})")
    for lock in LOCK_INSTALL.finditer(text):
        if "--ignore-scripts" not in lock.group(0):
            out.append(f"installs without --ignore-scripts ({lock.group(0).strip()!r})")
    return out


def main(root, paths):
    findings = []
    for path in paths:
        with open(path, encoding="utf-8") as handle:
            doc = yaml.safe_load(handle) or {}
        triggers = doc.get("on", doc.get(True)) or {}
        reusable = "workflow_call" in (triggers if isinstance(triggers, (dict, list)) else [triggers])
        has_top = "permissions" in doc
        top = doc.get("permissions")
        top_shell = ((doc.get("defaults") or {}).get("run") or {}).get("shell")
        for name, job in (doc.get("jobs") or {}).items():
            if "permissions" in job:
                held = grants_id_token(job["permissions"])
            elif has_top:
                held = grants_id_token(top)
            else:
                held = reusable
            if not held:
                continue
            texts = list(commands(job.get("steps")))
            job_shell = ((job.get("defaults") or {}).get("run") or {}).get("shell")
            for label, shell in (("defaults.run.shell", job_shell), ("workflow defaults.run.shell", top_shell)):
                if shell:
                    texts.append((label, str(shell)))
            for step in job.get("steps") or []:
                action = local_action(root, str(step.get("uses") or ""))
                if action:
                    with open(action, encoding="utf-8") as handle:
                        adoc = yaml.safe_load(handle) or {}
                    for label, text in commands((adoc.get("runs") or {}).get("steps")):
                        texts.append((f"{os.path.relpath(action, root)}: {label}", text))
            for label, text in texts:
                for problem in problems(text):
                    findings.append(f"{os.path.relpath(path, root)}: job '{name}' holds id-token: write and '{label}' {problem}")
    for line in findings:
        print(f"::error::{line}")
    if findings:
        print("Run that tool in a job without id-token: write, from a lockfile with "
              "--ignore-scripts, or in a digest-pinned container (.github#209).")
        return 1
    print(f"OK no id-token job fetches code at run time ({len(paths)} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
