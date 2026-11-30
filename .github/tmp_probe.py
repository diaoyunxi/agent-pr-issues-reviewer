"""临时探针：定位 429 触发条件（tools / prompt 长度 / 温度）。"""
import json
import os
import urllib.error
import urllib.request

base = os.environ["AI_API_BASE"]
key = os.environ["AI_API_KEY"]
model = os.environ["AI_MODEL"]

TOOL = {
    "type": "function",
    "function": {
        "name": "bash",
        "description": "run shell",
        "parameters": {"type": "object", "properties": {"cmd": {"type": "string"}}, "required": ["cmd"]},
    },
}


def call(payload, label):
    req = urllib.request.Request(
        base + "/chat/completions",
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": "Bearer " + key,
            "Content-Type": "application/json",
            "User-Agent": "probe",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            print(label, r.status, r.read().decode()[:250])
    except urllib.error.HTTPError as e:
        print(label, e.code, e.read().decode()[:300])
    except Exception as e:  # noqa: BLE001
        print(label, "ERR", repr(e)[:200])


call({"model": model, "messages": [{"role": "user", "content": "x" * 4000}], "max_tokens": 50}, "BIG4K:")
call({"model": model, "messages": [{"role": "user", "content": "say hi"}], "max_tokens": 50}, "PLAIN:")
call(
    {
        "model": model,
        "messages": [
            {"role": "system", "content": "You are a code reviewer."},
            {"role": "user", "content": "review this"},
        ],
        "max_tokens": 50,
        "tools": [TOOL],
    },
    "TOOLS:",
)
call(
    {
        "model": model,
        "messages": [
            {"role": "system", "content": "You are a code reviewer."},
            {"role": "user", "content": "review this"},
        ],
        "max_tokens": 50,
        "temperature": 0.2,
        "tools": [TOOL],
    },
    "TOOLS_TEMP:",
)
