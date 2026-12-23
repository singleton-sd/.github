#!/usr/bin/env bash
# Checksums on this repo's own pinned tool downloads (#93).
#
# 1. Each KNOWN step downloads every release archive in one rigid form and
#    checks it on the very next line, so nothing can use it first:
#      curl -sSLf -o "${RUNNER_TEMP}/${archive}" \
#        "https://github.com/<owner>/<tool>/releases/download/..."
#      echo "${SHA_VAR}  ${RUNNER_TEMP}/${archive}" | sha256sum -c -
#    SHA_VAR is a 64-hex env value of the step, or set in the run from one.
#    The run starts with `set -euo pipefail` and never turns errexit off.
#    The step is also run (bash -e, as GitHub runs it) with curl, sha256sum,
#    tar and the rest stubbed, once per download with that download's check
#    failing: it must reach that check, then exit non-zero before unpacking.
# 2. self-ci's actionlint uses the same version and linux_amd64 sha256 as
#    security-scan.yml, through ${ACTIONLINT_VERSION} and ${ACTIONLINT_SHA256}.
# 3. Any other step in a workflow, workflow template or composite action
#    whose run mentions a GitHub release download fails until it is added to
#    KNOWN (or EXEMPT, with a reason), so a new download gets this check and
#    a reviewer's eye. This guards against mistakes, not someone set on
#    bypassing it (who could edit this test too). Only literal mentions in
#    run text are seen (a URL read
#    from the API, or a download inside a called script or an action, is
#    not); reviewers cover those.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/check.py" <<'PY'
import glob, os, re, sys, yaml

KNOWN = {
    (".github/workflows/self-ci.yml", "Install actionlint"),
    (".github/workflows/self-test.yml", "Install gitleaks"),
    (".github/workflows/security-scan.yml", "Install pinned scanners"),
}
EXEMPT = {
    # Downloads this release's own asset only to cmp it against the build
    # output; nothing downloaded is run or unpacked.
    (".github/workflows/assets-publish.yml", "Attach the catalog archive to the GitHub Release"),
}
MENTION = re.compile(r"/releases/(latest/)?download/|/releases/assets/|\brelease\s+download\b")
CURL = re.compile(r'^curl -sSLf -o "\$\{RUNNER_TEMP\}/\$\{(\w+)\}" \\$')
URL = re.compile(r'^"https://github\.com/[\w.-]+/[\w.-]+/releases/download/[^"\s]*\$\{(\w+)\}"$')
CHECK = re.compile(r'^echo "\$\{(\w+)\}  \$\{RUNNER_TEMP\}/\$\{(\w+)\}" \| sha256sum -c -$')
HEX = re.compile(r"[0-9a-f]{64}")

def steps(path):
    doc = yaml.safe_load(open(path, encoding="utf-8")) or {}
    if isinstance(doc.get("jobs"), dict):
        for jname, job in doc["jobs"].items():
            for st in (job or {}).get("steps") or []:
                yield f"job {jname}", st
    runs = doc.get("runs")
    if isinstance(runs, dict):
        for st in runs.get("steps") or []:
            yield "composite", st

def step_env(path, step):
    doc = yaml.safe_load(open(path, encoding="utf-8")) or {}
    env = dict(doc.get("env") or {})
    for job in (doc.get("jobs") or {}).values():
        if step in ((job or {}).get("steps") or []):
            env.update((job or {}).get("env") or {})
    env.update(step.get("env") or {})
    return env

