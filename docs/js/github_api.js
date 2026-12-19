/**
 * Direct browser GitHub REST API client for Bot Heartbeats,
 * Actions Repository Variables Sync, and workflow_dispatch Bot Triggers.
 * Zero DOM dependency so Node.js tests can verify with mocked fetch.
 */

export const DEFAULT_GH_OWNER = "Kaichixx";
export const DEFAULT_GH_REPO = "donchian-20-10-bot";

export const WORKFLOW_FILES = Object.freeze({
  daily_trade: "daily_trade.yml",
  crypto_turnover: "crypto_turnover.yml",
  turbo_margin: "turbo_margin.yml",
  agent_council: "agent_council.yml",
});

export class GitHubApiError extends Error {
  constructor(message, { status = 0, code = "GH_ERROR" } = {}) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.code = code;
  }
}

function redactToken(text, token) {
  let out = String(text || "");
  if (token && token.length >= 6) {
    out = out.split(token).join("[REDACTED_PAT]");
  }
  return out;
}

export class GitHubActionsClient {
  constructor({
    token = "",
    owner = DEFAULT_GH_OWNER,
    repo = DEFAULT_GH_REPO,
    baseUrl = "https://api.github.com",
    fetchImpl = null,
  } = {}) {
    this.token = String(token || "").trim();
    this.owner = String(owner || DEFAULT_GH_OWNER).trim();
    this.repo = String(repo || DEFAULT_GH_REPO).trim();
    this.baseUrl = String(baseUrl || "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl =
      fetchImpl ||
      (typeof globalThis.fetch === "function"
        ? (...args) => globalThis.fetch(...args)
        : null);
  }

  hasToken() {
    return Boolean(this.token);
  }

  _buildHeaders({ requireAuth = true, hasBody = false } = {}) {
    if (requireAuth && !this.hasToken()) {
      throw new GitHubApiError(
        "GitHub Personal Access Token is required for this action.",
        { status: 0, code: "MISSING_PAT" }
      );
    }
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.hasToken()) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  async _request(method, path, { params = null, body = null, requireAuth = true } = {}) {
    if (typeof this.fetchImpl !== "function") {
      throw new GitHubApiError("Fetch API is not available.", {
        status: 0,
        code: "NO_FETCH",
      });
    }

    const url = new URL(`${this.baseUrl}${path}`);
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const hasBody = body !== null && body !== undefined;
    const init = {
      method,
      headers: this._buildHeaders({ requireAuth, hasBody }),
    };
    if (hasBody) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }

    let response;
    try {
      response = await this.fetchImpl(url.toString(), init);
    } catch (err) {
      throw new GitHubApiError(
        `Network error contacting GitHub API: ${redactToken(err?.message || "Unknown error", this.token)}`,
        { status: 0, code: "NETWORK_ERROR" }
      );
    }

    if (response.status === 401 || response.status === 403) {
      const hint =
        response.status === 401
          ? "GitHub PAT rejected (401). Verify token is valid and not expired."
          : "GitHub API forbidden (403). Ensure PAT has Actions + Variables read/write permissions (or public rate limit reached).";
      throw new GitHubApiError(hint, { status: response.status, code: "AUTH_ERROR" });
    }

    if (response.status === 204 || response.status === 201) {
      const txt = typeof response.text === "function" ? await response.text() : "";
      if (!txt) return null;
      try {
        return JSON.parse(txt);
      } catch {
        return null;
      }
    }

    const text = typeof response.text === "function" ? await response.text() : "";
    if (!response.ok) {
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.message || text;
      } catch {
        // raw text
      }
      throw new GitHubApiError(
        `GitHub ${method} ${path} failed (${response.status}): ${redactToken(detail, this.token).slice(0, 200)}`,
        { status: response.status, code: "HTTP_ERROR" }
      );
    }

