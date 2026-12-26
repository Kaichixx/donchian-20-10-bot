"""
7-Agent Frontier AI Trading Council (`COUNCIL` isolated Alpaca Paper account).

Architecture (3 stages):
1. Market Research Agent (`gemini-4-neon` default) synthesizes live OHLCV telemetry,
   macro VIX regime, headlines, and quant edges into a structured ResearchBrief.
2. Five specialized Trade-Suggestion Agents (`gemini-4-neon` default) run concurrently:
   - Trend & Breakout Hunter
   - Mean-Reversion Sniper
   - 24/7 Crypto Momentum
   - Macro & Catalyst Strategist
   - Contrarian / Red-Team Skeptic
3. Chief Risk Judge Agent (`gemini-4-carbon` default) reviews the brief, all 5 pitches,
   and current portfolio exposure, outputting strict APPROVE/REJECT decisions.

Deterministic Python guardrails ALWAYS enforce:
- Allowlisted symbols & market-hours gating (crypto 24/7, equities only when open)
- No crypto shorts
- Blacklist, daily loss breaker, heat cap, max positions, per-sleeve kill switch
- Clamped ATR stop-loss / take-profit bounds & ATR risk-based position sizing
- Strict privacy boundary on public `docs/data/bots/council.json` snapshots
"""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests
import yfinance as yf

from bot import common

BOT_ID = "council"
BOT_NAME = "7-Agent AI Council"
BOT_PREFIX = "council_"

DEFAULT_PROVIDER = "gemini"
DEFAULT_RESEARCH_MODEL = "gemini-4-hydrogen"
DEFAULT_AGENT_MODEL = "gemini-4-hydrogen"
DEFAULT_JUDGE_MODEL = "gemini-3.8-flash"

GEMINI_FALLBACK_MODELS: tuple[str, ...] = (
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash-lite",
)

PROVIDER_DEFAULTS: dict[str, dict[str, str]] = {
    "gemini": {
        "base_url": "https://generativelanguage.googleapis.com/v1beta",
        "key_env": "GEMINI_API_KEY",
        "research_model": DEFAULT_RESEARCH_MODEL,
        "agent_model": DEFAULT_AGENT_MODEL,
        "judge_model": DEFAULT_JUDGE_MODEL,
    },
    "openai": {
        "base_url": "https://api.openai.com/v1",
        "key_env": "OPENAI_API_KEY",
        "research_model": "gpt-6.3-astra",
        "agent_model": "gpt-6.3-astra",
        "judge_model": "gpt-6.3-astra",
    },
    "anthropic": {
        "base_url": "https://api.anthropic.com/v1",
        "key_env": "ANTHROPIC_API_KEY",
        "research_model": "claude-opus-5-5",
        "agent_model": "claude-opus-5-5",
        "judge_model": "claude-opus-5-5",
    },
    "openrouter": {
        "base_url": "https://openrouter.ai/api/v1",
        "key_env": "OPENROUTER_API_KEY",
        "research_model": "google/gemini-4-neon",
        "agent_model": "google/gemini-4-neon",
        "judge_model": "anthropic/claude-opus-5-5",
    },
}

STOCK_UNIVERSE: list[str] = [
    "NVDA",
    "AAPL",
    "MSFT",
    "META",
    "AMZN",
    "TSLA",
    "AMD",
    "PLTR",
    "COIN",
    "MSTR",
    "SPY",
    "QQQ",
    "SMH",
    "GLD",
]

CRYPTO_UNIVERSE: list[tuple[str, str]] = [
    ("BTC/USD", "BTC-USD"),
    ("ETH/USD", "ETH-USD"),
    ("SOL/USD", "SOL-USD"),
    ("LINK/USD", "LINK-USD"),
    ("AVAX/USD", "AVAX-USD"),
    ("DOGE/USD", "DOGE-USD"),
]

MAX_CRYPTO_ORDER_DOLLARS = 195_000.0
MIN_ORDER_DOLLARS = 25.0

PROPOSER_AGENTS: list[dict[str, str]] = [
    {
        "id": "trend_hunter",
        "name": "Trend & Breakout Hunter",
        "focus": "Donchian breakouts, multi-horizon momentum, strong RVOL, price above 200 SMA / 50 EMA.",
        "mandate": (
            "Propose 0 to 2 high-conviction trend continuation or breakout trades only from "
            "allowed_symbols where momentum and trend alignment are strong."
        ),
    },
    {
        "id": "mean_reversion",
        "name": "Mean-Reversion Sniper",
        "focus": "Oversold/overbought snapbacks (RSI(2) extremes, IBS < 0.25 or > 0.80) inside structural trends.",
        "mandate": (
            "Propose 0 to 2 crisp mean-reversion entries only from allowed_symbols with clear "
            "rubber-band stretch and asymmetric reward-to-risk."
        ),
    },
    {
        "id": "crypto_momentum",
        "name": "24/7 Crypto Momentum",
        "focus": "Digital asset rotation (BTC/USD, ETH/USD, SOL/USD, LINK/USD, AVAX/USD, DOGE/USD) and proxies (COIN, MSTR).",
        "mandate": (
            "Propose 0 to 2 crypto spot LONG trades (never short crypto) or liquid crypto-beta equity "
            "setups only from allowed_symbols."
        ),
    },
    {
        "id": "macro_catalyst",
        "name": "Macro & Catalyst Strategist",
        "focus": "VIX regime, index breadth, SPY/QQQ/SMH/GLD hedging, and major headline catalysts.",
        "mandate": (
            "Propose 0 to 2 macro-aligned directional or defensive trades (e.g., GLD, SPY, QQQ, leaders) "
            "only from allowed_symbols consistent with the Research Brief."
        ),
    },
    {
        "id": "contrarian_skeptic",
        "name": "Contrarian / Red-Team Skeptic",
        "focus": "Crowded positioning, extended rallies, failed breakouts, downside risk hedging.",
        "mandate": (
            "Critically challenge consensus optimism. Propose 0 to 2 selective fade/short setups "
            "(equities ONLY, never short crypto) or defensive hedges from allowed_symbols."
        ),
    },
]


def _redact(text: str, secret: str) -> str:
    out = str(text or "")
    clean = str(secret or "").strip()
    if len(clean) >= 6:
        out = out.replace(clean, "[REDACTED_KEY]")
    return out


