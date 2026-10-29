#!/usr/bin/env bash
# Call the Gemini runner on the egress host.
#
#   echo '{"op":"create","body":{...}}' | scripts/gagent-call.sh
#
# The API key is read from $GEMINI_API_KEY, or from refs.GEMINI_API_KEY in the
# Harness credential store, and travels on stdin inside the JSON request: it never
# appears in argv, in the environment of the remote process, or in a log line.
set -euo pipefail

HOST=${GAGENT_HOST:-root@47.79.34.129}
IDENTITY=${GAGENT_IDENTITY:-$HOME/.ssh/id_ed25519_gagent}
CREDENTIALS=${GAGENT_CREDENTIALS:-$HOME/.dsh/.credentials.yaml}

key=${GEMINI_API_KEY:-}
if [[ -z "$key" && -r "$CREDENTIALS" ]]; then
  key=$(python3 - "$CREDENTIALS" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf8").read()
match = re.search(r"^\s{2}GEMINI_API_KEY:\s*(\S+)\s*$", text, re.M)
print(match.group(1).strip("'\"") if match else "")
PY
)
fi

if [[ -z "$key" ]]; then
  echo "gagent: 没有找到 GEMINI_API_KEY（export 它，或写入 ~/.dsh/.credentials.yaml 的 refs）" >&2
  exit 2
fi

request=$(cat)
if [[ -z "$request" ]]; then
  echo "gagent: 需要从 stdin 传入 JSON 请求" >&2
  exit 2
fi

printf '%s' "$request" \
  | python3 -c 'import json,sys; body=json.load(sys.stdin); body["key"]=sys.argv[1]; print(json.dumps(body, ensure_ascii=False))' "$key" \
  | ssh -T -i "$IDENTITY" -o BatchMode=yes -o ConnectTimeout=10 "$HOST"