    if (!text) return null;
    return JSON.parse(text);
  }

  async fetchWorkflowRuns({ perPage = 18 } = {}) {
    const data = await this._request(
      "GET",
      `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/actions/runs`,
      { params: { per_page: String(perPage) }, requireAuth: false }
    );
    return Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  }

  async getRepoVariables({ perPage = 100 } = {}) {
    const data = await this._request(
      "GET",
      `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/actions/variables`,
      { params: { per_page: String(perPage) }, requireAuth: true }
    );
    const vars = Array.isArray(data?.variables) ? data.variables : [];
    const map = {};
    for (const v of vars) {
      if (v?.name) map[v.name] = String(v.value ?? "");
    }
    return map;
  }

  async upsertRepoVariable(name, value) {
    const cleanName = String(name || "").trim().toUpperCase();
    if (!cleanName) {
      throw new GitHubApiError("Variable name is required.", {
        status: 400,
        code: "INVALID_VAR",
      });
    }
    const cleanValue = String(value ?? "");
    const base = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/actions/variables`;

    try {
      await this._request("PATCH", `${base}/${encodeURIComponent(cleanName)}`, {
        body: { name: cleanName, value: cleanValue },
        requireAuth: true,
      });
      return { name: cleanName, value: cleanValue, action: "updated" };
    } catch (err) {
      if (err?.status === 404) {
        await this._request("POST", base, {
          body: { name: cleanName, value: cleanValue },
          requireAuth: true,
        });
        return { name: cleanName, value: cleanValue, action: "created" };
      }
      throw err;
    }
  }

  async syncVariables(varMap = {}) {
    const updated = [];
    for (const [k, v] of Object.entries(varMap || {})) {
      const res = await this.upsertRepoVariable(k, v);
      updated.push(res);
    }
    return { count: updated.length, updated };
  }

  async triggerWorkflow(workflowIdOrFile, { ref = "main", inputs = {} } = {}) {
    const wf = String(workflowIdOrFile || "").trim();
    if (!wf) {
      throw new GitHubApiError("Workflow file or ID is required.", {
        status: 400,
        code: "INVALID_WORKFLOW",
      });
    }
    const cleanInputs = {};
    for (const [k, v] of Object.entries(inputs || {})) {
      if (v !== undefined && v !== null && v !== "") {
        cleanInputs[k] = String(v);
      }
    }
    return this._request(
      "POST",
      `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/actions/workflows/${encodeURIComponent(wf)}/dispatches`,
      {
        body: { ref, inputs: cleanInputs },
        requireAuth: true,
      }
    );
  }
}

export function summarizeBotHeartbeats(runs = []) {
  const specs = [
    { key: "daily_trade", label: "Equities Desk", file: WORKFLOW_FILES.daily_trade },
    { key: "crypto_turnover", label: "Crypto 24/7", file: WORKFLOW_FILES.crypto_turnover },
    { key: "turbo_margin", label: "Turbo L/S", file: WORKFLOW_FILES.turbo_margin },
    { key: "agent_council", label: "7-Agent Council", file: WORKFLOW_FILES.agent_council },
  ];
  const safeRuns = Array.isArray(runs) ? runs : [];

  return specs.map((spec) => {
    const match = safeRuns.find((r) => {
      const p = String(r?.path || "");
      return p.endsWith(`/${spec.file}`) || p === spec.file;
    });
    if (!match) {
      return {
        ...spec,
        status: "unknown",
        conclusion: "none",
        updatedAt: null,
        htmlUrl: null,
        runNumber: null,
        running: false,
        ok: true,
      };
    }
    const status = String(match.status || "completed");
    const conclusion = String(match.conclusion || "");
    const running = status === "in_progress" || status === "queued" || status === "waiting";
    const ok = running || conclusion === "success" || conclusion === "skipped";
    return {
      ...spec,
      status,
      conclusion: conclusion || status,
      updatedAt: match.updated_at || match.created_at || null,
      htmlUrl: match.html_url || null,
      runNumber: match.run_number || null,
      event: match.event || "schedule",
      running,
      ok,
    };
  });
}
