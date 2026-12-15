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
        return toml_fallback_verdict(text)
    try:
        data = tomllib.loads(text)
    except ValueError:
        return None
    tools = data.get("tools")
    if not isinstance(tools, dict) or "node" not in tools:
        return None
    node = tools["node"]
    return nonempty(node.get("version")) if isinstance(node, dict) else nonempty(node)


_TOML_STR = (
    r'(?:"""(?P<ml>.*?)"""|\'\'\'(?P<mll>.*?)\'\'\''
    r'|"(?P<basic>(?:[^"\\]|\\.)*)"|\'(?P<lit>[^\']*)\'|(?P<bare>[0-9][0-9A-Za-z._+-]*))'
)


def _toml_scalar(raw):
    """The value of a one-line TOML string or bare number, or None otherwise."""
    m = re.match(r"\s*" + _TOML_STR + r"\s*(?:#.*)?$", raw)
    if not m:
        return None
    if m.group("bare") is not None:
        try:
            return float(m.group("bare"))  # a bare number, as tomllib reads it
        except ValueError:
            return m.group("bare")
    for name in ("ml", "mll", "basic", "lit"):
        if m.group(name) is not None:
            return m.group(name)
    return None


def _toml_name(raw):
    """A dotted TOML key or table name, with quotes and spaces removed."""
    return ".".join(part.strip().strip('"').strip("'") for part in raw.split("."))


def toml_fallback_verdict(text):
    """tools.node without tomllib (Python < 3.11).

    Reads the shapes mise documents, written with tables or dotted keys:
    [tools] node = "22" (or a bare number, or { version = "22" }),
    [tools.node] version = "22", [tools] node.version = "22" and a top-level
    tools.node = "22". None when there is no tools.node at all.
    """
    section = ""
    found = None
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m = re.match(r"(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$", stripped)
        if m:
            name = _toml_name(m.group(2))
            # An array of tables is never tools.node; keep its name apart.
            section = name if m.group(1) == "[" else "[[" + name + "]]"
            if section == "tools.node":
                found = False if found is None else found
            continue
        m = re.match(r"((?:\"[^\"]*\"|\'[^\']*\'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:\"[^\"]*\"|\'[^\']*\'|[A-Za-z0-9_-]+))*)\s*=\s*(.*)$", stripped)
        if not m:
            continue
        key = _toml_name(m.group(1))
        full = section + "." + key if section else key
        raw = m.group(2)
        if full == "tools.node":
            inline = re.match(r"\{(.*)\}\s*(?:#.*)?$", raw.strip())
            if inline:
                v = re.search(r"(?:^|,)\s*version\s*=\s*(" + _TOML_STR + r")", inline.group(1))
                value = _toml_scalar(v.group(1)) if v else None
            else:
                value = _toml_scalar(raw)
            found = bool(found) or nonempty(value)
        elif full == "tools.node.version":
            found = bool(found) or nonempty(_toml_scalar(raw))
        elif full.startswith("tools.node."):
            found = bool(found)
    return found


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
