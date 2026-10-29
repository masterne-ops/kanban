#!/usr/bin/env python3
"""Fixed-purpose Gemini call runner for the egress host.

Deployment (see docs/云端Agent作为主机.md): copy this file to the egress host as
``/usr/local/bin/gagent`` (0755, root), then allow one ssh key to run only it::

    command="/usr/local/bin/gagent",no-port-forwarding,no-agent-forwarding,no-pty,no-user-rc <key>

The client side is ``scripts/gagent-call.sh``.

Reads ONE JSON request on stdin, performs exactly one Gemini API call, prints the
response JSON on stdout. There is no shell, no user-supplied URL and no user
supplied header: the base URL, method and path are chosen by the operation name,
so the only way to reach something else is to edit this file.

    {"key": "<GEMINI_API_KEY>", "op": "ping"}
    {"key": "...", "op": "create", "body": {"agent": "...", "input": "..."}}
    {"key": "...", "op": "get", "id": "int_..."}
    {"key": "...", "op": "envs"}
    {"key": "...", "op": "env", "id": "env_..."}
    {"key": "...", "op": "files", "id": "env_...", "path": "src", "media": true}
    {"key": "...", "op": "delete-env", "id": "env_..."}

The key never appears in argv, in the environment, or in a log line; it is used
once for the Authorization header of this single request.
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

HOST = "https://generativelanguage.googleapis.com"
MAX_BODY_BYTES = 256 * 1024
AUDIT = "/var/log/gagent.log"
REVISION = "2026-05-20"
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,120}$")
PATH_RE = re.compile(r"^[A-Za-z0-9._/-]{0,200}$")


def audit(op, outcome, detail=""):
    """One line per call: operation, outcome and a short detail. Never the key or the body."""
    try:
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
        with open(AUDIT, "a", encoding="utf-8") as log:
            log.write(f"{stamp} {op or '-'} {outcome} {detail}\n")
    except OSError:
        pass


def fail(code, message):
    print(json.dumps({"ok": False, "code": code, "error": message}, ensure_ascii=False))
    sys.exit(1)


def main():
    try:
        request = json.load(sys.stdin)
    except Exception as error:  # noqa: BLE001 - one diagnostic for any parse failure
        fail("BAD_REQUEST", f"stdin is not JSON: {error}")
    if not isinstance(request, dict):
        fail("BAD_REQUEST", "request must be an object")

    op = str(request.get("op", "")).strip()
    key = request.get("key")
    if key is not None and (not isinstance(key, str) or not key.strip()):
        fail("BAD_KEY", "key must be a non-empty string")

    def need_id(name="id"):
        value = str(request.get(name, "")).strip()
        if not ID_RE.match(value):
            fail("BAD_ID", f"{name} is not a valid resource id")
        return value

    # Every operation names a fixed method and path; nothing is interpolated from
    # user input except validated ids and a validated relative file path.
    if op == "ping":
        method, path, body = "GET", "/v1beta/models?pageSize=1", None
    elif op == "create":
        payload = request.get("body")
        if not isinstance(payload, dict):
            fail("BAD_BODY", "create needs a body object")
        method, path, body = "POST", "/v1beta/interactions", payload
    elif op == "get":
        method, path, body = "GET", f"/v1beta/interactions/{need_id()}", None
    elif op == "envs":
        method, path, body = "GET", "/v1beta/environments?pageSize=20", None
    elif op == "env":
        method, path, body = "GET", f"/v1beta/environments/{need_id()}", None
    elif op == "delete-env":
        method, path, body = "DELETE", f"/v1beta/environments/{need_id()}", None
    elif op == "download":
        sub = str(request.get("path", "")).strip("/")
        if not sub or not PATH_RE.match(sub):
            fail("BAD_PATH", "download needs a plain relative file path")
        method, path, body = "GET", f"/v1beta/environments/{need_id()}/files/{sub}?alt=media", None
    elif op == "files":
        sub = str(request.get("path", "")).strip("/")
        if sub and not PATH_RE.match(sub):
            fail("BAD_PATH", "path is not a plain relative path")
        suffix = f"/files/{sub}" if sub else "/files"
        if request.get("media") is True:
            suffix += "?alt=media"
        method, path, body = "GET", f"/v1beta/environments/{need_id()}{suffix}", None
    else:
        fail("BAD_OP", f"unknown op {op!r}")

    data = None if body is None else json.dumps(body).encode()
    if data is not None and len(data) > MAX_BODY_BYTES:
        audit(op, "PAYLOAD_TOO_LARGE", str(len(data)))
        fail("PAYLOAD_TOO_LARGE", f"request body exceeds {MAX_BODY_BYTES} bytes")
    outgoing = urllib.request.Request(HOST + path, data=data, method=method)
    outgoing.add_header("Accept", "application/json")
    if data is not None:
        outgoing.add_header("Content-Type", "application/json")
    outgoing.add_header("Api-Revision", REVISION)
    if key:
        outgoing.add_header("x-goog-api-key", key)

    try:
        with urllib.request.urlopen(outgoing, timeout=120) as response:
            payload = response.read()
            status = response.status
    except urllib.error.HTTPError as error:
        detail = error.read()[:2000].decode("utf-8", "replace")
        audit(op, f"HTTP_{error.code}")
        print(json.dumps({"ok": False, "code": f"HTTP_{error.code}", "error": detail}, ensure_ascii=False))
        sys.exit(1)
    except Exception as error:  # noqa: BLE001 - network failures are one diagnostic
        fail("NETWORK", str(error))

    audit(op, f"OK_{status}", f"{len(payload)}b")
    if op == "download":
        import base64
        limit = 8 * 1024 * 1024
        if len(payload) > limit:
            fail("FILE_TOO_LARGE", f"{len(payload)} bytes exceeds {limit}")
        print(json.dumps({"ok": True, "status": status, "bytes": len(payload), "base64": base64.b64encode(payload).decode()}))
        return
    try:
        print(json.dumps({"ok": True, "status": status, "response": json.loads(payload)}, ensure_ascii=False))
    except Exception:
        # Binary payload (files?alt=media): report metadata instead of the bytes.
        print(json.dumps({"ok": True, "status": status, "bytes": len(payload), "binary": True}))


if __name__ == "__main__":
    main()
