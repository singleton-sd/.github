#!/usr/bin/env python3
"""Deploy spool client for actions/deploy-spool (FR-IMG-03, IMG-02).

Writes one schema-2 request into the repo-scoped runner's spool and waits
for the root hook's status (rules/deploys.md, decision 2A on #27):

  {"schema": 2, "kind": "deploy", "repo": "singleton-sd/<app>",
   "sha": "<40 hex>", "digest": "sha256:<64 hex>",
   "services": ["api", "worker"], "request_id": "<run_id>-<attempt>",
   "run_id": "<run_id>"}

kind "db-migrate" (decision 3A on #28) sends no services and succeeds only
on "migrated". The request is written to a temp file in the spool, then
renamed to request.json. Inputs come from env (never argv):

  APP, SPOOL_DIR, STATUS_DIR, KIND, DIGEST, SERVICES, DRY_RUN,
  TIMEOUT_SECONDS, POLL_SECONDS, GITHUB_REF, GITHUB_REPOSITORY, GITHUB_SHA,
  GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY

Exit 0 only on the kind's success state. Standard library only.
"""
import json
import os
import re
import secrets
import signal
import sys
import tempfile
import time

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REPO_RE = re.compile(r"^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$")
SUCCESS = {"deploy": "deployed", "db-migrate": "migrated"}
STATE_RE = re.compile(r"^[a-z_]{1,40}$")
JOB_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}$")
FINAL_FAILURES = {"refused", "failed", "rolled_back", "rollback_failed", "failed_stopped"}


class SpoolError(Exception):
    pass


class SpoolBusy(SpoolError):
    """Another request is waiting; this run wrote nothing."""


def parse_services(raw):
    names = [part.strip() for part in re.split(r"[\n,]", raw or "") if part.strip()]
    if not names:
        raise SpoolError("services is empty: list the Coolify services to restart (for example api,worker).")
    for name in names:
        if not NAME_RE.match(name):
            raise SpoolError(f"invalid service name '{name}': use [a-z0-9-] (start with a letter or digit).")
    if len(set(names)) != len(names):
        raise SpoolError("services lists a name twice.")
    return names


def build_request(env):
    kind = env.get("KIND") or "deploy"
    if kind not in SUCCESS:
        raise SpoolError(f"kind must be deploy or db-migrate, not '{kind}'.")
    dry_raw = env.get("DRY_RUN") or "false"
    if dry_raw not in ("true", "false"):
        raise SpoolError("dry_run must be true or false.")
    dry_run = dry_raw == "true"
    ref = env.get("GITHUB_REF", "")
    if not dry_run and ref != "refs/heads/main":
        raise SpoolError(f"deploy-spool only deploys from main (ref is {ref or '(empty)'}). Use dry_run: true elsewhere.")
    app = env.get("APP", "")
    if not NAME_RE.match(app):
        raise SpoolError(f"invalid app '{app}': use [a-z0-9-].")
    digest = env.get("DIGEST", "")
    if not DIGEST_RE.match(digest):
        raise SpoolError("digest must be sha256:<64 lower-case hex> (deploy by digest, never by tag).")
    sha = env.get("GITHUB_SHA", "")
    if not SHA_RE.match(sha):
        raise SpoolError("GITHUB_SHA is not a 40-character commit SHA.")
    repo = env.get("GITHUB_REPOSITORY", "")
    if not REPO_RE.match(repo):
        raise SpoolError("GITHUB_REPOSITORY is invalid.")
    run_id = env.get("GITHUB_RUN_ID", "")
    attempt = env.get("GITHUB_RUN_ATTEMPT", "1")
    if not run_id.isdigit() or not attempt.isdigit():
        raise SpoolError("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be numbers.")
    job = env.get("GITHUB_JOB", "job")
    if not JOB_RE.match(job):
        raise SpoolError("GITHUB_JOB is invalid.")
    request = {
        "schema": 2,
        "kind": kind,
        "repo": repo,
        "sha": sha,
        "digest": digest,
        # Run attempt, kind and job for people reading the spool; the
        # random suffix keeps matrix legs and repeated reusable-workflow
        # calls with the same job key from reading each other's status.
        "request_id": f"{run_id}-{attempt}-{kind}-{job.lower()}-{secrets.token_hex(4)}",
        "run_id": run_id,
    }
    if kind == "deploy":
        request["services"] = parse_services(env.get("SERVICES", ""))
    elif (env.get("SERVICES") or "").strip():
        raise SpoolError("db-migrate takes no services.")
    return request


