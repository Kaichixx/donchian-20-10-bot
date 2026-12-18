/**
 * Zero-DOM AI Copilot & Voice Assistant client (Google Gemini + OpenAI-Compatible).
 * Safely builds read-only live HUD telemetry context, manages BYOK API requests,
 * cleans text for speech synthesis, and renders XSS-safe message threads.
 */

import {
  escapeHtml,
  formatCurrency,
  formatQty,
  formatSignedCurrency,
  formatSignedPercent,
  safeFloat,
} from "./state.js?v=20261218b";

export const AI_PROVIDERS = Object.freeze({
  gemini: Object.freeze({
    id: "gemini",
    label: "Google Gemini (AI Studio)",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-3.8-flash",
    models: Object.freeze([
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash (Fast · Recommended)" },
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite (Ultra-Fast · Low Cost)" },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen (Fast Frontier)" },
      { id: "gemini-4-neon", label: "Gemini 4 Neon (High Intelligence)" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon (Deep Reasoning)" },
      { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite (Legacy Budget)" },
    ]),
  }),
  openai_compat: Object.freeze({
    id: "openai_compat",
    label: "OpenAI / OpenRouter / Custom API",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: Object.freeze([
      { id: "gpt-4o-mini", label: "GPT-4o Mini" },
      { id: "gpt-4.1-mini", label: "GPT-4.1 Mini" },
      { id: "anthropic/claude-sonnet-4", label: "OpenRouter · Claude Sonnet" },
      { id: "google/gemini-2.5-flash", label: "OpenRouter · Gemini Flash" },
    ]),
  }),
});

export const AI_QUICK_PROMPTS = Object.freeze([
  {
    id: "briefing",
    label: "20s Voice Briefing",
    prompt:
      "Give me a crisp 20-second voice briefing of my active account, open P&L, portfolio heat, VIX regime, and top alert.",
  },
  {
    id: "risk_audit",
    label: "Risk & Unstopped Audit",
    prompt:
      "Audit my current positions for concentration, unstopped downside risk, portfolio heat, and Two Sigma GMM regime.",
  },
  {
    id: "top_signals",
    label: "Top Ranked Signals",
    prompt:
      "What are the highest expected-value Capital Turnover candidates right now across Donchian, MeanRev, Crypto, and Turbo?",
  },
  {
    id: "research_proof",
    label: "Research OOS Proof",
    prompt:
      "Summarize the Research Library OOS comparison: which models are READY TO PROMOTE vs SHADOW ONLY right now?",
  },
]);

export class AiApiError extends Error {
  constructor(message, { status = 0, code = "AI_ERROR" } = {}) {
    super(message);
    this.name = "AiApiError";
    this.status = status;
    this.code = code;
  }
}

export function redactAiSecret(text, apiKey) {
  let out = String(text || "");
  const clean = String(apiKey || "").trim();
  if (clean.length >= 6) {
    out = out.split(clean).join("[REDACTED_AI_KEY]");
  }
  return out;
}

function isLocalHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function sanitizeAiBaseUrl(url, fallback = AI_PROVIDERS.gemini.defaultBaseUrl) {
  const raw = String(url || "").trim();
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    const isHttps = parsed.protocol === "https:";
    const isLocalHttp = parsed.protocol === "http:" && isLocalHostname(parsed.hostname);
    if (!isHttps && !isLocalHttp) {
      return fallback;
    }
    return parsed.href.replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

export class AiAssistantClient {
  constructor({
    provider = "gemini",
    apiKey = "",
    model = "",
    baseUrl = "",
    fetchImpl = null,
  } = {}) {
    const normProvider = provider === "openai_compat" ? "openai_compat" : "gemini";
    const meta = AI_PROVIDERS[normProvider];
    this.provider = normProvider;
    this.apiKey = String(apiKey || "").trim();
    this.model = String(model || "").trim() || meta.defaultModel;
    this.baseUrl = sanitizeAiBaseUrl(baseUrl, meta.defaultBaseUrl);
    this.fetchImpl =
      fetchImpl ||
      (typeof globalThis.fetch === "function"
        ? (...args) => globalThis.fetch(...args)
        : null);
  }

  hasKey() {
    if (this.provider === "openai_compat") {
      try {
        const host = new URL(this.baseUrl).hostname;
        if (isLocalHostname(host)) return true;
      } catch {
        // Ignore parse failures
      }
    }
    return Boolean(this.apiKey);
  }

  _requireReady() {
    if (typeof this.fetchImpl !== "function") {
      throw new AiApiError("Fetch API is not available in this environment.", {
        status: 0,
        code: "NO_FETCH",
      });
    }
    if (!this.hasKey()) {
      throw new AiApiError("API key is required. Open Link Gemini / AI to configure your key.", {
        status: 0,
        code: "MISSING_KEY",
      });
    }
  }

  async _fetchJson(url, { method = "GET", headers = {}, body = null } = {}) {
    let resp;
    try {
      resp = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      const msg = redactAiSecret(err?.message || "Network or CORS error", this.apiKey);
      throw new AiApiError(
        `Network/CORS error contacting AI provider: ${msg}`,
        { status: 0, code: "NETWORK_ERROR" }
      );
    }

    const rawText = await resp.text();
    let payload = null;
    try {
      payload = rawText ? JSON.parse(rawText) : null;
    } catch {
      payload = null;
    }

    if (!resp.ok) {
      const rawMsg =
        payload?.error?.message ||
        payload?.message ||
        rawText ||
        `HTTP ${resp.status}`;
      const cleanMsg = redactAiSecret(rawMsg, this.apiKey).slice(0, 260);
      if (resp.status === 401 || resp.status === 403) {
        throw new AiApiError(
          `AI auth failed (${resp.status}): ${cleanMsg}`,
          { status: resp.status, code: "UNAUTHORIZED" }
        );
      }
      if (resp.status === 404) {
        throw new AiApiError(
          `Model or endpoint not found (404): ${cleanMsg}. Click Fetch Models or select Gemini 3.8 Flash.`,
          { status: 404, code: "NOT_FOUND" }
        );
      }
      if (resp.status === 429) {
        throw new AiApiError(
          `Rate limited (429): ${cleanMsg}. Retry shortly or switch to Flash-Lite.`,
          { status: 429, code: "RATE_LIMIT" }
        );
      }
      throw new AiApiError(`AI API error (${resp.status}): ${cleanMsg}`, {
        status: resp.status,
        code: "API_ERROR",
      });
    }
    return payload;
  }

  async listModels() {
    this._requireReady();
    if (this.provider === "gemini") {
      const url = `${this.baseUrl}/models`;
      const data = await this._fetchJson(url, {
        method: "GET",
        headers: {
          "x-goog-api-key": this.apiKey,
        },
      });
      const rawModels = Array.isArray(data?.models) ? data.models : [];
      return rawModels
        .filter(
          (m) =>
            !Array.isArray(m?.supportedGenerationMethods) ||
            m.supportedGenerationMethods.includes("generateContent")
        )
        .map((m) => {
          const cleanId = String(m?.name || "").replace(/^models\//, "");
          return {
            id: cleanId,
            displayName: String(m?.displayName || cleanId),
          };
        })
        .filter((m) => Boolean(m.id));
    }

    const headers = {};
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const data = await this._fetchJson(`${this.baseUrl}/models`, {
      method: "GET",
      headers,
    });
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return list
      .map((m) => {
        const id = String(m?.id || m?.name || "");
        return { id, displayName: String(m?.name || id) };
      })
      .filter((m) => Boolean(m.id));
  }

  async testConnection() {
    const models = await this.listModels();
    return {
      ok: true,
      provider: this.provider,
      modelCount: models.length,
      models,
    };
  }

  async sendMessage({
    messages = [],
    systemPrompt = "",
    audioData = null,
    audioMimeType = "audio/webm",
    temperature = 0.4,
    maxOutputTokens = 700,
  } = {}) {
    this._requireReady();
    const recent = (Array.isArray(messages) ? messages : []).slice(-14);

    if (this.provider === "gemini") {
      const contents = recent.map((m) => ({
        role: m?.role === "assistant" ? "model" : "user",
        parts: [{ text: String(m?.text || "") }],
      }));

      if (audioData) {
        const cleanB64 = String(audioData).replace(/^data:[^;]+;base64,/, "").trim();
        const audioPart = {
          inlineData: {
            mimeType: String(audioMimeType || "audio/webm").split(";")[0] || "audio/webm",
            data: cleanB64,
          },
        };
        if (contents.length > 0 && contents[contents.length - 1].role === "user") {
          contents[contents.length - 1].parts.push(audioPart);
        } else {
          contents.push({
            role: "user",
            parts: [{ text: "Listen to this voice message and answer concisely." }, audioPart],
          });
        }
      }

      if (contents.length === 0) {
        throw new AiApiError("Enter a message or record voice audio first.", {
          status: 400,
          code: "EMPTY_PROMPT",
        });
      }

      const body = {
        contents,
        generationConfig: {
          temperature: safeFloat(temperature, 0.4),
          maxOutputTokens: Math.max(64, Math.min(4096, safeFloat(maxOutputTokens, 700))),
        },
      };
      if (systemPrompt) {
        body.systemInstruction = { parts: [{ text: String(systemPrompt) }] };
      }

      const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`;
      const data = await this._fetchJson(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body,
      });

      const blockReason = data?.promptFeedback?.blockReason;
      if (blockReason && (!Array.isArray(data?.candidates) || !data.candidates.length)) {
        throw new AiApiError(`Gemini blocked request (${blockReason}).`, {
          status: 400,
          code: "BLOCKED",
        });
      }

      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts
        .filter((p) => !p?.thought && typeof p?.text === "string")
        .map((p) => p.text)
        .join("")
        .trim();

      if (!text) {
        throw new AiApiError("Gemini returned an empty response.", {
          status: 200,
          code: "EMPTY_RESPONSE",
        });
      }

      return {
        text,
        model: this.model,
        provider: "gemini",
        usage: data?.usageMetadata || null,
      };
    }

    if (audioData) {
      throw new AiApiError(
        "Raw audio upload is only supported on Google Gemini; use Browser Speech Recognition or switch provider to Gemini.",
        { status: 400, code: "AUDIO_UNSUPPORTED" }
      );
    }

    const mapped = recent.map((m) => ({
      role: m?.role === "assistant" ? "assistant" : "user",
      content: String(m?.text || ""),
    }));
    if (mapped.length === 0) {
      throw new AiApiError("Enter a message first.", {
        status: 400,
        code: "EMPTY_PROMPT",
      });
    }

    const chatMessages = systemPrompt
      ? [{ role: "system", content: String(systemPrompt) }, ...mapped]
      : mapped;

    const headers = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const data = await this._fetchJson(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: {
        model: this.model,
        messages: chatMessages,
        temperature: safeFloat(temperature, 0.4),
        max_tokens: Math.max(64, Math.min(4096, safeFloat(maxOutputTokens, 700))),
      },
    });

    const content = data?.choices?.[0]?.message?.content;
    const text = Array.isArray(content)
      ? content.map((c) => (typeof c === "string" ? c : c?.text || "")).join("").trim()
      : String(content || "").trim();

    if (!text) {
      throw new AiApiError("AI provider returned an empty response.", {
        status: 200,
        code: "EMPTY_RESPONSE",
      });
    }

    return {
      text,
      model: this.model,
      provider: "openai_compat",
      usage: data?.usage || null,
    };
  }
}

export function buildHudContextSummary({
  mode = "demo",
  activeAccount = "main",
  account = null,
  attributedPositions = [],
  orders = [],
  riskConfig = {},
  circuitBreaker = null,
  portfolioHeat = null,
  publicData = {},
} = {}) {
  const acctLabel = `${String(mode || "demo").toUpperCase()} · ${String(activeAccount || "main").toUpperCase()}`;
  const eq = safeFloat(account?.equity, 0);
  const lastEq = safeFloat(account?.last_equity ?? eq, eq);
  const dayPnl = eq - lastEq;
  const dayPct = lastEq > 0 ? (dayPnl / lastEq) * 100 : 0;
  const bp = safeFloat(account?.buying_power, 0);
  const cash = safeFloat(account?.cash, 0);

  const lines = [
    `ACCOUNT (${acctLabel}): Equity=${formatCurrency(eq)}, DayPnL=${formatSignedCurrency(dayPnl)} (${formatSignedPercent(dayPct)}), BuyingPower=${formatCurrency(bp)}, Cash=${formatCurrency(cash)}, OpenPositions=${attributedPositions.length}`,
  ];

  const pausedList = Object.entries(riskConfig?.pausedBots || {})
    .filter(([, isPaused]) => Boolean(isPaused))
    .map(([k]) => k);
  lines.push(
    `RISK CONFIG: Preset=${riskConfig?.label || riskConfig?.preset || "FULL FORCE"} (${safeFloat(riskConfig?.leverage, 3)}x), Slot=${safeFloat(riskConfig?.slotPct, 35)}%, RiskPerTrade=${safeFloat(riskConfig?.riskPerTradePct, 1)}%, ATR_SL=${safeFloat(riskConfig?.atrStop, 1)}x, MaxDailyDD=${safeFloat(riskConfig?.maxDailyLossPct, 0)}%, MaxHeat=${safeFloat(riskConfig?.maxPortfolioHeatPct, 6)}%, Paused=[${pausedList.join(", ") || "none"}], Blacklist=[${riskConfig?.blacklist || "none"}]`
  );

  if (portfolioHeat) {
    lines.push(
      `LIVE HEAT: OpenRisk=${safeFloat(portfolioHeat.heatPct, 0).toFixed(2)}% (${formatCurrency(portfolioHeat.totalRiskUsd, 0)}), WhatIfAllStopsHit=-${formatCurrency(portfolioHeat.whatIfAllStopsHitUsd, 0)} (-${safeFloat(portfolioHeat.whatIfAllStopsHitPct, 0).toFixed(2)}%), Stopped=${portfolioHeat.stoppedCount || 0}, Unstopped=${portfolioHeat.unstoppedCount || 0}`
    );
  }

  if (circuitBreaker?.tripped) {
    lines.push(`ALERT: ${circuitBreaker.message}`);
  }

  if (attributedPositions.length > 0) {
    const posLines = attributedPositions.slice(0, 12).map((p) => {
      const bots = (p.bots || []).join("+") || "manual";
      const slStr = p.stopPrice ? `SL ${formatCurrency(p.stopPrice)}` : "NO_SL";
      const tpStr = p.tpPrice ? `TP ${formatCurrency(p.tpPrice)}` : "NO_TP";
      return `  - ${p.symbol} (${String(p.side || "long").toUpperCase()} ${formatQty(p.qty)} @ ${formatCurrency(p.avgEntryPrice)} -> ${formatCurrency(p.currentPrice)} | UnrPnL ${formatSignedCurrency(p.unrealizedPl)} ${formatSignedPercent(p.unrealizedPlpc * 100)} | ${slStr}, ${tpStr} | [${bots}])`;
    });
    lines.push("POSITIONS:\n" + posLines.join("\n"));
  } else {
    lines.push("POSITIONS: None open.");
  }

  const openOrders = (Array.isArray(orders) ? orders : []).filter((o) =>
    ["new", "accepted", "pending_new", "partially_filled", "held", "stopped"].includes(
      String(o?.status || "").toLowerCase()
    )
  );
  if (openOrders.length > 0) {
    const ordLines = openOrders.slice(0, 8).map((o) => {
      const px = o.stop_price || o.limit_price || "MKT";
      return `  - ${o.symbol} ${String(o.side || "").toUpperCase()} ${o.qty || "?"} (${o.type || "mkt"} @ ${px}, ${o.status})`;
    });
    lines.push("OPEN ORDERS:\n" + ordLines.join("\n"));
  }

  const brief = publicData?.briefing;
  if (brief) {
    const vix = brief?.vix?.close ? `${safeFloat(brief.vix.close).toFixed(2)} (${brief.regime || "—"})` : brief.regime || "—";
    const headlines = (brief.news || [])
      .slice(0, 4)
      .map((n) => n?.title)
      .filter(Boolean)
      .join(" | ");
    lines.push(`BRIEFING: VIX=${vix}, Date=${brief.date || "—"}, Headlines=${headlines || "n/a"}`);
  }

  const ranked = publicData?.quant_telemetry?.ranked_candidates;
  if (Array.isArray(ranked) && ranked.length > 0) {
    const top6 = ranked.slice(0, 6).map(
      (c) =>
        `  - ${c.symbol} [${c.bot || "?"} ${c.side || c.signal || "BUY"}] p_kalman=${safeFloat(c.p_kalman, 0.5).toFixed(2)} EV=${safeFloat(c.score_bps_per_hr, 0).toFixed(1)}bps/hr`
    );
    lines.push("TOP RANKED ENTRIES:\n" + top6.join("\n"));
  }

  const ev = publicData?.evidence;
  const lab = ev?.research_lab;
  if (lab) {
    const sbs = (lab.side_by_side || [])
      .map((r) => `${r.domain}: ${r.research_name} SR=${safeFloat(r.research_sharpe, 0).toFixed(2)} vs Base=${safeFloat(r.baseline_sharpe, 0).toFixed(2)} (${r.verdict})`)
      .join(" | ");
    const gmm = lab.gmm_regime || {};
    const pboDon = lab.overfitting_pbo?.donchian?.pbo_pct;
    const pboMr = lab.overfitting_pbo?.mean_reversion?.pbo_pct;
    lines.push(
      `RESEARCH LIBRARY OOS: GMM_Regime=${gmm.current_regime || "—"} (${safeFloat(gmm.current_risk_scale, 1).toFixed(2)}x), CSCV_PBO=[Don:${safeFloat(pboDon, 0).toFixed(1)}%, MR:${safeFloat(pboMr, 0).toFixed(1)}%], PlattBrier=${safeFloat(ev?.calibration?.platt_brier, 0).toFixed(4)}, MetaBrier=${safeFloat(ev?.calibration?.meta_brier, 0).toFixed(4)} | ${sbs}`
    );
  }

  return lines.join("\n");
}

export function buildSystemInstruction(
  contextSummary = "",
  {
    voiceMode = false,
    language = "auto",
    controlUnlocked = false,
    includeLiveContext = true,
  } = {}
) {
  const langRule =
    language === "tr-TR"
      ? "Respond in natural Turkish (Türkçe)."
      : language === "en-US"
      ? "Respond in concise English."
      : "Respond in the exact language the user uses (English or Turkish).";

  const styleRule = voiceMode
    ? "VOICE OUTPUT MODE: Keep answers to 2-4 crisp spoken sentences. Avoid markdown bullets, tables, asterisks, or raw symbols so text-to-speech sounds natural."
    : "TEXT MODE: Be sharp, quantitative, and structured without filler.";

  const safetyRule = `You are Jarvis, the AI Quant Copilot inside T Core Quant HUD (${controlUnlocked ? "Control Mode UNLOCKED" : "Read-Only telemetry mode"} — paper trading research interface). You cannot execute orders directly. If the user explicitly asks to prepare or stage a specific trade, you may append at most ONE tag at the very end in exact format [TICKET symbol=NVDA side=buy] (valid sides: buy, sell, short) so the user can pre-fill the Manual Order Ticket for confirmation.`;

  const parts = [safetyRule, langRule, styleRule];
  if (includeLiveContext && contextSummary) {
    parts.push("LIVE PORTFOLIO & RESEARCH TELEMETRY SNAPSHOT:\n" + contextSummary);
  } else {
    parts.push("Live portfolio context is paused by user toggle; answer general quant/trading questions concisely.");
  }
  return parts.join("\n\n");
}

export function prepareTextForSpeech(text = "") {
  return String(text || "")
    .replace(/\[TICKET\s+[^\]]+\]/gi, " ")
    .replace(/```[\s\S]*?```/g, " code block omitted ")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/[`*_#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectSpeechLang(text = "", preferredLang = "auto") {
  if (preferredLang === "tr-TR" || preferredLang === "en-US") {
    return preferredLang;
  }
  const s = String(text || "");
  if (/[ğüşöçıİĞÜŞÖÇ]/.test(s)) return "tr-TR";
  if (
    /\b(merhaba|nasil|hesap|pozisyon|zarar|bugun|nedir|ozet|alim|satim|kapat|islem|piyasa|selam|turkce|portfoy|bakiye)\b/i.test(
      s
    )
  ) {
    return "tr-TR";
  }
  return "en-US";
}

export function extractSuggestedTicketAction(text = "") {
  const m = String(text || "").match(
    /\[TICKET\s+symbol\s*=\s*([A-Za-z0-9/.-]{1,12})\s+side\s*=\s*(buy|sell|short)\]/i
  );
  if (!m) return null;
  return {
    symbol: m[1].toUpperCase(),
    side: m[2].toLowerCase(),
  };
}

export function renderAiMessagesHtml(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) {
    return `<div class="empty-state">Tap <strong>🎙 Tap to Talk</strong> or type below. Ask Jarvis about your equity, open risk, signals, or OOS Research Library verdicts.</div>`;
  }

  return list
    .map((m, idx) => {
      const role = m?.role === "user" ? "user" : "assistant";
      const rawText = String(m?.text || "");
      const ticket = role === "assistant" ? extractSuggestedTicketAction(rawText) : null;
      const cleanBody = rawText.replace(/\[TICKET\s+[^\]]+\]/gi, "").trim();
      const escapedBody = escapeHtml(cleanBody).replace(/\n/g, "<br>");
      const ts = escapeHtml(m?.tsLabel || "");
      const modelTag =
        role === "assistant" && m?.model ? `<span class="ai-msg-model mono">${escapeHtml(m.model)}</span>` : "";

      const actionsHtml =
        role === "assistant"
          ? `
            <div class="ai-msg-actions">
              <button type="button" class="btn btn-xs" data-action="ai-speak-msg" data-msg-idx="${idx}">🔊 Speak</button>
              ${
                ticket
                  ? `<button type="button" class="btn btn-xs btn-primary" data-action="ai-load-ticket" data-symbol="${escapeHtml(ticket.symbol)}" data-side="${escapeHtml(ticket.side)}">⚡ Pre-fill ${escapeHtml(ticket.side.toUpperCase())} ${escapeHtml(ticket.symbol)}</button>`
                  : ""
              }
            </div>
          `
          : "";

      return `
        <article class="ai-msg ai-msg-${role}">
          <div class="ai-msg-head">
            <span class="ai-msg-role mono">${role === "user" ? "YOU" : "JARVIS · AI"}</span>
            <div class="controls-bar" style="gap:6px;">
              ${modelTag}
              ${ts ? `<span class="mono muted" style="font-size:0.7rem;">${ts}</span>` : ""}
            </div>
          </div>
          <div class="ai-msg-body">${escapedBody}</div>
          ${actionsHtml}
        </article>
      `;
    })
    .join("");
}