def check_known(run, env):
    errs = []
    lines = [l.strip() for l in str(run).splitlines()]
    body = [l for l in lines if l and not l.startswith("#")]
    if not body or body[0] != "set -euo pipefail":
        errs.append("run must start with set -euo pipefail")
    if any(re.search(r"\bset\b[^;#]*\s\+(\w*e\w*|o\s+errexit)\b", l) for l in body[1:]):
        errs.append("turns errexit off")
    pinned = {k for k, v in env.items() if HEX.fullmatch(str(v))}
    # Hash variables: pinned env values, or set in the run, before use, from
    # one (`X="${PINNED}"`). Any other assignment to a hash variable fails.
    hashes = set(pinned)
    downloads = 0
    for i, l in enumerate(body):
        a = re.match(r'\s*(?:export\s+|local\s+)?(\w+)=(.*)$', l)
        if a:
            m2 = re.fullmatch(r'"\$\{(\w+)\}"', a.group(2).strip())
            if m2 and m2.group(1) in pinned and a.group(1) not in pinned:
                hashes.add(a.group(1))
            elif a.group(1) in hashes or re.search(r"SHA256", a.group(1)):
                errs.append(f"hash variable {a.group(1)} is set from something other than a pinned env value: {l[:80]}")
        m = CURL.match(l)
        if not m:
            if re.search(r"\b(curl|wget)\b|\brelease\s+download\b", l) and not URL.match(l):
                errs.append(f"download not in the checked form: {l[:80]}")
            continue
        downloads += 1
        archive = m.group(1)
        url = URL.match(body[i + 1]) if i + 1 < len(body) else None
        chk = CHECK.match(body[i + 2]) if i + 2 < len(body) else None
        if not url or url.group(1) != archive:
            errs.append(f"curl for ${{{archive}}} is not followed by its release URL")
        elif not chk or chk.group(2) != archive:
            errs.append(f"${{{archive}}} is not checked with sha256sum -c on the next line")
        elif chk.group(1) not in hashes:
            errs.append(f"${{{archive}}} is checked against ${{{chk.group(1)}}}, which is not a pinned 64-hex env value")
    # Any other write to a hash variable, on any line, fails.
    names = hashes | {n for l in body for n in re.findall(r"\b(\w*SHA256\w*)\b", l)}
    for l in body:
        if re.fullmatch(r'(\w+)="\$\{(\w+)\}"', l):
            continue
        for n in names:
            if re.search(rf"(^|[^\w$]){n}\+?=|\b(read|printf|declare|typeset|readonly|mapfile)\b.*\b{n}\b", l):
                errs.append(f"hash variable {n} is written here: {l[:80]}")
    # The checked lines must run at top level: no function, subshell or
    # brace group in which errexit could be suspended by the caller.
    if any(re.search(r"\(\)\s*\{|^\s*[({]\s*$|^\s*\{\s|\bfunction\s+\w+", l) for l in body):
        errs.append("defines a function or block; keep the download and check at top level")
    if downloads != len(MENTION.findall(str(run))):
        errs.append("release URL(s) outside the checked form")
    if downloads == 0:
        errs.append("no checked download found")
    return errs

def run_with_failing_check(run, env, fail_at, arch):
    """Run the step as GitHub does (bash -e) with curl, sha256sum, tar and
    install stubbed; sha256sum passes fail_at-1 times, then fails. Returns
    (exit code, uses of an archive, -c checks reached), or an error string."""
    import subprocess, tempfile
    with tempfile.TemporaryDirectory() as d:
        stub = os.path.join(d, "stub"); os.mkdir(stub)
        log = os.path.join(d, "used"); open(log, "w").close()
        cnt = os.path.join(d, "n"); open(cnt, "w").write("0")
        scripts = {
            "curl": 'while [ $# -gt 0 ]; do [ "$1" = -o ] && { : > "$2"; shift; }; shift; done',
            # Only `sha256sum -c` calls count; the fail_at-th one fails.
            "sha256sum": f'[ "$1" = -c ] || exit 0; cat >/dev/null; n=$(( $(cat "{cnt}") + 1 )); echo $n > "{cnt}"; [ $n -lt {fail_at} ] || {{ echo FAILED >> "{log}"; exit 1; }}',
        }
        # Anything that could use an archive, or reach beyond the sandbox,
        # is logged and does nothing.
        for name in ("tar", "unzip", "install", "chmod", "mv", "cp", "sudo", "apt-get", "pip", "pip3", "python3", "node", "wget", "gh"):
            scripts[name] = f'echo {name} >> "{log}"'

        for name, body in scripts.items():
            f = os.path.join(stub, name)
            open(f, "w").write("#!/bin/bash\n" + body + "\n"); os.chmod(f, 0o755)
        script = os.path.join(d, "step.sh"); open(script, "w").write(run)
        e = {k: str(v) for k, v in env.items()}
        e.update({"PATH": stub + ":/usr/bin:/bin", "HOME": d, "RUNNER_TEMP": d,
                  "RUNNER_ARCH": arch, "GITHUB_PATH": os.path.join(d, "path")})
        try:
            r = subprocess.run(["bash", "--noprofile", "--norc", "-e", script], env=e,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=30)
        except subprocess.TimeoutExpired:
            return "timed out"
        used = open(log).read().split()
        # Before the failed check: one tar/unzip per verified archive. After
        # it: nothing at all may run.
        before = used[:used.index("FAILED")] if "FAILED" in used else used
        after = used[len(before) + 1:]
        return r.returncode, before.count("tar") + before.count("unzip"), int(open(cnt).read()), after

