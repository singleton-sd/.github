#!/usr/bin/env bash
# Read Key Vault secrets over an existing azure/login OIDC session.
# Masks values before export. Writes secret names (never values) to the job summary.
# AZURE_KV_WRITE_TO=env (default) exports each value to GITHUB_ENV, so every
# later step in the job sees it. AZURE_KV_WRITE_TO=output writes it as a step
# output instead (actions/release-app-token), so it never reaches later steps'
# environment.
set -euo pipefail

fail() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

if [ -z "${KEY_VAULT_NAME:-}" ]; then
  fail "KEY_VAULT_NAME is required when reading secrets."
fi
if [ -z "${AZURE_OIDC_SECRETS:-}" ]; then
  fail "secrets mapping is required when reading Key Vault (ENV_NAME=key-vault-secret-name, one per line)."
fi
WRITE_TO="${AZURE_KV_WRITE_TO:-env}"
case "$WRITE_TO" in
  env) TARGET_FILE="${GITHUB_ENV:-}"; TARGET_NAME=GITHUB_ENV ;;
  output) TARGET_FILE="${GITHUB_OUTPUT:-}"; TARGET_NAME=GITHUB_OUTPUT ;;
  *) fail "AZURE_KV_WRITE_TO must be env or output (got '${WRITE_TO}')." ;;
esac
if [ -z "$TARGET_FILE" ]; then
  fail "${TARGET_NAME} is not set."