def write_request(spool_dir, request):
    if not os.path.isdir(spool_dir):
        raise SpoolError(f"spool directory {spool_dir} does not exist (is this the repo-scoped runner?).")
    final = os.path.join(spool_dir, "request.json")
    if os.path.exists(final):
        raise SpoolBusy("request.json is already waiting in the spool: another deploy has not been picked up.")
    fd, tmp = tempfile.mkstemp(prefix=".request-", suffix=".json", dir=spool_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(request, handle, sort_keys=True)
            handle.write("\n")
        os.chmod(tmp, 0o600)
        # link() never overwrites: a request written between the check above
        # and now makes this fail instead of being silently replaced.
        try:
            os.link(tmp, final)
        except FileExistsError as exc:
            raise SpoolBusy("request.json is already waiting in the spool: another deploy has not been picked up.") from exc
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return final


def withdraw_request(spool_dir, request_id):
    """Take back request.json if the hook has not claimed it yet, so a
    timed-out or cancelled run does not block the next deploy. The hook
    claims a request by renaming request.json away before it acts, so a
    rename here either wins (unclaimed) or finds nothing (claimed)."""
    final = os.path.join(spool_dir, "request.json")
    taken = os.path.join(spool_dir, f".withdrawn-{request_id}.json")
    try:
        os.rename(final, taken)
    except FileNotFoundError:
        return
    data = read_status(taken)
    if data is not None and data.get("request_id") == request_id:
        os.unlink(taken)
        print(f"Withdrew request {request_id}: the hook had not claimed it.")
        return
    # Another run's request: put it back.
    try:
        os.link(taken, final)
        os.unlink(taken)
    except FileExistsError:
        print(f"::warning::another run's request was moved to {taken} and could not be put back.")


def read_status(path):
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return None  # being written; read again next poll
    return data if isinstance(data, dict) else None


def clean(text):
    """Text from the host goes into outputs, ::error:: and the summary:
    no newlines or control characters, bounded length."""
    return re.sub(r"[\x00-\x1f\x7f]+", " ", str(text))[:200]


def status_state(data):
    """Hooks write 'state', 'status' or both (rules/deploys.md)."""
    value = data.get("state") or data.get("status")
    if not isinstance(value, str) or not value:
        return ""
    return value if STATE_RE.match(value) else "invalid"


def failed_services(data):
    """Per-service results, as a map {name: {state|status|ready, detail}} or a
    list of {name, ...}. A service fails when its state is a failure or
    ready is false."""
    raw = data.get("services")
    items = []
    if isinstance(raw, dict):
        items = [(name, value) for name, value in raw.items()]
    elif isinstance(raw, list):
        items = [(item.get("name"), item) for item in raw if isinstance(item, dict)]
    failed = []
    for name, value in items:
        if not isinstance(name, str) or not isinstance(value, dict):
            continue
        state = value.get("state") or value.get("status") or ""
        if not isinstance(state, str):
            state = ""  # unknown shape: judged by "ready" alone
        if value.get("ready") is False or state in FINAL_FAILURES or state == "not_ready":
            detail = value.get("detail") or value.get("error") or state or "not ready"
            failed.append(f"{clean(name)} ({clean(detail)})")
    return failed


def wait_for_status(path, kind, request_id, timeout, poll, clock=time.monotonic, sleep=time.sleep):
    deadline = clock() + timeout
    while True:
        data = read_status(path)
        if data is not None:
            if data.get("request_id") not in (None, request_id):
                data = None  # an older request's status file
        if data is not None:
            state = status_state(data)
            if state == SUCCESS[kind] or state in FINAL_FAILURES or state == "invalid":
                return state, data
            if state in SUCCESS.values():
                return state, data  # the other kind's success: never this request's
            # Anything else (queued, deploying, pulling, ...) means wait.
        if clock() >= deadline:
            return "timeout", data or {}
        sleep(poll)


def set_output(name, value):
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(f"{name}={value}\n")


def summary(lines):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")


def main(env=None):
    env = dict(os.environ if env is None else env)
    request = build_request(env)
    kind = request["kind"]
    header = [
        "## deploy-spool",
        "",
        f"- Action ref: `{env.get('ACTION_REF', '')}` at `{env.get('GITHUB_SHA', '')}`",
        f"- Kind: `{kind}`, request `{request['request_id']}`",
        f"- Digest: `{request['digest']}`",
    ]
    if kind == "deploy":
        header.append(f"- Services: {', '.join('`' + s + '`' for s in request['services'])}")

    if env.get("DRY_RUN") == "true":
        out = os.path.join(env.get("RUNNER_TEMP") or tempfile.gettempdir(), "deploy-spool-request.json")
        with open(out, "w", encoding="utf-8") as handle:
            json.dump(request, handle, sort_keys=True)
            handle.write("\n")
        print(json.dumps(request, sort_keys=True))
        set_output("request_file", out)
        set_output("state", "dry_run")
        summary(header + ["- dry_run: request written to the runner temp dir, not the spool"])
        return 0

    spool = env.get("SPOOL_DIR") or f"/opt/gha-runner-{env['APP']}/deploy-spool"
    status_dir = env.get("STATUS_DIR") or os.path.join(spool, "status")
    timeout = int(env.get("TIMEOUT_SECONDS") or "900")
    poll = int(env.get("POLL_SECONDS") or "5")

    def on_signal(signum, _frame):
        raise SpoolError(f"cancelled (signal {signum})")

    # Handlers go in before the request is written, and any exit after that
    # (cancel, Ctrl-C, a bug) withdraws it: withdraw only takes back this
    # run's own request.
    previous = {sig: signal.signal(sig, on_signal) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        write_request(spool, request)
        print(f"Request {request['request_id']} written to {spool}/request.json")
        state, data = wait_for_status(
            os.path.join(status_dir, f"{request['request_id']}.json"), kind, request["request_id"], timeout, poll
        )
        if state == "timeout":
            withdraw_request(spool, request["request_id"])
    except SpoolBusy:
        raise  # nothing of ours was written
    except BaseException:
        withdraw_request(spool, request["request_id"])
        raise
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
    set_output("state", state)
    failed = failed_services(data)
    lines = header + [f"- Result: `{state}`"]
    if failed:
        lines.append(f"- Failed services: {', '.join(failed)}")
    summary(lines)
    if state == SUCCESS[kind]:
        print(f"OK {kind} finished: {state}")
        return 0
    message = f"{kind} ended in state '{state}'"
    if failed:
        message += f"; failed services: {', '.join(failed)}"
    raise SpoolError(message)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SpoolError as exc:
        print(f"::error::{exc}", file=sys.stderr)
        sys.exit(1)