root = sys.argv[1]
files = []
for pat in (".github/workflows/*.y*ml", "workflow-templates/*.y*ml", "actions/**/action.y*ml"):
    files += glob.glob(os.path.join(root, pat), recursive=True)
errors, seen, envs, count = [], set(), {}, {}
for path in sorted(set(files)):
    rel = os.path.relpath(path, root)
    for where, st in steps(path):
        key = (rel, st.get("name"))
        count[key] = count.get(key, 0) + 1
        if count[key] == 2 and key in (KNOWN | EXEMPT):
            errors.append(f"{rel}: more than one step named {key[1]!r}; listed names must be unique")
        run = str(st.get("run", ""))
        envs[key] = st.get("env") or {}
        if key in KNOWN:
            seen.add(key)
            errs = check_known(run, envs[key])
            # Behaviour: a failed check must stop the step before anything
            # unpacks or installs, for each download in turn.
            n = sum(1 for l in run.splitlines() if CURL.match(l.strip())) if not errs else 0
            if n and "${{" in run:
                errs.append("uses ${{ }} in run; pass values through env: so the step can be run here")
                n = 0
            archs = ["X64", "ARM64"] if "ARM64" in run else ["X64"]
            for k, arch in [(k, a) for a in archs for k in range(1, n + 1)]:
                res = run_with_failing_check(run, step_env(path, st), k, arch)
                if isinstance(res, str):
                    errs.append(f"with check {k} of {n} failing, the step {res}")
                    break
                rc, used, reached, after = res
                if reached != k:
                    errs.append(f"with check {k} of {n} failing, the step stopped after {reached} check(s), before reaching check {k}")
                    break
                if rc == 0 or used != k - 1 or after:
                    errs.append(f"{arch}: with check {k} of {n} failing, the step exits {rc} after {used} unpack call(s), then runs {after} (want non-zero after {k - 1}, then nothing)")
                    break
            errors += [f"{rel} {where} step {key[1]!r}: {e}" for e in errs]
        elif key in EXEMPT:
            seen.add(key)
        elif MENTION.search(run):
            errors.append(f"{rel} {where} step {key[1]!r}: a new release download; check its sha256 in the KNOWN form and add it to KNOWN in this test")
for rel, name in sorted((KNOWN | EXEMPT) - seen):
    errors.append(f"{rel}: listed step {name!r} not found (renamed? update this test)")

ci = envs.get((".github/workflows/self-ci.yml", "Install actionlint"))
scan = envs.get((".github/workflows/security-scan.yml", "Install pinned scanners"))
if ci is not None and scan is not None:
    if str(ci.get("ACTIONLINT_VERSION")) != str(scan.get("ACTIONLINT_VERSION")):
        errors.append(f"self-ci actionlint {ci.get('ACTIONLINT_VERSION')} != security-scan {scan.get('ACTIONLINT_VERSION')}")
    if ci.get("ACTIONLINT_SHA256") != scan.get("ACTIONLINT_SHA256_X64"):
        errors.append("self-ci ACTIONLINT_SHA256 differs from security-scan ACTIONLINT_SHA256_X64")
    run = ""
    for _, st in steps(os.path.join(root, ".github/workflows/self-ci.yml")):
        if st.get("name") == "Install actionlint":
            run = str(st.get("run", ""))
    if re.search(r"actionlint_\d", run) or "${ACTIONLINT_VERSION}" not in run or "${ACTIONLINT_SHA256}" not in run:
        errors.append("self-ci's actionlint run must use ${ACTIONLINT_VERSION} and ${ACTIONLINT_SHA256}, with no literal version")

if errors:
    print("\n".join(errors))
    sys.exit(1)
PY

