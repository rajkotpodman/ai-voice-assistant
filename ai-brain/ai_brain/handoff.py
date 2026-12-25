from __future__ import annotations

import time
from typing import Any, Callable, Dict, Optional

# Human-in-the-Loop CAPTCHA, OTP & Login Handoff (inspired by cat-burglar's handoff pattern).

_CAPTCHA_TERMS = (
    "captcha",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "verify you are human",
    "i'm not a robot",
    "security check",
)
_OTP_TERMS = (
    "one-time password",
    "verification code",
    "enter otp",
    "two-factor",
    "2-step verification",
    "authenticator code",
)
_LOGIN_TERMS = (
    "/login",
    "/signin",
    "sign in to",
    "enter your password",
    "forgot password",
)


def inspect_dom_for_handoff(dom_snapshot: Dict[str, Any]) -> Dict[str, Any]:
    """Detect whether a BrowserDomSnapshot requires human CAPTCHA, OTP, or login intervention."""
    existing = dom_snapshot.get("handoff")
    if isinstance(existing, dict) and existing.get("needed"):
        return {
            "needed": True,
            "reason": str(existing.get("reason") or "captcha"),
            "message": str(
                existing.get("message")
                or "Please complete this check — I am paused and will resume automatically."
            ),
        }

    parts = [
        str(dom_snapshot.get("window_title") or ""),
        str(dom_snapshot.get("page_url") or ""),
    ]
    for el in (dom_snapshot.get("elements") or [])[:60]:
        if isinstance(el, dict):
            parts.append(str(el.get("text") or ""))
    hay = " ".join(parts).lower()

    if any(term in hay for term in _CAPTCHA_TERMS):
        return {
            "needed": True,
            "reason": "captcha",
            "message": "Hey, please solve this CAPTCHA. I will wait silently and resume automatically once it clears.",
        }
    if any(term in hay for term in _OTP_TERMS):
        return {
            "needed": True,
            "reason": "otp",
            "message": "Please enter your OTP or 2FA code. I am paused and will continue right after.",
        }
    if any(term in hay for term in _LOGIN_TERMS):
        return {
            "needed": True,
            "reason": "login",
            "message": "This site needs your login. Please sign in and I will resume the task.",
        }
    return {"needed": False, "reason": "none", "message": ""}


class HandoffCoordinator:
    """Pauses browser automation during CAPTCHA/OTP/login and resumes automatically once cleared."""

    def __init__(self) -> None:
        self.active: bool = False
        self.reason: str = "none"
        self.message: str = ""
        self.started_at: float = 0.0

    def trigger(self, reason: str, message: str) -> Dict[str, Any]:
        self.active = True
        self.reason = reason
        self.message = message
        self.started_at = time.time()
        return self.status()

    def clear(self) -> Dict[str, Any]:
        self.active = False
        self.reason = "none"
        self.message = ""
        self.started_at = 0.0
        return self.status()

    def status(self) -> Dict[str, Any]:
        return {
            "active": self.active,
            "reason": self.reason,
            "message": self.message,
            "waiting_secs": round(time.time() - self.started_at, 1) if self.active and self.started_at else 0.0,
        }

    def wait_until_cleared(
        self,
        poll_dom: Callable[[], Dict[str, Any]],
        max_wait_secs: float = 120.0,
        poll_interval_secs: float = 2.0,
    ) -> bool:
        """Silently wait while user completes CAPTCHA/login; return True once cleared."""
        deadline = time.time() + max_wait_secs
        while self.active and time.time() < deadline:
            time.sleep(poll_interval_secs)
            snap = poll_dom()
            sig = inspect_dom_for_handoff(snap)
            if not sig["needed"]:
                self.clear()
                return True
        return not self.active
