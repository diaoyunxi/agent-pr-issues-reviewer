"""临时探针：对比 SDK 调用与原始 API 调用在同样输入下的差异，定位 429 触发条件。"""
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
        "parameters": {
            "type": "object",
            "properties": {"cmd": {"type": "string"}},
            "required": ["cmd"],
        },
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
        with urllib.request.urlopen(req, timeout=120) as r:
            body = r.read().decode()
            print(label, r.status, len(body), body[:120])
    except urllib.error.HTTPError as e:
        print(label, e.code, e.read().decode()[:300])
    except Exception as e:  # noqa: BLE001
        print(label, "ERR", repr(e)[:200])


# 1) 真实系统提示词 + 工具 + 长上下文，模拟 agent 首轮
import sys

sys.path.insert(0, "agent/src")
from config import REVIEW_PROMPT  # noqa: E402

print("PROMPT_CHARS", len(REVIEW_PROMPT))

call(
    {
        "model": model,
        "messages": [
            {"role": "system", "content": REVIEW_PROMPT},
            {"role": "user", "content": "请审查这个仓库的改动。"},
        ],
        "max_tokens": 50,
        "temperature": 0.2,
        "tools": [TOOL],
    },
    "REAL_PROMPT_TOOLS:",
)

# 2) 带 stream 参数（SDK 默认走 stream）
call(
    {
        "model": model,
        "messages": [{"role": "user", "content": "say hi"}],
        "max_tokens": 50,
        "stream": True,
    },
    "STREAM:",
)

# 3) SDK 会带 store=false / parallel_tool_calls 等参数
call(
    {
        "model": model,
        "messages": [{"role": "user", "content": "say hi"}],
        "max_tokens": 50,
        "store": False,
        "parallel_tool_calls": False,
    },
    "STORE_FALSE:",
)

# 4) SDK 对 tools 用 strict 包装
call(
    {
        "model": model,
        "messages": [{"role": "user", "content": "say hi"}],
        "max_tokens": 50,
        "tools": [
            {
                "type": "function",
                "function": {
                    "name": "bash",
                    "description": "run shell",
                    "parameters": {
                        "type": "object",
                        "properties": {"cmd": {"type": "string"}},
                        "required": ["cmd"],
                        "additionalProperties": False,
                    },
                    "strict": True,
                },
            }
        ],
    },
    "STRICT_TOOLS:",
)
