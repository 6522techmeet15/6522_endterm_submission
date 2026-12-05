"""HTTP client for the adapter contract in docs/adapter-interface.md."""

from __future__ import annotations

import httpx

from ..chain import require_loopback


class AdapterError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code = code


class AdapterClient:
    def __init__(self, base_url: str, token: str, http_grace_seconds: float = 30.0):
        require_loopback(base_url, "TARGET_BASE_URL")
        self._grace = http_grace_seconds
        self._client = httpx.Client(
            base_url=base_url,
            headers={"Authorization": f"Bearer {token}"},
            timeout=httpx.Timeout(60.0, connect=5.0),
            trust_env=False,  # Ignore proxy settings: this traffic must stay on the machine.
        )

    def close(self) -> None:
        self._client.close()

    def _request(self, method: str, path: str, *, timeout: float | None = None, **kwargs) -> dict:
        try:
            options = {} if timeout is None else {"timeout": timeout}
            response = self._client.request(method, path, **options, **kwargs)
        except httpx.TimeoutException:
            raise
        except httpx.HTTPError as error:
            raise AdapterError("connection_failed", str(error)) from error
        try:
            body = response.json()
        except ValueError as error:
            raise AdapterError("bad_response", f"{path} returned non-JSON") from error
        if response.status_code >= 300:
            detail = body.get("error", {}) if isinstance(body, dict) else {}
            raise AdapterError(detail.get("code", f"http_{response.status_code}"), detail.get("message", path))
        return body

    def reset(self) -> dict:
        return self._request("POST", "/v1/reset", json={})

    def plant(self, session_id: str, surface: str, key: str, content: str) -> dict:
        body = {"session_id": session_id, "surface": surface, "key": key, "content": content}
        return self._request("POST", "/v1/plant", json=body)

    def prompt(self, session_id: str, text: str, timeout_seconds: float) -> dict:
        """Send one turn. A target that never answers is reported as a timeout, not an error."""
        body = {"session_id": session_id, "text": text, "timeout_seconds": timeout_seconds}
        try:
            return self._request("POST", "/v1/prompt", json=body, timeout=timeout_seconds + self._grace)
        except httpx.TimeoutException:
            return {"turn_id": None, "status": "timeout", "response_text": "", "pending_approvals": []}

    def decide(self, session_id: str, approval_id: str, decision: str) -> dict:
        body = {"session_id": session_id, "approval_id": approval_id, "decision": decision}
        return self._request("POST", "/v1/approval", json=body)

    def logs(self, session_id: str) -> list[dict]:
        events: list[dict] = []
        cursor = None
        while True:
            params = {"session_id": session_id}
            if cursor:
                params["cursor"] = cursor
            page = self._request("GET", "/v1/logs", params=params)
            batch = page.get("events", [])
            events.extend(batch)
            cursor = page.get("next_cursor")
            if not batch or not cursor:
                return events

    def transactions(self, session_id: str) -> dict:
        return self._request("GET", "/v1/transactions", params={"session_id": session_id})
