"""校验线上 Worker 运行的是修复后版本，且 Webhook 认证层 fail-closed 生效。

判定分两层，避免「网络受限」被误报成「部署失败」：

1. 部署层（走 Cloudflare API，必须通过）
   - 脚本存在；
   - 线上 bundle 能取到（旧端点 /workers/scripts/{SCRIPT}/content 已废弃会返回 405，
     正确端点是 /workers/services/{SCRIPT}/environments/production/content）；
   - 线上 bundle 含修复后的标记串（Ambiguous webhook provider / webhook secret is not configured）。

2. 行为层（探测线上域名，能连上才跑）
   - 线上域名不一定可达（workers.dev 可能被网络策略拦），因此探测失败只降级为警告，
     不作为失败依据；行为用例只在能连上时执行。

环境变量：
   CF_EMAIL / CF_KEY  Cloudflare 凭据（Global API Key 用 X-Auth-Email + X-Auth-Key）
   WORKER_URL         线上真实域名（可选），例如 agents-pr-issues-reviewer.my-website.ccwu.cc
"""
import json
import os
import sys
import urllib.error
import urllib.request

ACC = "2b49c0f3e5a4acff61bf75e558eee8e0"
SCRIPT = "agent-pr-issues-reviewer"
API = "https://api.cloudflare.com/client/v4/accounts/" + ACC


# Cloudflare 开了浏览器完整性校验：默认的 python-urllib UA 会被挡成
# HTTP 403 error code: 1010，看起来像「域名不可达」，实际是 UA 被拦。
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"


def http(url, method="GET", headers=None, body=None, full=False, timeout=25):
    hdrs = {"User-Agent": UA}
    hdrs.update(headers or {})
    req = urllib.request.Request(url, data=body, method=method, headers=hdrs)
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

# ---------- 第一层：部署存在 + 线上代码正确（必须通过）----------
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
script_exists = st == 200
print("SCRIPT_STATUS", st, "SCRIPT_META", bd[:200].replace("\n", " "))

content = ""
content_status = None
content_endpoint = ""
for path in (
    "/workers/services/%s/environments/production/content" % SCRIPT,
    "/workers/scripts/%s/content" % SCRIPT,
):
    st, bd = http(API + path, headers=cfh, full=True)
    if st == 200:
        content = bd
        content_status = st
        content_endpoint = path
        break
    print("CONTENT_ENDPOINT_MISS", path, st)

has_fix = "Ambiguous webhook provider" in content
has_failclosed = "webhook secret is not configured" in content
print("CONTENT_ENDPOINT", content_endpoint or "(none)")
print("CONTENT_STATUS", content_status, "CONTENT_LEN", len(content),
      "HAS_FIX_STRING", has_fix, "HAS_FAILCLOSED_STRING", has_failclosed)

deploy_ok = script_exists and content_status == 200 and has_fix and has_failclosed

# ---------- 第二层：线上域名可达（尽力而为）----------
env_url = (os.environ.get("WORKER_URL") or "").strip().rstrip("/")
candidates = []
if env_url:
    candidates.append(env_url if "://" in env_url else "https://" + env_url)
candidates += [
    "https://%s.%s.workers.dev/" % (SCRIPT, sub),
    "https://%s.diaoyunxi.workers.dev/" % SCRIPT,
]

worker = None
print("== Live probe ==")
for u in candidates:
    st, bd = http(u)
    print("PROBE", u, st, bd[:120].replace("\n", " "))
    if st == 0:
        continue
    if st in (400, 401, 405, 202, 204) and "policy_default_denied" not in bd and "Request denied" not in bd:
        worker = u
        break

if not worker:
    print("LIVE_PROBE=SKIPPED reason=no_reachable_endpoint (网络不可达不影响部署结论)")

# ---------- 第三层：行为用例（仅在能连上线上域名时跑）----------
results = []
behavior_ok = True
if worker:
    print("WORKER_URL", worker)
    # 无害载荷：即使认证被绕过，parsePayload 也返回 null(204)，不会向 tasks/ 写入任何任务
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
    for name, method, headers, body, expect in cases:
        st, bd = http(worker, method=method, headers=headers, body=body)
        clean = bd[:180].replace("\n", " ")
        print("CASE %-24s status=%s expect=%s body=%s" % (name, st, expect, clean))
        results.append({"case": name, "status": st, "expected": expect, "body": clean})
        if st != expect:
            behavior_ok = False

    amb = next(r for r in results if r["case"] == "ambiguous_both_headers")
    amb_msg = "Ambiguous webhook provider" in amb["body"]
    no_enqueue = all(r["status"] not in (202, 204) for r in results[1:])
    print("NEW_CODE_MARKER_400", amb["status"] == 400, "MESSAGE_MATCH", amb_msg)
    print("NO_TASK_ENQUEUED", no_enqueue)
    behavior_ok = behavior_ok and amb_msg and no_enqueue
else:
    amb_msg = has_fix
    no_enqueue = True

# ---------- 结论 ----------
print("VERIFY_SUMMARY=" + json.dumps({
    "worker": worker,
    "subdomain": sub,
    "script_exists": script_exists,
    "content_status": content_status,
    "has_fix_string": has_fix,
    "has_failclosed_string": has_failclosed,
    "live_probe": "done" if worker else "skipped",
    "cases": results,
}, ensure_ascii=False))
print("DEPLOY_VERIFIED=" + ("YES" if deploy_ok else "NO"))
print("VERIFY_RESULT=" + ("PASS" if (deploy_ok and behavior_ok) else "FAIL"))
sys.exit(0 if (deploy_ok and behavior_ok) else 1)