def extract_json_object(raw_text: str) -> dict[str, Any]:
    """Extract a valid JSON object from raw model output (supports markdown fences)."""
    text = str(raw_text or "").strip()
    if not text:
        raise ValueError("Model returned empty text; expected JSON object.")

    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except ValueError:
        pass

    for match in re.finditer(r"```(?:json)?\s*([\s\S]*?)```", text, flags=re.IGNORECASE):
        block = match.group(1).strip()
        try:
            parsed = json.loads(block)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            continue

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        snippet = text[start : end + 1]
        parsed = json.loads(snippet)
        if isinstance(parsed, dict):
            return parsed

    raise ValueError(f"Could not extract JSON object from model output: {text[:180]}")


class FrontierLLMClient:
    """Multi-provider frontier LLM JSON client (Gemini 4, GPT-6.3 Astra, Claude Opus 5.5, OpenRouter)."""

    def __init__(
        self,
        provider: str = DEFAULT_PROVIDER,
        api_key: str = "",
        base_url: str = "",
        timeout: int = 30,
        session: Any | None = None,
    ) -> None:
        norm = str(provider or DEFAULT_PROVIDER).strip().lower()
        if norm not in PROVIDER_DEFAULTS:
            raise ValueError(f"Unsupported council provider '{provider}'.")
        meta = PROVIDER_DEFAULTS[norm]
        self.provider = norm
        self.api_key = str(api_key or "").strip()
        self.base_url = str(base_url or meta["base_url"]).rstrip("/")
        self.timeout = int(timeout)
        self.session = session
        self._tls = threading.local()

    @property
    def last_model_used(self) -> str:
        return str(getattr(self._tls, "last_model_used", "") or "")

    @last_model_used.setter
    def last_model_used(self, value: str) -> None:
        self._tls.last_model_used = str(value or "")

    def _post_json(
        self,
        url: str,
        *,
        headers: dict[str, str],
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        try:
            poster = self.session.post if self.session is not None else requests.post
            resp = poster(url, headers=headers, json=payload, timeout=self.timeout)
        except Exception as exc:
            raise RuntimeError(
                f"LLM network error ({self.provider}): {_redact(str(exc), self.api_key)}"
            ) from exc

        text = getattr(resp, "text", "") or ""
        status = int(getattr(resp, "status_code", 0) or 0)
        if status < 200 or status >= 300:
            detail = _redact(text[:300], self.api_key)
            raise RuntimeError(f"LLM API error ({self.provider} HTTP {status}): {detail}")

        try:
            data = resp.json()
        except ValueError as exc:
            raise RuntimeError(
                f"LLM returned non-JSON response ({self.provider}): {_redact(text[:200], self.api_key)}"
            ) from exc
        if not isinstance(data, dict):
            raise TypeError(f"LLM returned unexpected payload type ({self.provider}).")
        return data

    def _call_gemini(
        self,
        model: str,
        system_prompt: str,
        user_prompt: str,
        max_output_tokens: int,
        *,
        use_thinking_low: bool = True,
    ) -> str:
        url = f"{self.base_url}/models/{model}:generateContent"
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": self.api_key,
        }
        gen_cfg: dict[str, Any] = {
            "maxOutputTokens": max(512, min(8192, int(max_output_tokens))),
            "responseMimeType": "application/json",
        }
        if (
            use_thinking_low
            and re.match(r"^gemini-(3|4)", model, flags=re.IGNORECASE)
            and "lite" not in model.lower()
        ):
            gen_cfg["thinkingConfig"] = {"thinkingLevel": "LOW"}

        payload: dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
            "generationConfig": gen_cfg,
        }
        if system_prompt:
            payload["systemInstruction"] = {"parts": [{"text": system_prompt}]}

        try:
            data = self._post_json(url, headers=headers, payload=payload)
        except RuntimeError as exc:
            if (
                use_thinking_low
                and "HTTP 400" in str(exc)
                and re.search(r"thinking|config|level", str(exc), flags=re.IGNORECASE)
            ):
                return self._call_gemini(
                    model,
                    system_prompt,
                    user_prompt,
                    max_output_tokens,
                    use_thinking_low=False,
                )
            raise

        cand = (data.get("candidates") or [{}])[0]
        parts = (cand.get("content") or {}).get("parts") or []
        visible = "".join(
            str(p.get("text", ""))
            for p in parts
            if isinstance(p, dict) and not p.get("thought") and isinstance(p.get("text"), str)
        ).strip()
        if not visible:
            finish = str(cand.get("finishReason", ""))
            if finish == "MAX_TOKENS" and use_thinking_low:
                return self._call_gemini(
                    model,
                    system_prompt,
                    user_prompt,
                    max(8192, int(max_output_tokens)),
                    use_thinking_low=False,
                )
            raise RuntimeError(f"Gemini ({model}) returned empty visible text (finishReason={finish}).")
        return visible

    def _call_openai(
        self,
        model: str,
        system_prompt: str,
        user_prompt: str,
        max_output_tokens: int,
    ) -> str:
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
        }
        is_responses_model = bool(re.search(r"^gpt-6|astra", model, flags=re.IGNORECASE))
        if is_responses_model:
            payload: dict[str, Any] = {
                "model": model,
                "instructions": system_prompt,
                "input": user_prompt,
                "reasoning": {"effort": "medium"},
                "text": {"format": {"type": "json_object"}},
                "max_output_tokens": max(512, int(max_output_tokens)),
            }
            data = self._post_json(f"{self.base_url}/responses", headers=headers, payload=payload)
            if isinstance(data.get("output_text"), str) and data["output_text"].strip():
                return data["output_text"].strip()
            chunks: list[str] = []
            for item in data.get("output") or []:
                if not isinstance(item, dict):
                    continue
                for content in item.get("content") or []:
                    if isinstance(content, dict) and isinstance(content.get("text"), str):
                        chunks.append(content["text"])
            out = "".join(chunks).strip()
            if not out:
                raise RuntimeError(f"OpenAI Responses ({model}) returned empty output.")
            return out

        payload = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "response_format": {"type": "json_object"},
            "max_tokens": max(512, int(max_output_tokens)),
        }
        data = self._post_json(f"{self.base_url}/chat/completions", headers=headers, payload=payload)
        choices = data.get("choices") or [{}]
        return str((choices[0].get("message") or {}).get("content", "")).strip()

    def _call_anthropic(
        self,
        model: str,
        system_prompt: str,
        user_prompt: str,
        max_output_tokens: int,
    ) -> str:
        # Note: Anthropic API 2026-10-21 removed temperature/top_p/top_k sampling params.
        headers = {
            "Content-Type": "application/json",
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
        }
        payload: dict[str, Any] = {
            "model": model,
            "max_tokens": max(512, min(8192, int(max_output_tokens))),
            "system": system_prompt,
            "messages": [{"role": "user", "content": user_prompt}],
        }
        data = self._post_json(f"{self.base_url}/messages", headers=headers, payload=payload)
        blocks = data.get("content") or []
        out = "".join(
            str(b.get("text", ""))
            for b in blocks
            if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str)
        ).strip()
        if not out:
            raise RuntimeError(f"Anthropic ({model}) returned empty content.")
        return out

    def _call_openrouter(
        self,
        model: str,
        system_prompt: str,
        user_prompt: str,
        max_output_tokens: int,
    ) -> str:
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
            "HTTP-Referer": "https://kaichixx.github.io/donchian-20-10-bot/",
            "X-Title": "T Core 7-Agent Council",
        }
        payload: dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "response_format": {"type": "json_object"},
            "max_tokens": max(512, int(max_output_tokens)),
        }
        data = self._post_json(f"{self.base_url}/chat/completions", headers=headers, payload=payload)
        choices = data.get("choices") or [{}]
        return str((choices[0].get("message") or {}).get("content", "")).strip()

    def generate_json(
        self,
        model: str,
        system_prompt: str,
        user_prompt: str,
        max_output_tokens: int = 4096,
    ) -> dict[str, Any]:
        if not self.api_key:
            raise RuntimeError(f"Missing API key for provider '{self.provider}'.")
        if self.provider == "gemini":
            candidates = [model, *(m for m in GEMINI_FALLBACK_MODELS if m != model)]
            last_exc: Exception | None = None
            for idx, cand_model in enumerate(candidates):
                try:
                    if idx > 0:
                        time.sleep(0.4)
                    raw = self._call_gemini(cand_model, system_prompt, user_prompt, max_output_tokens)
                    parsed = extract_json_object(raw)
                    self.last_model_used = cand_model
                    return parsed
                except Exception as exc:
                    last_exc = exc
                    msg = str(exc)
                    fatal_auth = bool(re.search(r"HTTP (401|403)", msg)) or (
                        "HTTP 400" in msg and bool(re.search(r"api[\s_]?key|invalid.*key|permission", msg, flags=re.IGNORECASE))
                    )
                    retryable = bool(
                        re.search(
                            r"HTTP (404|429|503)|empty visible text|empty text|network error|timed out",
                            msg,
                            flags=re.IGNORECASE,
                        )
                    )
                    if fatal_auth or not retryable:
                        raise
            if last_exc is not None:
                raise last_exc
            raise RuntimeError("Gemini request failed with no fallback models available.")

        if self.provider == "openai":
            raw = self._call_openai(model, system_prompt, user_prompt, max_output_tokens)
        elif self.provider == "anthropic":
            raw = self._call_anthropic(model, system_prompt, user_prompt, max_output_tokens)
        else:
            raw = self._call_openrouter(model, system_prompt, user_prompt, max_output_tokens)
        self.last_model_used = model
        return extract_json_object(raw)


