"""Validate inference requests and format model replies."""
import re


def validate(data):
    if not isinstance(data, dict) or set(data) != {"messages"}:
        raise ValueError("invalid request")
    turns = data["messages"]
    if not isinstance(turns, list) or not 1 <= len(turns) <= 21 or len(turns) % 2 != 1:
        raise ValueError("invalid conversation")
    length = 0
    for i, turn in enumerate(turns):
        role = "assistant" if i % 2 else "user"
        if not isinstance(turn, dict) or set(turn) != {"role", "content"} or turn["role"] != role:
            raise ValueError("invalid role")
        body = turn["content"]
        if not isinstance(body, str) or not body.strip() or len(body) > 4096 or re.search(r"<\|[^\n]{1,100}\|>", body):
            raise ValueError("invalid text")
        length += len(body)
    if length > 20000:
        raise ValueError("conversation too large")
    return turns


def answer(data, generate):
    text = generate(validate(data))
    if not isinstance(text, str) or not text.strip():
        raise RuntimeError("empty output")
    return {"text": text}
