"""Exit 0 when a Node version file names a version, else 1 (#30).

Usage: python3 -I node-version-file-check.py <path>

actions/setup-node parses the file itself (.nvmrc, .node-version,
.tool-versions, package.json, mise.toml). This check only makes sure there is
something for it to read, so setup-node never silently falls back to the
runner's preinstalled Node. Nothing from the file is printed.
"""
import json
import re
import sys

try:
    import tomllib
except ImportError:  # Python < 3.11
    tomllib = None

# Mirrors getNodeVersionFromFile in actions/setup-node v7.2.0 (src/util.ts):
# JSON first (volta.node, devEngines.runtime, engines.node), then mise TOML
# (tools.node), then plain text. Any volta.extends is refused: it can make
# setup-node read another file, which may be outside the workspace.


def nonempty(value):
    # setup-node takes any truthy value, so a number such as 22 counts too.
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return value != 0
    return isinstance(value, str) and value.strip() != ""


def json_verdict(text):
    """True/False when the text is a JSON object or array, None otherwise."""
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if isinstance(data, list):
        return False  # setup-node finds no version in an array
    if not isinstance(data, dict):
        return None  # "22" or 22: setup-node reads it as plain text
    volta = data.get("volta") if isinstance(data.get("volta"), dict) else {}
    if "extends" in volta:
        return False
    if nonempty(volta.get("node")):
        return True
    dev_engines = data.get("devEngines") if isinstance(data.get("devEngines"), dict) else {}
    runtimes = dev_engines.get("runtime")
    runtimes = runtimes if isinstance(runtimes, list) else [runtimes]
    for r in runtimes:
        if isinstance(r, dict) and str(r.get("name") or "").lower() == "node" and nonempty(r.get("version")):
            return True
    engines = data.get("engines") if isinstance(data.get("engines"), dict) else {}
    return nonempty(engines.get("node"))


def toml_verdict(text):
    """True/False when the text is TOML with tools.node, None otherwise."""
    if tomllib is None:
        return False if re.search(r"^\s*\[tools", text, re.M) else None
    try:
        data = tomllib.loads(text)
    except ValueError:
        return None
    tools = data.get("tools")
    if not isinstance(tools, dict) or "node" not in tools:
        return None
    node = tools["node"]
    return nonempty(node.get("version")) if isinstance(node, dict) else nonempty(node)


def text_verdict(path, text):
    lines = [re.sub(r"#.*", "", line).strip() for line in text.splitlines()]
    lines = [line for line in lines if line]
    if path.endswith(".tool-versions"):
        lines = [line for line in lines if re.match(r"node(js)?\s+\S", line)]
    return bool(lines)


def main(argv):
    if len(argv) != 2:
        print("usage: node-version-file-check.py <path>", file=sys.stderr)
        return 2
    path = argv[1]
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return 1
    if path.endswith(".json") and json_verdict(text) is None:
        return 1  # a .json file that is not a JSON object is a mistake
    for verdict in (json_verdict(text), toml_verdict(text)):
        if verdict is not None:
            return 0 if verdict else 1
    return 0 if text_verdict(path, text) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
