#!/usr/bin/env bash
# Add or replace one reference in the Harness credential store without echoing it.
#
#   scripts/add-credential.sh GEMINI_API_KEY      # value from stdin, or a hidden prompt on a TTY
#
# The value never appears in argv, in shell history, or in output; it reaches the
# editor through a 0600 temp file that is removed afterwards, and the store keeps 0600.
set -euo pipefail

clipboard=false
if [[ "${1:-}" == "--clipboard" ]]; then clipboard=true; shift; fi
name=${1:-}
[[ -n "$name" ]] || { echo "usage: scripts/add-credential.sh [--clipboard] NAME  (value on stdin)" >&2; exit 2; }
file=${DSH_CREDENTIALS:-$HOME/.dsh/.credentials.yaml}
[[ -f "$file" ]] || { echo "add-credential: $file 不存在" >&2; exit 2; }

umask 077
scratch=$(mktemp)
trap 'rm -f "$scratch"' EXIT

if [[ "$clipboard" == true ]]; then
  command -v pbpaste >/dev/null || { echo "add-credential: 这台机器没有 pbpaste" >&2; exit 2; }
  pbpaste > "$scratch"
  echo "add-credential: 已从剪贴板读取（不回显）" >&2
elif [[ -t 0 ]]; then
  read -r -s -p "value for $name: " value; echo >&2
  printf '%s' "$value" > "$scratch"
else
  cat > "$scratch"
fi

[[ -s "$scratch" ]] || { echo "add-credential: 值为空，未修改" >&2; exit 2; }
grep -qE "[[:space:]]" "$scratch" && { echo "add-credential: 值里不能有空白字符" >&2; exit 2; }

python3 - "$file" "$name" "$scratch" <<'PY'
import os, re, sys, tempfile

path, name, value_file = sys.argv[1], sys.argv[2], sys.argv[3]
value = open(value_file, encoding="utf8").read().strip()
if not value:
    sys.exit("add-credential: empty value")
lines = open(path, encoding="utf8").read().splitlines()
quoted = value if re.fullmatch(r"[A-Za-z0-9._:/+=-]+", value) else '"' + value.replace('"', '\\"') + '"'
entry = f"  {name}: {quoted}"

pattern = re.compile(rf"^  {re.escape(name)}:.*$")
if any(pattern.match(line) for line in lines):
    lines = [entry if pattern.match(line) else line for line in lines]
    action = "replaced"
else:
    try:
        at = next(i for i, line in enumerate(lines) if line.strip() == "refs:") + 1
    except StopIteration:
        lines.append("refs:")
        at = len(lines)
    lines.insert(at, entry)
    action = "added"

fd, temp = tempfile.mkstemp(dir=os.path.dirname(path))
with os.fdopen(fd, "w", encoding="utf8") as handle:
    handle.write("\n".join(lines) + "\n")
os.chmod(temp, 0o600)
os.replace(temp, path)
print(f"add-credential: {name} {action} in {path}")
PY
