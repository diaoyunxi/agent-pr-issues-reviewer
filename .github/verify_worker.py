"""临时脚本：确认线上 Worker 运行的是修复后版本，且 Webhook 认证层 fail-closed 生效。"""
import json
import os
import sys
import urllib.error
import urllib.request

ACC = "2b49c0f3e5a4acff61bf75e558eee8e0"
SCRIPT = "agent-pr-issues-reviewer"
API = "https://api.cloudflare.com/client/v4/accounts/" + ACC


def http(url, method="GET", headers=None, body=None, full=False, timeout=25):
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "replace")
            return r.status, raw if full else raw[:400]
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        return e.code, raw if full else raw[:400]
    except Exception as e:
        return 0, repr(e)[:400]


cfh = {
    "X-Auth-Email": os.environ.get("CF_EMAIL", ""),
    "X-Auth-Key": os.environ.get("CF_KEY", ""),
}
print("== Cloudflare API ==")
st, bd = http(API + "/workers/subdomain", headers=cfh)
sub = "diaoyunxi"
try:
    s = json.loads(bd).get("result", {}).get("subdomain")
    if s:
        sub = s
except Exception:
    pass
print("SUBDOMAIN_STATUS", st, "SUBDOMAIN", sub)

st, bd = http(API + "/workers/scripts/" + SCRIPT, headers=cfh)
print("SCRIPT_STATUS", st, "SCRIPT_META", bd[:200].replace("\n", " "))

st, bd = http(API + "/workers/scripts/" + SCRIPT + "/content", headers=cfh, full=True)
has_fix = "Ambiguous webhook provider" in bd
has_failclosed = "webhook secret is not configured" in bd
print("CONTENT_STATUS", st, "CONTENT_LEN", len(bd),
      "HAS_FIX_STRING", has_fix, "HAS_FAILCLOSED_STRING", has_failclosed)

candidates = [
    "https://%s.%s.workers.dev/" % (SCRIPT, sub),
    "https://%s.diaoyunxi.workers.dev/" % SCRIPT,
    "https://agents-pr-issues-reviewer.%s.workers.dev/" % sub,
]
worker = None
for u in candidates:
    st, bd = http(u)
    print("PROBE", u, st, bd[:120].replace("\n", " "))
    if st in (400, 401, 405, 202, 204) and "policy_default_denied" not in bd and "Request denied" not in bd:
        worker = u
        break
if not worker:
    print("VERIFY_RESULT=FAIL reason=no_live_worker")
    sys.exit(1)
print("WORKER_URL", worker)

# 无害载荷：即使认证被绕过，parsePayload 也返回 null(204)，不会向 tasks/ 写入任何任务。
gh = json.dumps({
    "action": "ping", "zen": "verify",
    "repository": {
        "full_name": "diaoyunxi/agent-pr-issues-reviewer",
        "clone_url": "https://github.com/diaoyunxi/agent-pr-issues-reviewer.git",
    },
}).encode()
gt = json.dumps({
    "action": "ping",
    "repository": {
        "full_name": "diaoyunxi/agent-pr-issues-reviewer",
        "html_url": "https://gitee.com/diaoyunxi/agent-pr-issues-reviewer",
    },
}).encode()
J = {"content-type": "application/json"}
cases = [
    ("GET_root", "GET", {}, None, 405),
    ("github_no_signature", "POST", {"x-github-event": "ping", **J}, gh, 401),
    ("github_bad_signature", "POST", {"x-github-event": "ping", "x-hub-signature-256": "sha256=deadbeef", **J}, gh, 401),
    ("spoofed_gitee_event", "POST", {"x-gitee-event": "Merge Request Hook", **J}, gt, 401),
    ("ambiguous_both_headers", "POST", {"x-github-event": "ping", "x-gitee-event": "Merge Request Hook", **J}, gh, 400),
    ("gitee_wrong_token", "POST", {"x-gitee-event": "Merge Request Hook", "x-gitee-token": "wrong", **J}, gt, 401),
]
results = []
ok = True
for name, method, headers, body, expect in cases:
    st, bd = http(worker, method=method, headers=headers, body=body)
    clean = bd[:180].replace("\n", " ")
    print("CASE %-24s status=%s expect=%s body=%s" % (name, st, expect, clean))
    results.append({"case": name, "status": st, "expected": expect, "body": clean})
    if st != expect:
        ok = False

amb = next(r for r in results if r["case"] == "ambiguous_both_headers")
amb_msg = "Ambiguous webhook provider" in amb["body"]
no_enqueue = all(r["status"] not in (202, 204) for r in results[1:])
print("NEW_CODE_MARKER_400", amb["status"] == 400, "MESSAGE_MATCH", amb_msg)
print("NO_TASK_ENQUEUED", no_enqueue)
print("VERIFY_SUMMARY=" + json.dumps({
    "worker": worker, "subdomain": sub,
    "has_fix_string": has_fix, "has_failclosed_string": has_failclosed,
    "cases": results,
}, ensure_ascii=False))
print("VERIFY_RESULT=" + ("PASS" if (ok and amb_msg and no_enqueue) else "FAIL"))
sys.exit(0 if (ok and amb_msg and no_enqueue) else 1)