def _compute_metrics_from_df(df: pd.DataFrame, *, bars_per_day: int = 1) -> dict[str, Any] | None:
    if df is None or df.empty:
        return None
    if isinstance(df.columns, pd.MultiIndex):
        df = df.droplevel(-1, axis=1)
    needed = {"Open", "High", "Low", "Close", "Volume"}
    if not needed.issubset(set(df.columns)):
        return None
    clean = df[["Open", "High", "Low", "Close", "Volume"]].dropna()
    if len(clean) < 25:
        return None

    close = clean["Close"].astype(float)
    high = clean["High"].astype(float)
    low = clean["Low"].astype(float)
    vol = clean["Volume"].astype(float)

    last_close = float(close.iloc[-1])
    if last_close <= 0 or not math.isfinite(last_close):
        return None

    prev_close = close.shift(1)
    tr = pd.concat(
        [(high - low), (high - prev_close).abs(), (low - prev_close).abs()],
        axis=1,
    ).max(axis=1)
    atr14 = float(tr.ewm(alpha=1.0 / 14.0, adjust=False).mean().iloc[-1])
    if not math.isfinite(atr14) or atr14 <= 0:
        atr14 = last_close * 0.02

    delta = close.diff()
    gain = delta.clip(lower=0.0).ewm(alpha=0.5, adjust=False).mean()
    loss = (-delta).clip(lower=0.0).ewm(alpha=0.5, adjust=False).mean()
    rs = gain / loss.replace(0.0, np.nan)
    rsi_series = 100.0 - (100.0 / (1.0 + rs))
    rsi2 = float(rsi_series.iloc[-1]) if pd.notna(rsi_series.iloc[-1]) else 50.0

    day_rng = float(high.iloc[-1] - low.iloc[-1])
    ibs = float((last_close - float(low.iloc[-1])) / day_rng) if day_rng > 1e-9 else 0.5

    vol_sma20 = float(vol.tail(20).mean()) if len(vol) >= 20 else 0.0
    rvol = float(vol.iloc[-1] / vol_sma20) if vol_sma20 > 1e-9 else 1.0

    sma200_val = float(close.tail(200).mean()) if len(close) >= 50 else last_close
    ema50_val = float(close.ewm(span=50, adjust=False).mean().iloc[-1])

    def _ret(n_bars: int) -> float:
        if len(close) <= n_bars:
            return 0.0
        base = float(close.iloc[-1 - n_bars])
        return round(((last_close - base) / base) * 100.0, 2) if base > 0 else 0.0

    return {
        "close": round(last_close, 4),
        "ret_1d_pct": _ret(bars_per_day),
        "ret_5d_pct": _ret(5 * bars_per_day),
        "ret_20d_pct": _ret(20 * bars_per_day),
        "atr14": round(atr14, 4),
        "atr_pct": round((atr14 / last_close) * 100.0, 2),
        "rsi2": round(rsi2, 1),
        "ibs": round(max(0.0, min(1.0, ibs)), 2),
        "rvol": round(rvol, 2),
        "above_sma200": bool(last_close >= sma200_val),
        "above_ema50": bool(last_close >= ema50_val),
    }