fi
if [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
  fail "GITHUB_STEP_SUMMARY is not set."
fi

validate_env_name() {
  local n="$1"
  if [[ ! "$n" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    fail "Invalid ENV_NAME '${n}'. Expected ^[A-Z][A-Z0-9_]*$."
  fi
  # Names that change what later steps load or run (.github#276; scripts/id-token-jobs.py DANGER).
  if [[ "$n" =~ ^(PATH|IFS|POSIXLY_CORRECT|BASH_ENV|ENV|BASHOPTS|SHELLOPTS|PS4|PROMPT_COMMAND|CDPATH|GLOBIGNORE|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|NODE_OPTIONS|NODE_PATH|DISABLE_V8_COMPILE_CACHE|PYTHON[A-Z0-9_]*|PERL5[A-Z0-9_]*|PERLLIB|RUBYOPT|RUBYLIB|GCONV_PATH|GIT_[A-Z0-9_]*|SSH_ASKPASS|EDITOR|VISUAL|PAGER|BROWSER|NPM_CONFIG_[A-Z0-9_]*|COREPACK_[A-Z0-9_]*|JAVA_TOOL_OPTIONS|CLASSPATH|DOTNET_[A-Z0-9_]*|AZURE_EXTENSION_[A-Z0-9_]*|GITHUB_[A-Z0-9_]*|RUNNER_[A-Z0-9_]*|ACTIONS_[A-Z0-9_]*|AZURE_CONFIG_DIR|SSL_CERT_[A-Z0-9_]*|NODE_EXTRA_CA_CERTS|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|NODE_TLS_[A-Z0-9_]*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|HOME|XDG_[A-Z0-9_]*|TMPDIR|GH_CONFIG_DIR|GH_[A-Z0-9_]*PAGER|GH_BROWSER|OPENSSL_[A-Z0-9_]*|CURL_HOME|WGETRC|DOCKER_CONFIG|DOCKER_HOST|BASH_FUNC_[A-Z0-9_]*|BASH_CMDS|BASH_ALIASES|BASH_ARGV0|BASH_COMPAT|BASH_LOADABLES_PATH|BASH_XTRACEFD|_JAVA_OPTIONS)$ ]]; then
    fail "ENV_NAME '${n}' changes what later steps load or run; pick another name."
  fi
  # Exported to later steps, a name in a tool's namespace (TAR_OPTIONS, NPM_CONFIG_*, AZURE_EXTENSION_*, LESSOPEN)
  # sets that tool's options: scripts/id-token-jobs.py TOOL_ENV, less its ENV_REVIEWED data names (.github#418
  # round 3). A step output reaches no process environment.
  if [ "${WRITE_TO}" != env ]; then
    return
  fi
  # .github#440: one allowlist of env names for jobs that hold a write token. An always_refused name, an unlisted one,
  # a literal one and (below, once read) an id value that is not a GUID all fail, before anything is exported
  # (.github#443). The file is read from beside this script only, never from a path the caller sets.
  # A listed name still goes through the tool-options check below: the allowlist only adds refusals.
  local unlisted=false
  case "$(allowlist_status "$n")" in
    listed:opaque-secret) ;;
    listed:id) ID_NAMES="${ID_NAMES}${n} " ;;
    listed:literal)
      fail "ENV_NAME '${n}' takes a literal value from workflow text only (singleton-sd/.github scripts/env-allowlist.json), never from Key Vault: set it in the workflow instead."
      ;;
    listed:*) fail "ENV_NAME '${n}' has a value kind in scripts/env-allowlist.json that azure-kv-read.sh does not handle." ;;
    refused) fail "ENV_NAME '${n}' is refused by scripts/env-allowlist.json; pick another name." ;;
    unlisted) unlisted=true ;;
    *) fail "Could not read scripts/env-allowlist.json, or its content does not match the pin in azure-kv-read.sh." ;;
  esac
  if ! [[ "$n" =~ ^(GIT_(CONFIG_COUNT|CONFIG_KEY_[0-9]+|CONFIG_VALUE_[0-9]+|TERMINAL_PROMPT|CEILING_DIRECTORIES|AUTH_TOKEN|(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)|HTTP_LOW_SPEED_(LIMIT|TIME)|LFS_SKIP_SMUDGE)|GH_TOKEN|GH_REPO|GH_PROMPT_DISABLED|GH_NO_UPDATE_NOTIFIER|NODE_AUTH_TOKEN|AZURE_(CLIENT_ID|TENANT_ID|SUBSCRIPTION_ID))$ ]] \
    && [[ "$n" =~ ^(AZURE_(CORE|EXTENSION|LOGGING|DEFAULTS|CLIENTS|CLOUD|CONFIG|CLI|HTTP|AUTHORITY|FEDERATED|CLIENT_SECRET|CLIENT_CERTIFICATE|USERNAME|PASSWORD|MSAL|IDENTITY|STORAGE)(_[A-Z0-9_]*)?|(NPM_CONFIG|NODE|NVM|YARN|PNPM|COREPACK|PYTHON|PIP|UV|GIT|GH|AZ|LD|DYLD|TAR|XZ|ZSTD|BZIP2?|LZ4?|CURL|WGET|SSL|OPENSSL|REQUESTS|JQ|GREP|AWK|SED|SORT|FIND|XDG|LC|TERMINFO|MALLOC|GLIBC|BASH|DOCKER|SSH|GPG|GNUPG|KRB5|PERL5?|RUBY|JAVA|DOTNET|AWS|GOOGLE|CLOUDSDK|KUBE|HELM|GO|CARGO|RUSTUP|HIST|COMP|ACTIONS|RUNNER)_[A-Z0-9_]*|PYTHON[A-Z0-9_]*|PERL[A-Z0-9_]*|LESS[A-Z0-9_]*|MAN(PAGER|PATH|OPT|SECT|WIDTH)|SSLKEYLOG[A-Z0-9_]*|GNUPGHOME|GZIP|BZIP2?|LANG|LANGUAGE|LOCPATH|GCONV_PATH|NLSPATH|TZ|TZDIR|TERM|SHELL|TMP|TEMP|TMPDIR|HOSTALIASES|RES_OPTIONS|LOCALDOMAIN|EDITOR|VISUAL|PAGER|BROWSER|INPUTRC|(WGET|NET|CURL)RC|SYSTEM_WGETRC|PREFIX|DESTDIR|KUBECONFIG|CLASSPATH|AWKPATH|INFOPATH|CDPATH|PATH|HOME|[A-Z0-9_]*(_OPTIONS|_OPTS|_OPT|CONFIG|_CONF|HOME|PAGER|EDITOR|BROWSER|ASKPASS|_PROGRAM|_COMMAND|_CMD|_HOOK|_PROXY|_PRELOAD|_LIBRARY|_LIBRARY_PATH|_EXEC_PATH|_PLUGINS?))$ ]]; then
    fail "ENV_NAME '${n}' is a name a tool reads its options from; pick another name."
  fi
  if [ "$unlisted" = true ]; then
    fail "ENV_NAME '${n}' is not in singleton-sd/.github scripts/env-allowlist.json: add it there by PR, with the reason."
  fi
}

# >/dev/null: cd prints the folder when CDPATH is set.
ALLOWLIST_FILE="$(cd -- "$(dirname "${BASH_SOURCE[0]}")" >/dev/null && pwd)/env-allowlist.json"
# Pinned so the list can't change without a review of this script. It catches drift, not an attacker: a step that can
# write to this directory can rewrite the script too. Change the list and this pin together; azure-kv-read.test.sh
# checks they match.
ALLOWLIST_SHA256=27e4c181cb3b3c0d7adb5aa2a80aa89780481997326822483e78fc74b0d0bacb
ID_NAMES=" "
# Prints listed:<value kind>, refused or unlisted for one name; exits non-zero if the file is missing, malformed or
# does not match the pin.
allowlist_status() {
  python3 -I - "$ALLOWLIST_FILE" "$ALLOWLIST_SHA256" "$1" <<'PY'
import hashlib, json, re, sys
raw = open(sys.argv[1], "rb").read()
if hashlib.sha256(raw).hexdigest() != sys.argv[2]:
    sys.exit(1)
d = json.loads(raw)
n = sys.argv[3]
if any(re.fullmatch(p, n) for p in d["always_refused"] + d["literal_exceptions"]["names"]):
    print("refused")
elif n in d["names"]:
    print("listed:" + d["names"][n]["value"])
else:
    print("unlisted")
PY
}

