"""Wire types shared by the extension and the VLM planner (HANDOFF.md §4.5, §5)."""

from typing import Literal, Optional

from pydantic import BaseModel


class Element(BaseModel):
    id: str
    tag: str
    type: Optional[str] = None
    role: Optional[str] = None
    label: Optional[str] = None
    redacted: Optional[bool] = None


class HistoryItem(BaseModel):
    action: dict
    result: dict
    reasoning: Optional[str] = None


class StepRequest(BaseModel):
    task: str
    context: str = ""
    url: str = ""
    title: str = ""
    elements: list[Element] = []
    screenshot_b64: str
    screenshot_media_type: str = "image/png"
    history: list[HistoryItem] = []
    secret_keys: list[str] = []
    api_key: Optional[str] = None  # user-supplied; overrides the server's key for this request
    model: Optional[str] = None    # user-supplied; overrides the server's model chain


class Action(BaseModel):
    type: Literal["click", "type", "scroll", "select"]
    target_id: Optional[str] = None
    value: Optional[str] = None


class StepResponse(BaseModel):
    reasoning: str = ""
    action: Optional[Action] = None
    done: bool = False
    summary: Optional[str] = None
