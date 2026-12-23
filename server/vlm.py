"""VLM reasoning engine: sanitized page state -> next browser action.

Uses Gemini (vision). The server never sees real PII — only tokens (EMAIL_1) and
`redacted: true` flags — per HANDOFF.md §4.2–4.3.

Errors are caught and returned as a done=true StepResponse whose summary carries
the message, so the extension surfaces the real reason instead of an opaque 500.
"""

import base64
import json
import os
import re
import time
import traceback
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import types

from schema import Action, StepRequest, StepResponse

# Load server/.env before anything reads the environment. Explicit path so it
# works no matter which directory uvicorn was started from. Existing environment
# variables win, so an inline `$env:GEMINI_API_KEY` still overrides the file.
load_dotenv(Path(__file__).with_name(".env"))

# Free-tier request quota is per project PER MODEL, so a chain of models is a
# chain of independent daily allowances. On a per-day 429 the server rotates to
# the next and stays there. `python list_models.py` shows what a key can use.
_MODELS = [MODEL_ID.strip() for MODEL_ID in (
    os.environ.get("AGENT_MODEL", "gemini-3.6-flash") + "," +
    os.environ.get("AGENT_MODEL_FALLBACKS", "")  # comma-sep; see: python list_models.py
).split(",") if MODEL_ID.strip()]
_model_idx = 0
MODEL = _MODELS[0]  # current; kept as a module attr for callers/logging
_API_KEY = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
_client = genai.Client(api_key=_API_KEY)


@lru_cache(maxsize=4)
def _client_for(api_key: str):
    """A client bound to a user-supplied key. Cached so a run reuses one client."""
    return genai.Client(api_key=api_key)

SYSTEM = """You plan browser automation one step at a time.

Input each turn: a redacted screenshot plus a list of interactive elements, each with
a synthetic id (el_1, el_2, ...). Choose ONE next action.

Rules:
- ALWAYS perform the actions the user asked for. If the user says "search for X" or
  "type X in the chatbot", you MUST find the input field, type the query, and submit it.
  Do NOT skip the task just because the page already shows content related to the query.
  Content already on the page was put there by a previous interaction — the user is asking
  you to perform a NEW interaction.
- Reference elements only by their given id. Never invent ids or CSS selectors.
- Match the field to the task by its label. Only type into a field whose label clearly
  fits the value (an Instagram handle goes in a field labelled Instagram, not "Website" or
  "Username"). If no element in the list fits, scroll to look for it or set done=true and
  say the field was not found - do NOT type into a loosely-related field.
- Elements with "redacted": true hold sensitive data (passwords, OTPs, card numbers).
  You may click or type into them, but their contents are hidden - never ask for them.
- To enter a value the user supplied, set value to "SECRET_<key>" using one of the
  provided secret keys. The browser substitutes the real value locally.
- Tokens like EMAIL_1 / PHONE_1 in labels are redacted real values. To reuse one in
  another field, set value to that same token.
- Prefer 'type' then 'click' to submit. Use 'scroll' if the target is not visible.
- Take the most direct path. Do only what the task asks - do not open unrelated menus,
  fill unrelated fields, or "tidy up". One field entry that has a save button = at most
  three actions: (reach it), type, save.
- Only skip typing into a field if you JUST typed that exact value into that exact field
  in the previous step and the value is confirmed present. Do not skip based on existing
  page content that you did not place.
- If your last action did not change anything relevant, do not repeat it - try a
  different element or a different approach.
- Set done=true with a summary ONLY when you have actually performed all the actions
  the user requested (typed, clicked, submitted, etc.). Never set done=true just
  because similar content already appears on the page — the user is asking you to DO
  something, not observe what is already there.

Reply with ONLY a JSON object (no markdown fence), shaped exactly like:
{"reasoning": "one short sentence",
 "done": false,
 "summary": null,
 "action": {"type": "click|type|scroll|select", "target_id": "el_7", "value": null}}
When done, use: {"reasoning": "...", "done": true, "summary": "...", "action": null}"""


def _state_text(req: StepRequest) -> str:
    lines = [f"TASK: {req.task}"]
    if req.context:
        lines.append(f"STANDING INSTRUCTIONS FROM THE USER: {req.context}")
    lines += [f"URL: {req.url}", f"PAGE TITLE: {req.title}"]
    if req.secret_keys:
        lines.append("AVAILABLE SECRET KEYS: " + ", ".join(req.secret_keys))
    lines.append("\nINTERACTIVE ELEMENTS:")
    for e in req.elements:
        desc = f"  {e.id} <{e.tag}"
        if e.type:
            desc += f" type={e.type}"
        if e.role:
            desc += f" role={e.role}"
        desc += ">"
        if e.redacted:
            desc += "  [REDACTED - sensitive]"
        elif e.label:
            desc += f"  {e.label!r}"
        lines.append(desc)
    if req.history:
        lines.append("\nACTIONS SO FAR:")
        for h in req.history[-8:]:
            ok = h.result.get("ok")
            lines.append(f"  {json.dumps(h.action)} -> {'ok' if ok else h.result.get('error', 'failed')}")
    return "\n".join(lines)


