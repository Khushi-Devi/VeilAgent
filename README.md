<p align="center">
  <img src="extension/src/logo.png" alt="VeilAgent logo (currently branded PreFlag)" width="280" />
</p>

# VeilAgent

**Privacy-preserving AI browser automation with local PII protection**

VeilAgent is a Chrome Manifest V3 extension paired with a FastAPI backend. It scans the current page, masks sensitive information locally, sends only sanitized visual and DOM context to Gemini for one-step planning, and carries out the resulting browser action. It was developed for Smart India Hackathon 2026, Problem Statement 26171.

> **Branding note:** The source extension and logo currently use the original name **PreFlag**. The repository name here is **VeilAgent**; update the extension's `manifest.json`, popup branding, and logo assets separately when ready.

## Highlights

- **Browser agent loop:** scan page → redact screenshot and element labels → request a structured action → execute → wait for page changes → repeat.
- **Local privacy boundary:** regex/Luhn patterns, an on-device ONNX NER model, field-name heuristics, and pico.js frontal-face detection.
- **Three handling paths:** reversible tokens for reusable PII, irreversible redaction for high-risk values, and a local secrets vault for user-provided inputs.
- **Inspectable execution:** view sanitized DOM, redacted screenshots, action decisions, and the outgoing `/step` payload in the extension inspector.
- **Prompt guard:** holds potentially sensitive submissions on supported AI chat sites for user review.
- **Basic automation verified:** locally tested against a public example page; the agent successfully followed its information link.

## Technology

| Component | Stack |
| --- | --- |
| Browser | Chrome extension, Manifest V3, JavaScript |
| On-device inference | Transformers.js, ONNX Runtime Web, quantized PII NER model, pico.js |
| Server | Python, FastAPI, Pydantic |
| Planning | Gemini API (`google-genai`) |
| Testing | Node.js built-in test runner |

## Project structure

```text
extension/   Chrome extension, popup, content scripts, service worker, inspector
server/      FastAPI endpoints, Gemini planner, Pydantic schemas
scripts/     Vendor/model download and asset-generation scripts
test/        Automated redaction tests and browser guard harness
README.md    Setup and usage instructions
```

Large model weights, vendored runtime files, `.env`, and local virtual environments are excluded from Git. Download the required extension assets using the included script.

## Local setup (Windows CMD)

**Prerequisites:** Chrome, Python, Node.js, and a Gemini API key (created via [Google AI Studio](https://aistudio.google.com/apikey)).

### 1. Prepare the backend

From the repository root:

```cmd
cd server
python -m venv .venv
.venv\Scripts\activate
python -m pip install -r requirements.txt
copy .env.example .env
```

Edit `server/.env` and set your own `GEMINI_API_KEY`. Keep the model settings from the example initially. Never commit this file or paste your key into an issue.

To check which model IDs your key exposes:

```cmd
python list_models.py
```

Start the API:

```cmd
uvicorn main:app --reload --port 8000
```

The server responds at [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health) with `{"ok":true}` when running. This health check does not by itself verify Gemini access.

### 2. Prepare the extension

Open a **second terminal** in the repository root and run:

```cmd
node scripts/fetch-model.mjs
```

In Chrome:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked**, then select the repository's `extension` folder.
3. Pin the extension for easier access.
4. Open a regular webpage and open the extension popup.
5. In **Advanced configuration**, set **Server URL** to `http://localhost:8000`.
6. Enter a task and choose **Start agent**. Select **Open inspector** to review what was redacted and sent.

Use a non-sensitive practice page for initial tests. The backend must stay running while the extension uses it.

## Tests

From the repository root:

```cmd
node --test "test/**/*.test.cjs"
```

**Locally verified:** 17 tests passed, 0 failed. Coverage includes Luhn validation, regex and NER span handling, tokenization, local-secrets substitution, and a basic face-detector smoke test. This is not a comprehensive guarantee of PII detection accuracy or end-to-end security.

A browser-based prompt-guard harness is also available at `test/guard-harness.html`.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Simple server health check |
| `POST /step` | Accepts sanitized screenshot and page context; returns the next structured action |

## Privacy and limitations

- The intended design keeps original PII, token mappings, and browser element mappings inside the extension. Use **Open inspector** to audit the outgoing payload during testing.
- The default backend is a **local development server**, with permissive CORS. Do not expose it publicly without security work, including authentication, restricted origins, TLS, and careful API-key handling.
- Face detection targets frontal faces. OCR for text inside images or canvas content is not implemented, and NER processing has a character budget. Sensitive data can still be missed.
- Some sites' interactive controls may resist automated action, and the executor does not implement every stale-element retry scenario.
- Some AI-chat prompt-guard integrations rely on site-specific selectors and may require updates.
- Gemini availability, model IDs, quotas, and billing are account-dependent.

## Project status

A local Windows setup has successfully loaded the extension, run the FastAPI health endpoint, fetched local dependencies, and completed a basic browser-click task. Broader site compatibility, privacy evaluation, and production deployment are future work.

## Acknowledgment

Built for the Smart India Hackathon browser-agent problem statement; developed with AI-assisted coding and collaboration.
