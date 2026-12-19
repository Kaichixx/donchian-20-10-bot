"""Offline unit tests for the 7-Agent Frontier AI Trading Council (bot/agent_council.py)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from bot import agent_council, common


class _FakeResponse:
    def __init__(self, status_code: int, payload: dict[str, Any] | None = None, text: str = "") -> None:
        self.status_code = status_code
        self._payload = payload or {}
        self.text = text or json.dumps(self._payload)

    def json(self) -> dict[str, Any]:
        return self._payload


class _FakeSession:
    def __init__(self, handler) -> None:
        self.handler = handler
        self.calls: list[dict[str, Any]] = []

    def post(self, url: str, headers: dict[str, str], json: dict[str, Any], timeout: int = 75) -> _FakeResponse:
        self.calls.append({"url": url, "headers": headers, "json": json, "timeout": timeout})
        return self.handler(url, headers, json)


class _FakeAlpaca:
    def __init__(self, *, equity: float = 100_000.0, positions: list[dict[str, Any]] | None = None, market_open: bool = True) -> None:
        self.equity = equity
        self.positions = positions or []
        self.market_open = market_open
        self.orders: list[dict[str, Any]] = []

    def get_account(self) -> dict[str, Any]:
        return {
            "equity": str(self.equity),
            "last_equity": str(self.equity),
            "buying_power": str(self.equity * 2),
        }

    def get_positions(self) -> list[dict[str, Any]]:
        return list(self.positions)

    def get_orders(self, status: str = "all", limit: int = 500, direction: str = "desc") -> list[dict[str, Any]]:
        return []

    def get_clock(self) -> dict[str, Any]:
        return {"is_open": self.market_open}

    def submit_order(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.orders.append(payload)
        return {"id": f"ord-{len(self.orders)}", **payload}


def test_extract_json_object_handles_plain_fenced_and_wrapped() -> None:
    assert agent_council.extract_json_object('{"a": 1}') == {"a": 1}
    assert agent_council.extract_json_object('Here:\n```json\n{"regime": "RISK_ON"}\n```') == {"regime": "RISK_ON"}
    assert agent_council.extract_json_object('Note: {"x": 2} done.') == {"x": 2}
    with pytest.raises(ValueError):
        agent_council.extract_json_object("no json at all")


def test_frontier_llm_client_gemini_4_openai_astra_anthropic_opus_and_redaction() -> None:
    # Gemini 4 Neon: x-goog-api-key header, thinkingLevel=LOW, skips thought parts, retries 400
    gem_attempts = 0

    def _gem_handler(url: str, headers: dict[str, str], body: dict[str, Any]) -> _FakeResponse:
        nonlocal gem_attempts
        gem_attempts += 1
        assert "AIzaSecret" not in url
        assert headers["x-goog-api-key"] == "AIzaSecret123"
        if gem_attempts == 1:
            assert body["generationConfig"]["thinkingConfig"]["thinkingLevel"] == "LOW"
            assert "temperature" not in body["generationConfig"]
            return _FakeResponse(400, text="Unknown field thinkingConfig")
        assert "thinkingConfig" not in body["generationConfig"]
        return _FakeResponse(
            200,
            {
                "candidates": [
                    {
                        "finishReason": "STOP",
                        "content": {
                            "parts": [
                                {"thought": True, "text": "hidden thinking"},
                                {"text": '{"ok": true}'},
                            ]
                        },
                    }
                ]
            },
        )

    gem_session = _FakeSession(_gem_handler)
    gem = agent_council.FrontierLLMClient(provider="gemini", api_key="AIzaSecret123", session=gem_session)
    assert gem.generate_json("gemini-4-neon", "SYS", "USR") == {"ok": True}
    assert gem_attempts == 2

    # OpenAI GPT-6.3 Astra uses /responses endpoint with reasoning effort
    oai_session = _FakeSession(
        lambda url, headers, body: _FakeResponse(200, {"output_text": '{"astra": 1}'})
    )
    oai = agent_council.FrontierLLMClient(provider="openai", api_key="sk-test-astra", session=oai_session)
    assert oai.generate_json("gpt-6.3-astra", "SYS", "USR") == {"astra": 1}
    assert oai_session.calls[0]["url"].endswith("/responses")
    assert oai_session.calls[0]["json"]["reasoning"]["effort"] == "medium"

    # Anthropic Claude Opus 5.5 omits retired temperature/top_p/top_k params
    ant_session = _FakeSession(
        lambda url, headers, body: _FakeResponse(200, {"content": [{"type": "text", "text": '{"opus": 1}'}]})
    )
    ant = agent_council.FrontierLLMClient(provider="anthropic", api_key="sk-ant-secret99", session=ant_session)
    assert ant.generate_json("claude-opus-5-5", "SYS", "USR") == {"opus": 1}
    sent_body = ant_session.calls[0]["json"]
    assert "temperature" not in sent_body
    assert "top_p" not in sent_body
    assert "top_k" not in sent_body

    # Secret redaction on error
    err_session = _FakeSession(lambda url, headers, body: _FakeResponse(403, text="Denied sk-ant-secret99"))
    err_ant = agent_council.FrontierLLMClient(provider="anthropic", api_key="sk-ant-secret99", session=err_session)
    with pytest.raises(RuntimeError) as exc_info:
        err_ant.generate_json("claude-opus-5-5", "SYS", "USR")
    assert "sk-ant-secret99" not in str(exc_info.value)
    assert "[REDACTED_KEY]" in str(exc_info.value)


def test_council_cycle_awaiting_keys_writes_privacy_safe_snapshot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for k in ("ALPACA_API_KEY_COUNCIL", "ALPACA_SECRET_KEY_COUNCIL", "GEMINI_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    snap = agent_council.run_council_cycle(data_dir=tmp_path)
    assert snap["status"] == "awaiting_keys"
    assert "ALPACA_API_KEY_COUNCIL" in snap["missing_secrets"]
    assert "GEMINI_API_KEY" in snap["missing_secrets"]
    assert len(snap["roster"]) == 7
    assert (tmp_path / "bots" / "council.json").exists()
    manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert any(b["id"] == "council" for b in manifest["bots"])
    common.assert_public_snapshot_safe(snap)


def test_full_7_agent_debate_and_deterministic_guardrails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COUNCIL_RISK_PER_TRADE_PCT", "1.0")
    monkeypatch.setenv("COUNCIL_MAX_SLOT_PCT", "0.20")
    monkeypatch.delenv("BOT_PAUSED_COUNCIL", raising=False)
    monkeypatch.delenv("TICKER_BLACKLIST", raising=False)

    class _FakeLLM:
        def __init__(self) -> None:
            self.models: list[str] = []

        def generate_json(self, model: str, sys_prompt: str, user_prompt: str, max_output_tokens: int = 4096) -> dict[str, Any]:
            self.models.append(model)
            if "Lead Market Research Agent" in sys_prompt:
                return {"regime": "RISK_ON", "summary": "Broad trend up.", "top_opportunities": ["BTC/USD"]}
            if "Chief Risk Judge" in sys_prompt:
                return {
                    "portfolio_stance": "SELECTIVE",
                    "verdict_summary": "Approve BTC/USD spot long; reject hallucinated & short crypto.",
                    "decisions": [
                        {"symbol": "BTC/USD", "side": "buy", "verdict": "APPROVE", "confidence_pct": 78, "stop_atr_mult": 2.0, "tp_atr_mult": 3.5, "rationale": "Clean momentum."},
                        {"symbol": "ETH/USD", "side": "short", "verdict": "APPROVE", "confidence_pct": 65, "rationale": "Crypto short must be blocked."},
                        {"symbol": "FAKE", "side": "buy", "verdict": "APPROVE", "confidence_pct": 90, "rationale": "Hallucinated symbol."},
                        {"symbol": "NVDA", "side": "buy", "verdict": "APPROVE", "confidence_pct": 70, "rationale": "Weekend closed stock must be blocked."},
                    ],
                }
            return {
                "stance": "BULLISH",
                "note": "Momentum constructive.",
                "proposals": [{"symbol": "BTC/USD", "side": "buy", "conviction": "HIGH", "confidence_pct": 72, "stop_atr_mult": 2.0, "tp_atr_mult": 3.5, "thesis": "Breakout.", "risk_note": "Volatility."}],
            }

    packet = {
        "generated_at": "2026-12-19T16:00:00Z",
        "market_open": False,
        "asset_scope": "both",
        "allowed_symbols": ["BTC/USD", "ETH/USD"],
        "instruments": {
            "BTC/USD": {"symbol": "BTC/USD", "asset_class": "crypto", "tradable_now": True, "close": 100_000.0, "atr14": 2_500.0},
            "ETH/USD": {"symbol": "ETH/USD", "asset_class": "crypto", "tradable_now": True, "close": 3_500.0, "atr14": 150.0},
            "NVDA": {"symbol": "NVDA", "asset_class": "stock", "tradable_now": False, "close": 140.0, "atr14": 4.0},
        },
        "macro_briefing": {},
        "quant_highlights": {},
    }

    alpaca = _FakeAlpaca(equity=100_000.0, market_open=False)
    llm = _FakeLLM()
    snap = agent_council.run_council_cycle(
        dry_run=False,
        asset_scope="both",
        alpaca_client=alpaca,
        llm_client=llm,
        market_packet=packet,
        data_dir=tmp_path,
    )

    assert snap["status"] == "ok"
    assert len(llm.models) == 7
    assert llm.models.count("gemini-4-hydrogen") == 6
    assert llm.models.count("gemini-3.8-flash") == 1
    assert len(alpaca.orders) == 1
    assert alpaca.orders[0]["symbol"] == "BTC/USD"
    assert alpaca.orders[0]["client_order_id"].startswith("council_")
    assert common.parse_bot_from_client_order_id(alpaca.orders[0]["client_order_id"]) == "council"

    statuses = {r["symbol"]: r["execution_status"] for r in snap["execution_results"]}
    assert statuses["BTC/USD"] == "SUBMITTED"
    assert statuses["ETH/USD"] == "BLOCKED_CRYPTO_SHORT"
    assert statuses["FAKE"] == "BLOCKED_SYMBOL"
    assert statuses["NVDA"] == "BLOCKED_SYMBOL"

    common.assert_public_snapshot_safe(snap)


def test_gemini_429_auto_fallback_to_flash_lite(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(agent_council.time, "sleep", lambda _s: None)
    tried: list[str] = []

    def _handler(url: str, headers: dict[str, str], body: dict[str, Any]) -> _FakeResponse:
        tried.append(url)
        if "gemini-4-hydrogen" in url or "gemini-3.8-flash" in url:
            return _FakeResponse(429, text='{"error":{"code":429,"message":"quota exceeded"}}')
        return _FakeResponse(
            200,
            {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": '{"fallback": "ok"}'}]}}]},
        )

    client = agent_council.FrontierLLMClient(provider="gemini", api_key="AIzaFreeTest", session=_FakeSession(_handler))
    res = client.generate_json("gemini-4-hydrogen", "SYS", "USR")
    assert res == {"fallback": "ok"}
    assert client.last_model_used == "gemini-3.5-flash-lite"
    assert len(tried) == 3

