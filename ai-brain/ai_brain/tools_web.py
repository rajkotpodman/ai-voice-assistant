from __future__ import annotations

import ipaddress
import json
import os
import socket
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

FIRECRAWL_BASE_URL = "https://api.firecrawl.dev/v1"
_MAX_RESPONSE_BYTES = 1024 * 1024  # 1 MB cap
_TIMEOUT_SECONDS = 15.0

WEB_TOOL_DECLARATIONS: List[Dict[str, Any]] = [
    {
        "name": "web_search",
        "description": (
            "Search the live web using Firecrawl for current facts, news, prices, docs, or answers. "
            "Returns concise titles, URLs, and short snippets."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Web search query."},
                "limit": {"type": "integer", "default": 3},
            },
            "required": ["query"],
        },
    },
    {
        "name": "web_scrape",
        "description": "Fetch clean Markdown/text from a single public http/https URL using Firecrawl.",
        "parameters": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Public http:// or https:// URL to read."},
                "max_chars": {"type": "integer", "default": 4000},
            },
            "required": ["url"],
        },
    },
]


def _resolve_api_key(api_key: Optional[str] = None) -> str:
    if api_key is not None and api_key.strip():
        return api_key.strip()
    return os.environ.get("FIRECRAWL_API_KEY", "").strip()


def is_firecrawl_configured(api_key: Optional[str] = None) -> bool:
    return bool(_resolve_api_key(api_key))


def _is_disallowed_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


def _validate_public_http_url(raw_url: str) -> Optional[str]:
    """Return an error string if the URL is invalid or targets local/private networks."""
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        return "URL cannot be empty."
    parsed = urllib.parse.urlparse(cleaned)
    if parsed.scheme.lower() not in ("http", "https"):
        return "Only http:// and https:// URLs are allowed."
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return "URL is missing a hostname."
    if host in ("localhost", "ip6-localhost") or host.endswith((".local", ".internal", ".localhost")):
        return "Local or internal hostnames are not allowed."

    # Check literal IP address first
    try:
        ip_obj = ipaddress.ip_address(host)
        if _is_disallowed_ip(ip_obj):
            return "Private, loopback, or link-local IP addresses are not allowed."
        return None
    except ValueError:
        pass

    # Resolve hostname when possible to block private/metadata targets
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
        for info in infos:
            sockaddr = info[4]
            if not sockaddr:
                continue
            resolved_ip = ipaddress.ip_address(sockaddr[0])
            if _is_disallowed_ip(resolved_ip):
                return "Target hostname resolves to a private or loopback IP address."
    except socket.gaierror:
        # Firecrawl itself resolves public DNS remotely; allow unreachable DNS only if host looks public.
        return None
    except OSError:
        return None
    return None


def _post_firecrawl(endpoint: str, payload: Dict[str, Any], api_key: str) -> Dict[str, Any]:
    url = f"{FIRECRAWL_BASE_URL}/{endpoint.lstrip('/')}"
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "ai-brain/0.2.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=_TIMEOUT_SECONDS) as resp:
            raw = resp.read(_MAX_RESPONSE_BYTES)
            parsed = json.loads(raw.decode("utf-8", errors="replace"))
            if isinstance(parsed, dict):
                return {"status": "ok", "body": parsed}
            return {"status": "error", "error": "Unexpected Firecrawl response format."}
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read(512).decode("utf-8", errors="replace")
        except Exception:
            detail = str(exc.reason)
        return {"status": "error", "error": f"Firecrawl HTTP {exc.code}: {detail[:200]}"}
    except urllib.error.URLError as exc:
        return {"status": "error", "error": f"Firecrawl connection error: {exc.reason}"}
    except Exception as exc:
        return {"status": "error", "error": f"Firecrawl request failed: {exc}"}


def web_search(
    query: str,
    limit: int = 3,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """Run a concise live web search via Firecrawl REST API (no heavy SDK)."""
    key = _resolve_api_key(api_key)
    if not key:
        return {"status": "unavailable", "error": "Firecrawl API key not configured", "results": []}

    cleaned_query = str(query or "").strip()
    if not cleaned_query:
        return {"status": "error", "error": "Search query cannot be empty.", "results": []}

    max_items = max(1, min(int(limit or 3), 5))
    res = _post_firecrawl("search", {"query": cleaned_query, "limit": max_items}, key)
    if res.get("status") != "ok":
        return {"status": "error", "error": str(res.get("error") or "Search failed."), "results": []}

    body = res.get("body") or {}
    items = body.get("data") if isinstance(body.get("data"), list) else []
    results: List[Dict[str, str]] = []
    for item in items[:max_items]:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()[:160]
        url = str(item.get("url") or "").strip()[:500]
        snippet = str(item.get("description") or item.get("markdown") or "").strip()
        snippet = " ".join(snippet.split())[:320]
        if url or title:
            results.append({"title": title, "url": url, "snippet": snippet})
    return {
        "status": "ok",
        "query": cleaned_query,
        "count": len(results),
        "results": results,
    }


def web_scrape(
    url: str,
    max_chars: int = 4000,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """Fetch clean Markdown/text from a single public URL via Firecrawl REST API."""
    key = _resolve_api_key(api_key)
    if not key:
        return {"status": "unavailable", "error": "Firecrawl API key not configured"}

    cleaned_url = str(url or "").strip()
    url_err = _validate_public_http_url(cleaned_url)
    if url_err:
        return {"status": "error", "error": url_err}

    char_limit = max(200, min(int(max_chars or 4000), 12000))
    res = _post_firecrawl(
        "scrape",
        {"url": cleaned_url, "formats": ["markdown"], "onlyMainContent": True},
        key,
    )
    if res.get("status") != "ok":
        return {"status": "error", "error": str(res.get("error") or "Scrape failed.")}

    body = res.get("body") or {}
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    metadata = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
    markdown = str(data.get("markdown") or data.get("text") or "").strip()
    truncated = len(markdown) > char_limit
    return {
        "status": "ok",
        "url": str(metadata.get("sourceURL") or cleaned_url),
        "title": str(metadata.get("title") or "").strip()[:200],
        "truncated": truncated,
        "content": markdown[:char_limit],
    }