def _load_json_if_exists(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def collect_council_market_packet(
    asset_scope: str = "both",
    market_open: bool = True,
    data_dir: Path | None = None,
) -> dict[str, Any]:
    """Gather OHLCV technical metrics, macro briefing, and quant highlights for the 7 agents."""
    scope = str(asset_scope or "both").strip().lower()
    if scope not in ("both", "stocks", "crypto"):
        scope = "both"

    base_dir = Path(data_dir) if data_dir is not None else common.DOCS_DATA_DIR
    instruments: dict[str, dict[str, Any]] = {}
    allowed_symbols: list[str] = []

    if scope in ("both", "stocks"):
        for sym in STOCK_UNIVERSE:
            try:
                df = yf.download(sym, period="1y", interval="1d", progress=False, auto_adjust=True)
                metrics = _compute_metrics_from_df(df, bars_per_day=1)
                if metrics:
                    tradable = bool(market_open)
                    instruments[sym] = {
                        "symbol": sym,
                        "asset_class": "stock",
                        "tradable_now": tradable,
                        **metrics,
                    }
                    if tradable:
                        allowed_symbols.append(sym)
            except Exception as exc:  # noqa: BLE001
                print(f"[COUNCIL] Stock data warning ({sym}): {exc}")

    if scope in ("both", "crypto"):
        for alpaca_sym, yf_sym in CRYPTO_UNIVERSE:
            try:
                df = yf.download(yf_sym, period="35d", interval="1h", progress=False, auto_adjust=True)
                metrics = _compute_metrics_from_df(df, bars_per_day=24)
                if metrics:
                    instruments[alpaca_sym] = {
                        "symbol": alpaca_sym,
                        "asset_class": "crypto",
                        "tradable_now": True,
                        **metrics,
                    }
                    allowed_symbols.append(alpaca_sym)
            except Exception as exc:  # noqa: BLE001
                print(f"[COUNCIL] Crypto data warning ({alpaca_sym}): {exc}")

    briefing = _load_json_if_exists(base_dir / "bots" / "briefing.json")
    quant_tel = _load_json_if_exists(base_dir / "quant_telemetry.json")

    headlines = [
        str(h.get("title", ""))[:120]
        for h in (briefing.get("headlines") or [])[:8]
        if isinstance(h, dict) and h.get("title")
    ]
    macro_briefing = {
        "updated_at": briefing.get("updated_at"),
        "vix": briefing.get("vix"),
        "breadth": briefing.get("breadth"),
        "headlines": headlines,
    }

    ranked = (quant_tel.get("ranked_candidates") or [])[:6]
    quant_highlights = {
        "gmm_regime": quant_tel.get("gmm_regime"),
        "top_ranked": [
            {
                "symbol": r.get("symbol"),
                "bot": r.get("bot"),
                "direction": r.get("direction"),
                "p_kalman": r.get("p_kalman"),
                "turnover_score_bps_h": r.get("turnover_score_bps_h"),
            }
            for r in ranked
            if isinstance(r, dict)
        ],
    }

    return {
        "generated_at": common.utc_now_iso(),
        "market_open": bool(market_open),
        "asset_scope": scope,
        "instruments": instruments,
        "allowed_symbols": allowed_symbols,
        "macro_briefing": macro_briefing,
        "quant_highlights": quant_highlights,
    }


def _summarize_portfolio_for_llm(
    account: dict[str, Any],
    positions: list[dict[str, Any]],
) -> dict[str, Any]:
    """Build a compact ratio-only portfolio snapshot (never sends account numbers or secret keys)."""
    eq = common._safe_float(account.get("equity"), 0.0)
    last_eq = common._safe_float(account.get("last_equity"), eq)
    day_pct = round(((eq - last_eq) / last_eq) * 100.0, 2) if last_eq > 0 else 0.0
    held = []
    for p in positions:
        mv = abs(common._safe_float(p.get("market_value"), 0.0))
        weight_pct = round((mv / eq) * 100.0, 1) if eq > 0 else 0.0
        held.append(
            {
                "symbol": str(p.get("symbol", "")).upper(),
                "side": str(p.get("side", "long")).lower(),
                "weight_pct": weight_pct,
                "unrealized_pct": round(common._safe_float(p.get("unrealized_plpc"), 0.0) * 100.0, 2),
            }
        )
    return {
        "day_pnl_pct": day_pct,
        "open_positions_count": len(held),
        "held_positions": held,
    }


def _sanitize_proposal(item: Any, agent_id: str) -> dict[str, Any] | None:
    if not isinstance(item, dict):
        return None
    symbol = str(item.get("symbol", "")).strip().upper()
    if not symbol:
        return None
    side = str(item.get("side", "buy")).strip().lower()
    if side not in ("buy", "short"):
        side = "buy"
    conf = common._safe_float(item.get("confidence_pct"), 55.0)
    conf = max(0.0, min(100.0, round(conf, 1)))
    stop_mult = max(1.0, min(3.5, common._safe_float(item.get("stop_atr_mult"), 2.0)))
    tp_mult = max(1.5, min(5.0, common._safe_float(item.get("tp_atr_mult"), 3.5)))
    return {
        "agent_id": agent_id,
        "symbol": symbol,
        "side": side,
        "conviction": str(item.get("conviction", "MEDIUM")).upper()[:12],
        "confidence_pct": conf,
        "stop_atr_mult": round(stop_mult, 2),
        "tp_atr_mult": round(tp_mult, 2),
        "thesis": str(item.get("thesis", "")).strip()[:240],
        "risk_note": str(item.get("risk_note", "")).strip()[:180],
    }


def run_council_debate(
    llm_client: FrontierLLMClient,
    market_packet: dict[str, Any],
    portfolio_summary: dict[str, Any],
    *,
    research_model: str = DEFAULT_RESEARCH_MODEL,
    agent_model: str = DEFAULT_AGENT_MODEL,
    judge_model: str = DEFAULT_JUDGE_MODEL,
) -> dict[str, Any]:
    """Execute the 3-stage 7-agent debate: Research -> 5 Parallel Proposers -> Chief Risk Judge."""
    allowed = list(market_packet.get("allowed_symbols") or [])
    compact_market = {
        "market_open": market_packet.get("market_open"),
        "asset_scope": market_packet.get("asset_scope"),
        "allowed_symbols": allowed,
        "macro_briefing": market_packet.get("macro_briefing"),
        "quant_highlights": market_packet.get("quant_highlights"),
        "instruments": market_packet.get("instruments"),
    }
    market_json = json.dumps(compact_market, separators=(",", ":"))
    port_json = json.dumps(portfolio_summary, separators=(",", ":"))

    # Stage 1: Market Research Agent
    research_sys = (
        "You are the Lead Market Research Agent for an institutional multi-agent trading council. "
        "Synthesize macro regime, volatility, breadth, headlines, and technical structure into a crisp JSON brief. "
        "Return ONLY valid JSON with keys: "
        '{"regime": "RISK_ON|NEUTRAL|RISK_OFF|CRISIS", "summary": "...", "key_themes": ["..."], '
        '"top_opportunities": ["SYM"], "key_risks": ["..."], "crypto_outlook": "...", "equity_outlook": "..."}.'
    )
    research_user = f"MARKET DATA:\n{market_json}\n\nCURRENT COUNCIL PORTFOLIO:\n{port_json}"
    pace_free_tier = isinstance(llm_client, FrontierLLMClient) and llm_client.provider == "gemini"
    t0 = time.monotonic()
    print(f"[COUNCIL] Stage 1 · Research ({research_model}) starting...", flush=True)
    try:
        raw_brief = llm_client.generate_json(research_model, research_sys, research_user, max_output_tokens=2048)
        used_r = getattr(llm_client, "last_model_used", None) or research_model
        research_brief = {
            "model": used_r,
            "status": "ok",
            "regime": str(raw_brief.get("regime", "NEUTRAL")).upper()[:24],
            "summary": str(raw_brief.get("summary", "")).strip()[:500],
            "key_themes": [str(x)[:120] for x in (raw_brief.get("key_themes") or [])[:5]],
            "top_opportunities": [str(x).upper()[:12] for x in (raw_brief.get("top_opportunities") or [])[:5]],
            "key_risks": [str(x)[:120] for x in (raw_brief.get("key_risks") or [])[:5]],
            "crypto_outlook": str(raw_brief.get("crypto_outlook", "")).strip()[:220],
            "equity_outlook": str(raw_brief.get("equity_outlook", "")).strip()[:220],
        }
        print(f"[COUNCIL] Stage 1 · Research done in {time.monotonic() - t0:.1f}s ({used_r}, regime={research_brief['regime']})", flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"[COUNCIL] Stage 1 · Research error in {time.monotonic() - t0:.1f}s: {str(exc)[:140]}", flush=True)
        research_brief = {
            "model": research_model,
            "status": "error",
            "regime": "UNKNOWN",
            "summary": f"Research agent error: {str(exc)[:240]}",
            "key_themes": [],
            "top_opportunities": [],
            "key_risks": ["Research stage failed; Judge must apply extra caution."],
            "crypto_outlook": "",
            "equity_outlook": "",
        }

    brief_json = json.dumps(research_brief, separators=(",", ":"))

    # Stage 2: 5 Trade-Suggestion Agents (paced for Gemini Free Tier RPM caps)
    def _run_proposer(spec_idx: tuple[int, dict[str, str]]) -> dict[str, Any]:
        idx, spec = spec_idx
        if pace_free_tier and idx > 0:
            time.sleep(1.2)
        ta = time.monotonic()
        sys_prompt = (
            f"You are '{spec['name']}' on a 7-agent trading council. Focus: {spec['focus']} "
            f"Mandate: {spec['mandate']} "
            "Pick symbols STRICTLY from allowed_symbols. If no clean edge exists, return an empty proposals list. "
            "Return ONLY valid JSON: "
            '{"stance": "BULLISH|NEUTRAL|BEARISH|DEFENSIVE", "note": "1 sentence view", '
            '"proposals": [{"symbol": "NVDA", "side": "buy|short", "conviction": "HIGH|MEDIUM|LOW", '
            '"confidence_pct": 68, "stop_atr_mult": 2.0, "tp_atr_mult": 3.5, "thesis": "...", "risk_note": "..."}]}.'
        )
        usr_prompt = (
            f"RESEARCH BRIEF:\n{brief_json}\n\n"
            f"ALLOWED SYMBOLS: {json.dumps(allowed)}\n"
            f"MARKET DATA:\n{market_json}\n\n"
            f"PORTFOLIO:\n{port_json}"
        )
        try:
            res = llm_client.generate_json(agent_model, sys_prompt, usr_prompt, max_output_tokens=2048)
            used_a = getattr(llm_client, "last_model_used", None) or agent_model
            props = []
            for p in (res.get("proposals") or [])[:2]:
                clean_p = _sanitize_proposal(p, spec["id"])
                if clean_p:
                    props.append(clean_p)
            print(f"[COUNCIL] Stage 2 · {spec['id']} done in {time.monotonic() - ta:.1f}s ({used_a}, pitches={len(props)})", flush=True)
            return {
                "id": spec["id"],
                "name": spec["name"],
                "model": used_a,
                "status": "ok",
                "stance": str(res.get("stance", "NEUTRAL")).upper()[:16],
                "note": str(res.get("note", "")).strip()[:220],
                "proposals": props,
            }
        except Exception as exc:  # noqa: BLE001
            print(f"[COUNCIL] Stage 2 · {spec['id']} error in {time.monotonic() - ta:.1f}s: {str(exc)[:140]}", flush=True)
            return {
                "id": spec["id"],
                "name": spec["name"],
                "model": agent_model,
                "status": "error",
                "stance": "ERROR",
                "note": f"Agent failed: {str(exc)[:180]}",
                "proposals": [],
            }

    agent_results_by_id: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=2 if pace_free_tier else 5) as pool:
        futs = {pool.submit(_run_proposer, (idx, spec)): spec["id"] for idx, spec in enumerate(PROPOSER_AGENTS)}
        for fut in as_completed(futs):
            aid = futs[fut]
            agent_results_by_id[aid] = fut.result()

    agent_reports = [agent_results_by_id[spec["id"]] for spec in PROPOSER_AGENTS]
    all_proposals = [p for r in agent_reports for p in r.get("proposals", [])]

    # Stage 3: Chief Risk Judge Agent
    judge_sys = (
        "You are the Chief Risk Judge of a 7-agent AI trading council. "
        "Critically evaluate every proposal against the Research Brief, market risk, crowding, and existing holdings. "
        "You may APPROVE at most 3 highest-edge, non-overlapping trades from allowed_symbols, and REJECT weak or correlated trades. "
        "Never approve crypto shorts or symbols outside allowed_symbols. "
        "Return ONLY valid JSON: "
        '{"portfolio_stance": "RISK_ON|SELECTIVE|DEFENSIVE|HOLD_CASH", "verdict_summary": "...", '
        '"decisions": [{"symbol": "BTC/USD", "side": "buy|short", "verdict": "APPROVE|REJECT", '
        '"confidence_pct": 72, "stop_atr_mult": 2.0, "tp_atr_mult": 3.5, "rationale": "...", "proposed_by": ["agent_id"]}]}.'
    )
    judge_usr = (
        f"RESEARCH BRIEF:\n{brief_json}\n\n"
        f"ALLOWED SYMBOLS: {json.dumps(allowed)}\n"
        f"FIVE AGENT PITCHES:\n{json.dumps(agent_reports, separators=(',', ':'))}\n\n"
        f"PORTFOLIO:\n{port_json}"
    )

    if not all_proposals:
        judge_verdict = {
            "model": judge_model,
            "status": "ok",
            "portfolio_stance": "HOLD_CASH",
            "verdict_summary": "All 5 trade-suggestion agents passed with zero proposals; holding cash.",
            "decisions": [],
        }
        print("[COUNCIL] Stage 3 · Judge skipped (0 proposals -> HOLD_CASH)", flush=True)
    else:
        if pace_free_tier:
            time.sleep(1.2)
        tj = time.monotonic()
        print(f"[COUNCIL] Stage 3 · Judge ({judge_model}) evaluating {len(all_proposals)} proposal(s)...", flush=True)
        try:
            raw_j = llm_client.generate_json(judge_model, judge_sys, judge_usr, max_output_tokens=3072)
            used_j = getattr(llm_client, "last_model_used", None) or judge_model
            decisions: list[dict[str, Any]] = []
            for d in (raw_j.get("decisions") or [])[:10]:
                if not isinstance(d, dict):
                    continue
                sym = str(d.get("symbol", "")).strip().upper()
                if not sym:
                    continue
                verdict = str(d.get("verdict", "REJECT")).strip().upper()
                if verdict not in ("APPROVE", "REJECT"):
                    verdict = "REJECT"
                side = str(d.get("side", "buy")).strip().lower()
                if side not in ("buy", "short"):
                    side = "buy"
                decisions.append(
                    {
                        "symbol": sym,
                        "side": side,
                        "verdict": verdict,
                        "confidence_pct": round(max(0.0, min(100.0, common._safe_float(d.get("confidence_pct"), 50.0))), 1),
                        "stop_atr_mult": round(max(1.0, min(3.5, common._safe_float(d.get("stop_atr_mult"), 2.0))), 2),
                        "tp_atr_mult": round(max(1.5, min(5.0, common._safe_float(d.get("tp_atr_mult"), 3.5))), 2),
                        "rationale": str(d.get("rationale", "")).strip()[:280],
                        "proposed_by": [str(a)[:32] for a in (d.get("proposed_by") or [])[:5]],
                    }
                )
            judge_verdict = {
                "model": used_j,
                "status": "ok",
                "portfolio_stance": str(raw_j.get("portfolio_stance", "SELECTIVE")).upper()[:20],
                "verdict_summary": str(raw_j.get("verdict_summary", "")).strip()[:400],
                "decisions": decisions,
            }
            print(f"[COUNCIL] Stage 3 · Judge done in {time.monotonic() - tj:.1f}s ({used_j}, stance={judge_verdict['portfolio_stance']})", flush=True)
        except Exception as exc:  # noqa: BLE001
            judge_verdict = {
                "model": judge_model,
                "status": "error",
                "portfolio_stance": "HOLD_CASH",
                "verdict_summary": f"Judge agent error: {str(exc)[:240]}. No trades executed.",
                "decisions": [],
            }

    return {
        "research_brief": research_brief,
        "agent_reports": agent_reports,
        "judge_verdict": judge_verdict,
    }