python3 "$TMP/check.py" "$ROOT" || { echo "FAIL: release downloads without a pinned checksum (above)"; exit 1; }

# Fixtures: a copy of the repo with self-ci changed must fail. Specs are
# old=>new, several joined with &&&.
mutate() { # desc python-replacement-on-self-ci [expected-text]
  rm -rf "$TMP/r" && mkdir -p "$TMP/r" && cp -R "$ROOT/.github" "$TMP/r/"
  python3 - "$TMP/r/.github/workflows/self-ci.yml" "$2" <<'PY2'
import sys
p = sys.argv[1]
s = open(p).read()
for spec in sys.argv[2].split("&&&"):
    old, new = spec.split("=>", 1)
    assert old in s, old
    s = s.replace(old, new, 1)
open(p, "w").write(s)
PY2
  if python3 "$TMP/check.py" "$TMP/r" > "$TMP/out" 2>&1; then echo "FAIL: fixture '$1' passed"; exit 1; fi
  if [ -n "${3:-}" ] && ! grep -qF -- "$3" "$TMP/out"; then echo "FAIL: fixture '$1' text"; cat "$TMP/out"; exit 1; fi
}
# The fixtures hold literal ${...} workflow text, unexpanded on purpose.
# shellcheck disable=SC2016
chk='echo "${ACTIONLINT_SHA256}  ${RUNNER_TEMP}/${archive}" | sha256sum -c -'
mutate "check removed" "${chk}=>true" "is not checked with sha256sum -c on the next line"
mutate "tar before the check" "${chk}=>tar -xzf \"\${RUNNER_TEMP}/\${archive}\"
          ${chk}" "is not checked with sha256sum -c on the next line"
mutate "check made non-fatal" "${chk}=>${chk} || true" "is not checked"
mutate "errexit off" "set -euo pipefail
          archive=\"actionlint_=>set -euo pipefail
          set +e
          archive=\"actionlint_" "turns errexit off"
mutate "hash not pinned" 'ACTIONLINT_SHA256: "8aca=>ACTIONLINT_SHA256: "xaca' "not a pinned 64-hex env value"
mutate "version drift in env" 'ACTIONLINT_VERSION: "1.7.12"=>ACTIONLINT_VERSION: "1.7.11"' "self-ci actionlint 1.7.11 != security-scan 1.7.12"
# shellcheck disable=SC2016
mutate "literal version in run" 'archive="actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz"=>archive="actionlint_1.7.11_linux_amd64.tar.gz"' "no literal version"
mutate "extra unchecked wget" "${chk}=>${chk}
          wget -O /tmp/x https://github.com/o/x/releases/download/v1/x" "download not in the checked form"
mutate "new download step" "      - name: Run actionlint=>      - name: Get tool
        run: curl -o t https://github.com/o/t/releases/download/v1/t
      - name: Run actionlint" "a new release download"
mutate "gh with flags before release" "      - name: Run actionlint=>      - name: Get tool
        run: gh -R o/t release download v1 -p t
      - name: Run actionlint" "a new release download"
mutate "hash overwritten from the archive" "${chk}=>ACTIONLINT_SHA256=\"\$(sha256sum \"\${RUNNER_TEMP}/\${archive}\" | cut -d' ' -f1)\"
          ${chk}" "is set from something other than a pinned env value"
mutate "errexit off among other flags" "set -euo pipefail
          archive=\"actionlint_=>set -euo pipefail
          set +u +e
          archive=\"actionlint_" "turns errexit off"
mutate "hash written by read" "${chk}=>read -r ACTIONLINT_SHA256 _ < <(sha256sum \"\${RUNNER_TEMP}/\${archive}\")
          ${chk}" "hash variable ACTIONLINT_SHA256 is written here"
mutate "download inside a function" "set -euo pipefail
          archive=\"actionlint_=>set -euo pipefail
          dl() {
          :
          }
          archive=\"actionlint_" "defines a function or block"
mutate "download and check wrapped in if" "curl -sSLf -o=>if ! {
          curl -sSLf -o&&&${chk}=>${chk}
          }; then :; fi" "X64: with check 1 of 1 failing, the step exits 0"
mutate "known step renamed" "name: Install actionlint=>name: Install linter" "listed step 'Install actionlint' not found"

echo "release-download-checksum: every pinned release download is checked before use"