validate_secret_name() {
  local n="$1"
  if [[ ! "$n" =~ ^[A-Za-z0-9-]{1,127}$ ]]; then
    fail "Invalid Key Vault secret name '${n}'. Expected ^[A-Za-z0-9-]{1,127}$."
  fi
}

# GitHub workflow-command data encoding (% first, then CR, then LF).
encode_workflow_data() {
  printf '%s' "$1" | python3 -I -c 'import sys; s=sys.stdin.read(); sys.stdout.write(s.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A"))'
}

mask_secret() {
  local value="$1"
  local encoded line
  encoded="$(encode_workflow_data "$value")"
  if [ -n "$encoded" ]; then
    printf '::add-mask::%s\n' "$encoded"
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    if [ -n "$line" ]; then
      encoded="$(encode_workflow_data "$line")"
      printf '::add-mask::%s\n' "$encoded"
    fi
  done <<< "$value"
}

export_env() {
  local name="$1"
  local value="$2"
  local delim i
  for i in 1 2 3 4 5; do
    delim="ghadelim_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    case "$value" in
      *"$delim"*) continue ;;
    esac
    {
      printf '%s<<%s\n' "$name" "$delim"
      printf '%s\n' "$value"
      printf '%s\n' "$delim"
    } >> "$TARGET_FILE"
    return 0
  done
  fail "Failed to generate a unique heredoc delimiter for ${TARGET_NAME}."
}

env_names=()
secret_names=()

while IFS= read -r raw || [ -n "$raw" ]; do
  line="$(trim "$raw")"
  if [ -z "$line" ]; then
    continue
  fi
  case "$line" in
    \#*) continue ;;
  esac
  if [[ "$line" != *=* ]]; then
    fail "Secret mapping must be ENV_NAME=key-vault-secret-name (one per line)."
  fi
  env_name="$(trim "${line%%=*}")"
  secret_name="$(trim "${line#*=}")"
  validate_env_name "$env_name"
  validate_secret_name "$secret_name"
  env_names+=("$env_name")
  secret_names+=("$secret_name")
done <<< "$AZURE_OIDC_SECRETS"

if [ "${#env_names[@]}" -eq 0 ]; then
  fail "secrets mapping is empty."
fi

# Read and check every value first, then export: a value that fails leaves nothing in GITHUB_ENV for a later step that
# runs anyway (if: always()) (.github#443).
values=()
for i in "${!env_names[@]}"; do
  env_name="${env_names[$i]}"
  secret_name="${secret_names[$i]}"
  set +e
  json_out="$(az keyvault secret show --vault-name "$KEY_VAULT_NAME" --name "$secret_name" --query value -o json)"
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    fail "Failed to read Key Vault secret '${secret_name}' from vault '${KEY_VAULT_NAME}'."
  fi
  set +e
  value="$(printf '%s' "$json_out" | python3 -I -c 'import json,sys; sys.stdout.write(json.load(sys.stdin)); sys.stdout.write("x")')"
  decode_status=$?
  set -e
  if [ "$decode_status" -ne 0 ]; then
    fail "Failed to decode Key Vault secret '${secret_name}' from vault '${KEY_VAULT_NAME}'."
  fi
  value="${value%x}"
  mask_secret "$value"
  if [ -z "$value" ]; then
    fail "Key Vault secret '${secret_name}' in vault '${KEY_VAULT_NAME}' is empty."
  fi
  if [[ "$ID_NAMES" == *" ${env_name} "* ]] && [[ ! "$value" =~ ^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$ ]]; then
    fail "Key Vault secret '${secret_name}' for ${env_name} is not a GUID (singleton-sd/.github scripts/env-allowlist.json)."
  fi
  values+=("$value")
done

for i in "${!env_names[@]}"; do
  export_env "${env_names[$i]}" "${values[$i]}"
  echo "Read Key Vault secret name ${secret_names[$i]} from vault ${KEY_VAULT_NAME}."
done

{
  echo "## Azure Key Vault secrets"
  echo
  echo "| Vault | Secret name |"
  echo "| --- | --- |"
  for i in "${!secret_names[@]}"; do
    printf '| %s | %s |\n' "$KEY_VAULT_NAME" "${secret_names[$i]}"
  done
  echo
} >> "$GITHUB_STEP_SUMMARY"