def execute_council_decisions(
    alpaca: Any,
    decisions: list[dict[str, Any]],
    market_packet: dict[str, Any],
    account: dict[str, Any],
    positions: list[dict[str, Any]],
    open_orders: list[dict[str, Any]],
    *,
    dry_run: bool = False,
    risk_pct: float = 1.0,
    max_slot_pct: float = 0.20,
    max_new_trades: int = 3,
) -> list[dict[str, Any]]:
    """Apply deterministic risk guardrails & ATR sizing, then execute APPROVED verdicts."""
    guardrails = common.check_entry_guardrails(
        account,
        positions,
        BOT_ID,
        open_orders=open_orders,
    )
    allowed_norm = {
        common.normalize_symbol_key(s): s for s in (market_packet.get("allowed_symbols") or [])
    }
    instruments = market_packet.get("instruments") or {}
    held_keys = {common.normalize_symbol_key(str(p.get("symbol", ""))) for p in positions}
    blacklist = set(guardrails.get("blacklist") or set())
    equity_val = common._safe_float(account.get("equity"), 0.0)
    bp_val = common._safe_float(account.get("buying_power"), equity_val)
    dd_scale = common._safe_float(guardrails.get("drawdown_scale"), 1.0)

    results: list[dict[str, Any]] = []
    seen_approved: set[str] = set()
    executed_count = 0

    for d in decisions:
        raw_sym = str(d.get("symbol", "")).strip().upper()
        side = str(d.get("side", "buy")).strip().lower()
        verdict = str(d.get("verdict", "REJECT")).strip().upper()
        sym_key = common.normalize_symbol_key(raw_sym)

        rec: dict[str, Any] = {
            "symbol": raw_sym,
            "side": side,
            "verdict": verdict,
            "execution_status": "REJECTED_BY_JUDGE",
            "note": str(d.get("rationale", ""))[:200],
            "planned_notional_pct": 0.0,
        }

        if verdict != "APPROVE":
            results.append(rec)
            continue

        if not guardrails.get("allowed", False):
            rec["execution_status"] = "SKIPPED_GUARDRAIL"
            rec["note"] = str(guardrails.get("reason", "Blocked by guardrail"))
            results.append(rec)
            continue

        if executed_count >= max_new_trades:
            rec["execution_status"] = "SKIPPED_MAX_PER_RUN"
            rec["note"] = f"Per-run cap ({max_new_trades}) reached."
            results.append(rec)
            continue

        if sym_key in seen_approved:
            rec["execution_status"] = "SKIPPED_DUPLICATE"
            rec["note"] = "Duplicate symbol already handled in this cycle."
            results.append(rec)
            continue
        seen_approved.add(sym_key)

        if sym_key not in allowed_norm:
            rec["execution_status"] = "BLOCKED_SYMBOL"
            rec["note"] = "Symbol not in allowed tradable universe for current market session."
            results.append(rec)
            continue

        canonical_sym = allowed_norm[sym_key]
        rec["symbol"] = canonical_sym
        inst = instruments.get(canonical_sym) or {}
        is_crypto = inst.get("asset_class") == "crypto" or "/" in canonical_sym

        if sym_key in blacklist or canonical_sym in blacklist:
            rec["execution_status"] = "BLOCKED_BLACKLIST"
            rec["note"] = "Ticker is blacklisted via TICKER_BLACKLIST."
            results.append(rec)
            continue

        if is_crypto and side == "short":
            rec["execution_status"] = "BLOCKED_CRYPTO_SHORT"
            rec["note"] = "Spot crypto accounts do not permit short sales."
            results.append(rec)
            continue

        if is_crypto and common.is_crypto_trades_held():
            rec["execution_status"] = "BLOCKED_CRYPTO_HOLD"
            rec["note"] = "HOLD_CRYPTO_TRADES is active; holding existing crypto positions and blocking crypto trades."
            results.append(rec)
            continue

        if sym_key in held_keys:
            rec["execution_status"] = "SKIPPED_ALREADY_HELD"
            rec["note"] = "Position already open on COUNCIL account."
            results.append(rec)
            continue

        price = common._safe_float(inst.get("close"), 0.0)
        atr = common._safe_float(inst.get("atr14"), 0.0)
        if price <= 0 or atr <= 0:
            rec["execution_status"] = "SKIPPED_BAD_DATA"
            rec["note"] = "Missing valid price or ATR14."
            results.append(rec)
            continue

        stop_mult = max(1.0, min(3.5, common._safe_float(d.get("stop_atr_mult"), 2.0)))
        tp_mult = max(1.5, min(5.0, common._safe_float(d.get("tp_atr_mult"), 3.5)))
        stop_dist = atr * stop_mult
        risk_usd = equity_val * (max(0.1, risk_pct) / 100.0) * max(0.0, dd_scale)
        if risk_usd <= 0:
            rec["execution_status"] = "SKIPPED_ZERO_RISK"
            rec["note"] = "Drawdown scaling reduced risk budget to 0."
            results.append(rec)
            continue

        qty_by_risk = risk_usd / stop_dist
        slot_cap_usd = equity_val * max(0.02, min(0.50, max_slot_pct))
        bp_cap_usd = max(0.0, bp_val * 0.90)
        notional_cap = min(slot_cap_usd, bp_cap_usd)
        if is_crypto:
            notional_cap = min(notional_cap, MAX_CRYPTO_ORDER_DOLLARS)

        qty_by_cap = notional_cap / price
        raw_qty = min(qty_by_risk, qty_by_cap)
        if is_crypto:
            qty = round(raw_qty, 6)
        else:
            qty = float(math.floor(raw_qty))

        notional = qty * price
        if qty <= 0 or notional < MIN_ORDER_DOLLARS:
            rec["execution_status"] = "SKIPPED_TINY_SIZE"
            rec["note"] = "Calculated order size below minimum threshold."
            results.append(rec)
            continue

        planned_pct = round((notional / equity_val) * 100.0, 2) if equity_val > 0 else 0.0
        rec["planned_notional_pct"] = planned_pct
        rec["stop_atr_mult"] = round(stop_mult, 2)
        rec["tp_atr_mult"] = round(tp_mult, 2)

        if dry_run:
            rec["execution_status"] = "DRY_RUN"
            rec["note"] = f"Validated ATR-sized order (~{planned_pct}% allocation); dry-run skipped submit."
            executed_count += 1
            results.append(rec)
            continue

        alpaca_side = "sell" if side == "short" else "buy"
        tif = "gtc" if is_crypto else "day"
        cid = common.make_client_order_id(BOT_PREFIX, side, canonical_sym)
        try:
            alpaca.submit_order(
                {
                    "symbol": canonical_sym,
                    "side": alpaca_side,
                    "qty": common._format_qty(qty),
                    "type": "market",
                    "time_in_force": tif,
                    "client_order_id": cid,
                }
            )
            if not is_crypto:
                stop_price = round(price + stop_dist, 2) if side == "short" else round(max(0.01, price - stop_dist), 2)
                stop_cid = common.make_client_order_id(BOT_PREFIX, "sl", canonical_sym)
                try:
                    alpaca.submit_order(
                        {
                            "symbol": canonical_sym,
                            "side": "buy" if side == "short" else "sell",
                            "qty": common._format_qty(qty),
                            "type": "stop",
                            "time_in_force": "gtc",
                            "stop_price": str(stop_price),
                            "client_order_id": stop_cid,
                        }
                    )
                except Exception as stop_exc:  # noqa: BLE001
                    rec["note"] = f"Entry sent; stop placement warning: {str(stop_exc)[:120]}"
            rec["execution_status"] = "SUBMITTED"
            rec["client_order_id"] = cid
            executed_count += 1
            held_keys.add(sym_key)
        except Exception as exc:  # noqa: BLE001
            rec["execution_status"] = "ORDER_ERROR"
            rec["note"] = f"Order rejected: {str(exc)[:180]}"

        results.append(rec)

    return results


