#!/usr/bin/env python3
"""Read the services a repo may deploy (singleton-sd/.github#529).

Callers of deploy-services.yml used to copy this check (private-only plus
scripts/deploy-services.py). One schema-2 deploy lists every Coolify service
the image builds (ADR-025 D6): {"services": ["api", "worker"]}. Each name is
an apps/<name> folder with a package.json. Prints them comma separated for
actions/deploy-spool and writes app= and services= to GITHUB_OUTPUT.

A public repository is refused (rules/deploys.md). The repository name must
match the deploy-spool app rule. Exits 1 with ::error:: naming the problem
otherwise. Inputs come from env (never argv except an optional repo root for
tests):

  PRIVATE, GITHUB_REPOSITORY, WORKING_DIRECTORY, SERVICES_FILE, DRY_RUN,
  GITHUB_WORKSPACE, GITHUB_OUTPUT

Usage: python3 -I scripts/deploy-services.py [repo root]
"""
import json
import os
import re
import sys
from pathlib import Path

NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
PATH_CHARS = re.compile(r"^[A-Za-z0-9._@+/-]+$")
APP_RULE = r"^[a-z0-9][a-z0-9-]{0,62}$"


class ServicesError(Exception):
    pass


def fail(message):
    encoded = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::error::{encoded}", file=sys.stderr)
    raise SystemExit(1)


def check_path_chars(name, value):
    if not value:
        raise ServicesError(f"{name} is empty.")
    if not PATH_CHARS.match(value):
        raise ServicesError(
            f"{name} may only contain letters, digits, '.', '_', '@', '+', '-' and '/'."
        )


def inside(base, path):
    base_r = os.path.realpath(base)
    path_r = os.path.realpath(path)
    return path_r == base_r or path_r.startswith(base_r.rstrip(os.sep) + os.sep)


def repo_root(argv):
    if len(argv) > 1:
        return Path(argv[1])
    workspace = os.environ.get("GITHUB_WORKSPACE")
    return Path(workspace) if workspace else Path(".")


def app_name(env):
    repo = env.get("GITHUB_REPOSITORY") or ""
    if not repo:
        raise ServicesError("GITHUB_REPOSITORY is invalid.")
    return repo.rsplit("/", 1)[-1]


def services(root, services_file="deploy/services.json"):
    path = root / services_file
    display = services_file
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ServicesError(f"{display} is missing")
    except (OSError, ValueError) as err:
        raise ServicesError(f"{display} is not valid JSON ({err})")
    names = data.get("services") if isinstance(data, dict) else None
    if not isinstance(names, list) or not names:
        raise ServicesError(
            f'{display} needs a non-empty "services" list, for example {{"services": ["api"]}}'
        )
    seen = set()
    for name in names:
        if not isinstance(name, str) or not NAME.match(name) or name == "migrate":
            raise ServicesError(
                f"service {json.dumps(name)} must match ^[a-z0-9][a-z0-9-]*$ and not be migrate"
            )
        if name in seen:
            raise ServicesError(f"service '{name}' is listed twice")
        seen.add(name)
        if not (root / "apps" / name / "package.json").is_file():
            raise ServicesError(
                f"service '{name}' has no apps/{name}/package.json, so the image does not build it"
            )
    return names


def set_output(name, value):
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(f"{name}={value}\n")


def main(argv=None, env=None):
    argv = sys.argv if argv is None else argv
    env = dict(os.environ if env is None else env)
    dry_raw = env.get("DRY_RUN") or "false"
    if dry_raw not in ("true", "false"):
        fail("dry_run must be true or false.")
    private = env.get("PRIVATE") or ""
    if private != "true":
        fail(
            "deploy-services.yml deploys private repos only (rules/deploys.md); "
            "this repo is public, and the self-hosted runners serve private repos only."
        )
    try:
        app = app_name(env)
        if not NAME.match(app):
            raise ServicesError(
                f"repo name '{app}' must match {APP_RULE} to deploy (deploy-spool app name)."
            )
        root = repo_root(argv).resolve()
        wd = env.get("WORKING_DIRECTORY") or "."
        check_path_chars("working_directory", wd)
        base = Path(wd) if os.path.isabs(wd) else root / wd
        if not inside(str(root), str(base)):
            raise ServicesError("working_directory resolves outside the workspace.")
        services_file = env.get("SERVICES_FILE") or "deploy/services.json"
        check_path_chars("services_file", services_file)
        if os.path.isabs(services_file):
            raise ServicesError("services_file must be a path relative to working_directory, not an absolute path.")
        file_path = base / services_file
        if not inside(str(base), str(file_path)):
            raise ServicesError("services_file resolves outside working_directory.")
        names = services(base, services_file)
    except ServicesError as err:
        fail(str(err))
    joined = ",".join(names)
    set_output("app", app)
    set_output("services", joined)
    print(joined)
    return 0


if __name__ == "__main__":
    sys.exit(main())
