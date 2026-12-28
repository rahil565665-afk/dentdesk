"""Shared Vercel Python Function entrypoint for all firms' voice sessions."""

import logging
import time

_module_import_started = time.perf_counter()
from agent.main import APP as app

logging.getLogger("voice.startup").info(
    "Vercel voice ASGI module import completed (elapsed_ms=%d)",
    round((time.perf_counter() - _module_import_started) * 1000),
)