def _resolve_provider_settings(
    provider_arg: str | None = None,
) -> tuple[str, str, str, str, str]:
    provider = (provider_arg or os.getenv("COUNCIL_PROVIDER", DEFAULT_PROVIDER)).strip().lower()
    if provider not in PROVIDER_DEFAULTS:
        provider = DEFAULT_PROVIDER
    meta = PROVIDER_DEFAULTS[provider]
    research_model = (os.getenv("COUNCIL_RESEARCH_MODEL", "").strip() or meta["research_model"])
    agent_model = (os.getenv("COUNCIL_AGENT_MODEL", "").strip() or meta["agent_model"])
    judge_model = (os.getenv("COUNCIL_JUDGE_MODEL", "").strip() or meta["judge_model"])
    llm_key_env = meta["key_env"]
    return provider, llm_key_env, research_model, agent_model, judge_model


def _build_manifest_entry(status: str, updated_at: str, summary_dict: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": BOT_ID,
        "name": BOT_NAME,
        "type": "agent_council",
        "data_file": "data/bots/council.json",
        "updated_at": updated_at,
        "status": status,
        "summary": summary_dict,
    }


def run_council_cycle(
    *,
    dry_run: bool = False,
    asset_scope: str = "both",
    provider: str | None = None,
    alpaca_client: Any | None = None,
    llm_client: FrontierLLMClient | None = None,
    market_packet: dict[str, Any] | None = None,
    data_dir: Path | None = None,
) -> dict[str, Any]:
    """Run one complete 7-agent AI trading council cycle on the isolated COUNCIL account."""
    now_iso = common.utc_now_iso()
    prov, key_env, research_model, agent_model, judge_model = _resolve_provider_settings(provider)

    council_api_key = os.getenv("ALPACA_API_KEY_COUNCIL", "").strip()
    council_secret = os.getenv("ALPACA_SECRET_KEY_COUNCIL", "").strip()
    llm_key = os.getenv(key_env, "").strip()

    missing: list[str] = []
    if alpaca_client is None and (not council_api_key or not council_secret):
        missing.extend(["ALPACA_API_KEY_COUNCIL", "ALPACA_SECRET_KEY_COUNCIL"])
    if llm_client is None and not llm_key:
        missing.append(key_env)

    roster = [
        {"id": "market_researcher", "name": "Market Research Agent", "role": "research", "model": research_model},
        *[{**a, "role": "proposer", "model": agent_model} for a in PROPOSER_AGENTS],
        {"id": "chief_judge", "name": "Chief Risk Judge", "role": "judge", "model": judge_model},
    ]

    if missing:
        summary = {
            "proposals_count": 0,
            "approved_count": 0,
            "executed_count": 0,
            "regime": "WAITING",
            "portfolio_stance": "AWAITING_KEYS",
        }
        snapshot = {
            "schema_version": common.SCHEMA_VERSION,
            "bot_id": BOT_ID,
            "name": BOT_NAME,
            "type": "agent_council",
            "updated_at": now_iso,
            "status": "awaiting_keys",
            "provider": prov,
            "models": {
                "research": research_model,
                "agents": agent_model,
                "judge": judge_model,
            },
            "missing_secrets": missing,
            "roster": roster,
            "summary": summary,
            "research_brief": None,
            "agent_reports": [],
            "judge_verdict": None,
            "execution_results": [],
        }
        common.write_bot_snapshot(BOT_ID, snapshot, data_dir=data_dir)
        common.update_manifest(_build_manifest_entry("awaiting_keys", now_iso, summary), data_dir=data_dir)
        print(f"[COUNCIL] Awaiting GitHub Secrets: {', '.join(missing)}")
        return snapshot

    alpaca = alpaca_client or common.AlpacaClient(
        api_key=council_api_key,
        secret_key=council_secret,
    )
    llm = llm_client or FrontierLLMClient(provider=prov, api_key=llm_key)

    account = alpaca.get_account()
    positions = alpaca.get_positions()
    open_orders = alpaca.get_orders(status="open")
    try:
        clock = alpaca.get_clock()
        market_open = bool(clock.get("is_open", False))
    except Exception:  # noqa: BLE001
        market_open = False

    packet = market_packet or collect_council_market_packet(
        asset_scope=asset_scope,
        market_open=market_open,
        data_dir=data_dir,
    )
    portfolio_summary = _summarize_portfolio_for_llm(account, positions)

    debate = run_council_debate(
        llm,
        packet,
        portfolio_summary,
        research_model=research_model,
        agent_model=agent_model,
        judge_model=judge_model,
    )

    decisions = list((debate.get("judge_verdict") or {}).get("decisions") or [])
    risk_pct = common.get_env_float("COUNCIL_RISK_PER_TRADE_PCT", 1.0)
    max_slot_pct = common.get_env_float("COUNCIL_MAX_SLOT_PCT", 0.20)
    exec_results = execute_council_decisions(
        alpaca,
        decisions,
        packet,
        account,
        positions,
        open_orders,
        dry_run=dry_run,
        risk_pct=risk_pct,
        max_slot_pct=max_slot_pct,
        max_new_trades=3,
    )

    proposals_count = sum(len(r.get("proposals") or []) for r in debate.get("agent_reports") or [])
    approved_count = sum(1 for d in decisions if d.get("verdict") == "APPROVE")
    submitted_count = sum(1 for r in exec_results if r.get("execution_status") == "SUBMITTED")
    dry_count = sum(1 for r in exec_results if r.get("execution_status") == "DRY_RUN")
    regime = str((debate.get("research_brief") or {}).get("regime", "NEUTRAL"))
    stance = str((debate.get("judge_verdict") or {}).get("portfolio_stance", "SELECTIVE"))

    status = "dry_run" if dry_run else "ok"
    summary = {
        "proposals_count": proposals_count,
        "approved_count": approved_count,
        "executed_count": submitted_count if not dry_run else dry_count,
        "regime": regime,
        "portfolio_stance": stance,
        "market_open": bool(packet.get("market_open", False)),
        "allowed_symbols_count": len(packet.get("allowed_symbols") or []),
    }

    snapshot = {
        "schema_version": common.SCHEMA_VERSION,
        "bot_id": BOT_ID,
        "name": BOT_NAME,
        "type": "agent_council",
        "updated_at": now_iso,
        "status": status,
        "dry_run": bool(dry_run),
        "asset_scope": packet.get("asset_scope", asset_scope),
        "provider": prov,
        "models": {
            "research": research_model,
            "agents": agent_model,
            "judge": judge_model,
        },
        "missing_secrets": [],
        "roster": roster,
        "summary": summary,
        "research_brief": debate.get("research_brief"),
        "agent_reports": debate.get("agent_reports") or [],
        "judge_verdict": debate.get("judge_verdict"),
        "execution_results": exec_results,
    }

    common.write_bot_snapshot(BOT_ID, snapshot, data_dir=data_dir)
    common.update_manifest(_build_manifest_entry(status, now_iso, summary), data_dir=data_dir)

    mode_tag = "DRY-RUN" if dry_run else "LIVE PAPER"
    common.send_notification(
        f"T Core 7-Agent Council ({mode_tag})",
        (
            f"Regime: {regime} | Stance: {stance} | "
            f"Pitches: {proposals_count} | Approved: {approved_count} | "
            f"{'Validated' if dry_run else 'Submitted'}: {summary['executed_count']}"
        ),
    )
    print(f"[COUNCIL] Completed {mode_tag}: {json.dumps(summary)}")
    return snapshot


def main() -> None:
    dry_env = os.getenv("COUNCIL_DRY_RUN", "false").strip().lower() in ("1", "true", "yes", "on")
    scope = os.getenv("COUNCIL_ASSET_SCOPE", "both").strip().lower() or "both"
    run_council_cycle(dry_run=dry_env, asset_scope=scope)


if __name__ == "__main__":
    main()