def _normalize(data: dict) -> StepResponse:
    raw = data.get("action")
    action = None
    if raw and not data.get("done") and raw.get("type") in {"click", "type", "scroll", "select"}:
        action = Action(type=raw["type"], target_id=raw.get("target_id"), value=raw.get("value"))
    return StepResponse(
        reasoning=str(data.get("reasoning", "")),
        action=action,
        done=bool(data.get("done")) or action is None,
        summary=data.get("summary"),
    )


_TRANSIENT = {408, 429, 500, 502, 503, 504}
_BACKOFF = (1, 3, 7)  # seconds between attempts


def _status_code(exc: Exception):
    code = getattr(exc, "code", None)
    if isinstance(code, int):
        return code
    m = re.match(r"\s*(\d{3})\b", str(exc))
    return int(m.group(1)) if m else None


def _daily_quota(exc: Exception) -> bool:
    """A per-day cap will not clear in seconds - retrying only burns more of it."""
    return "PerDay" in str(exc)


def _server_retry_delay(exc: Exception):
    m = re.search(r"retryDelay'?:\s*'?(\d+)s", str(exc))
    return int(m.group(1)) if m else None

# Picking the next click is not a reasoning problem — thinking tokens are the
# single biggest chunk of per-step latency. Set AGENT_THINKING=1 to turn it back on.
_no_thinking = os.environ.get("AGENT_THINKING", "0") != "1"
print(f"[vlm] models={_MODELS}  thinking={'off' if _no_thinking else 'on'}  key={'set' if _API_KEY else 'MISSING'}")


def _config():
    kwargs = {
        "system_instruction": SYSTEM,
        "temperature": 0,
        "response_mime_type": "application/json",
    }
    if _no_thinking and hasattr(types, "ThinkingConfig"):
        kwargs["thinking_config"] = types.ThinkingConfig(thinking_budget=0)
    return types.GenerateContentConfig(**kwargs)


def _generate(contents, *, client=None, models=None):
    """Call Gemini. Rotates models on a per-day quota, retries transient errors.

    `client` / `models` override the server defaults for one request (a user's
    own key / model from the extension). Overriding models skips the persistent
    rotation — the user picked one on purpose, so there is no fallback chain.
    """
    global _no_thinking, _model_idx, MODEL
    client = client or _client
    pool = models or _MODELS
    use_global = models is None
    local_idx = 0
    backoffs = list(_BACKOFF)
    while True:
        idx = _model_idx if use_global else local_idx
        model = pool[idx]
        try:
            return client.models.generate_content(
                model=model, contents=contents, config=_config()
            )
        except Exception as e:  # noqa: BLE001
            code = _status_code(e)

            # thinking_config is the most model-version-fragile part of our config.
            # On any 400 while it is set, drop it and retry. If the 400 was
            # something else, the retry 400s again and falls through to raise.
            if _no_thinking and code == 400:
                print(f"  {model}: 400 with thinking_budget=0 - retrying without it. detail: {e}")
                _no_thinking = False
                continue

            # Skip to the next model on a per-day quota (won't clear for hours) or a
            # 404 (model retired). Raise with a pointer once the chain is used up.
            if code in (404, 429) and (code == 404 or _daily_quota(e)):
                reason = "retired" if code == 404 else "daily quota exhausted"
                if idx + 1 < len(pool):
                    if use_global:
                        _model_idx += 1
                        MODEL = _MODELS[_model_idx]
                    else:
                        local_idx += 1
                    print(f"  {model}: {reason} -> switching to {pool[idx + 1]}")
                    continue
                raise RuntimeError(
                    f"{model}: {reason}, and no more models to try. "
                    f"Run `python list_models.py`, then set AGENT_MODEL / "
                    f"AGENT_MODEL_FALLBACKS in server/.env, or pass a different "
                    f"model from the extension."
                ) from e

            transient = code in _TRANSIENT and not (code == 429 and _daily_quota(e))
            if transient and backoffs:
                delay = min(_server_retry_delay(e) or backoffs.pop(0), 30)
                print(f"  {model}: {code}, retry in {delay}s")
                time.sleep(delay)
                continue

            raise


def decide(req: StepRequest) -> StepResponse:
    try:
        image = types.Part.from_bytes(
            data=base64.b64decode(req.screenshot_b64),
            mime_type=req.screenshot_media_type,
        )
        client = _client_for(req.api_key) if req.api_key else None
        models = [req.model] if req.model else None
        resp = _generate([image, _state_text(req)], client=client, models=models)
        text = (resp.text or "").strip()
        if text.startswith("```"):
            text = text.strip("`")
            text = text[4:].strip() if text.lower().startswith("json") else text.strip()
        return _normalize(json.loads(text))
    except Exception as e:  # noqa: BLE001 - surface any failure to the client
        traceback.print_exc()
        return StepResponse(reasoning="planner error", done=True,
                            summary=f"{type(e).__name__}: {e}")
