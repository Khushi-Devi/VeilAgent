"""FastAPI server: one endpoint, POST /step (HANDOFF.md §10).

Stateless — the extension resends full sanitized context each step. WebSocket +
diff-based context is the noted upgrade (HANDOFF.md §7.2).
"""

import time

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from schema import StepRequest, StepResponse
from vlm import decide

app = FastAPI(title="SIH 26171 — Privacy-Preserving Browser Agent")

# Extension calls from a service worker; "*" is fine for local dev/demo.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health() -> dict:
    return {"ok": True}


@app.post("/step", response_model=StepResponse)
def step(req: StepRequest) -> StepResponse:
    t0 = time.perf_counter()
    result = decide(req)
    print(f"/step  {len(req.elements)} elements  {int((time.perf_counter() - t0) * 1000)}ms  "
          f"-> {result.action.type if result.action else 'done'}")
    return result
