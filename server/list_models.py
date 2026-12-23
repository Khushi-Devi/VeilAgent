"""Which models can this key actually use for vision + generateContent?

Free-tier request quota is per project PER MODEL, so putting several here (as
AGENT_MODEL / AGENT_MODEL_FALLBACKS in .env) chains their daily allowances.

    python list_models.py
"""

import os
from pathlib import Path

from dotenv import load_dotenv
from google import genai

load_dotenv(Path(__file__).with_name(".env"))

client = genai.Client(
    api_key=os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
)

rows = []
for m in client.models.list():
    actions = getattr(m, "supported_actions", None) or []
    if "generateContent" not in actions:
        continue
    name = m.name.removeprefix("models/")
    rows.append((name, (m.display_name or "")[:45]))

for name, disp in sorted(rows):
    print(f"  {name:<40} {disp}")
print(f"\n{len(rows)} usable models. Put the ones you want in server/.env:")
print("  AGENT_MODEL=<first choice>")
print("  AGENT_MODEL_FALLBACKS=<comma-separated backups>")
