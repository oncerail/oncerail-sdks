"""OnceRail: action ledger for AI agents."""
from .client import (
    DEFAULT_BASE_URL,
    DEFAULT_TIMEOUT_SECONDS,
    AsyncOnceRailClient,
    OnceRail,
    OnceRailClient,
    OnceRailError,
    OnceRailUnavailableError,
)

__version__ = "0.1.2"
__all__ = [
    "OnceRail",
    "OnceRailClient",
    "AsyncOnceRailClient",
    "OnceRailError",
    "DEFAULT_BASE_URL",
    "DEFAULT_TIMEOUT_SECONDS",
    "OnceRailUnavailableError",
    "__version__",
]
