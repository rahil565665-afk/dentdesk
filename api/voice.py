"""Vercel's shared Python WebSocket runtime for every firm's Pipecat agent."""

from pathlib import Path
import sys

PROJECT_ROOT = Path(__file__).resolve().parents[1]
AGENT_ROOT = PROJECT_ROOT / "agent"
if str(AGENT_ROOT) not in sys.path:
    sys.path.insert(0, str(AGENT_ROOT))

from main import APP as app  # noqa: E402
