// Vercel serverless function: POST /api/mark   (and GET /api/mark?check=1 for a health check)
// Sends the essay-marking prompt to an AI provider and returns the reply text.
//
// Set ONE of these environment variables in Vercel (Settings -> Environment Variables):
//   GEMINI_API_KEY     Google AI Studio / Gemini   (optional GEMINI_MODEL to force a model)
//   ANTHROPIC_API_KEY  Claude                      (optional ANTHROPIC_MODEL)
//   OPENAI_API_KEY     OpenAI                      (optional OPENAI_MODEL)
// Optional AI_PROVIDER = gemini | anthropic | openai  forces a provider when several keys are set.
// Without AI_PROVIDER the first key found is used, in the order: Gemini, Anthropic, OpenAI.
//
// Keys live only in Vercel's environment settings. They are never sent to the browser
// and never written into error messages.

const WINDOW_MS = 10 * 60 * 1000;
const MAX_CALLS = 8;
const hits = new Map();

const SYSTEM =
  "You are a strict, fair Grade 11 English literature examiner for Athol Fugard's novel Tsotsi. " +
  "Follow the instructions in the user message exactly. Never invent events or quotations. " +
  "Reply with ONLY the JSON object requested, with no other text.";

// Gemini 2.5 models were retired on 1 Dec 2026. These are tried in order when GEMINI_MODEL is not set.
const GEMINI_DEFAULTS = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
let workingGeminiModel = null;

function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_CALLS) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

function pickProvider() {
  const keys = {
    gemini: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY,
    openai: process.env.OPENAI_API_KEY,
  };
  const forced = (process.env.AI_PROVIDER || "").toLowerCase();
  if (forced && keys[forced]) return { name: forced, key: keys[forced] };
  for (const name of ["gemini", "anthropic", "openai"]) if (keys[name]) return { name, key: keys[name] };
  return null;
}

// ---------- Gemini ----------
function clean(s, key) {
  let t = String(s || "").replace(/\s+/g, " ").slice(0, 300);
  if (key) t = t.split(key).join("[key hidden]");
  return t.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[key hidden]");
}

async function geminiGenerate(key, model, prompt) {
  const r = await fetch(GEMINI_BASE + "/models/" + encodeURIComponent(model) + ":generateContent", {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", maxOutputTokens: 8000 },
    }),
  });
  let data = {};
  try { data = await r.json(); } catch (e) { /* non-JSON error body */ }
  return { status: r.status, ok: r.ok, data };
}

async function geminiListModels(key) {
  const r = await fetch(GEMINI_BASE + "/models?pageSize=200", { headers: { "x-goog-api-key": key } });
  let data = {};
  try { data = await r.json(); } catch (e) { /* ignore */ }
  if (!r.ok) return [];
  const bad = /(image|tts|audio|live|embed|robotics|computer-use|veo|imagen|aqa|learnlm|research|omni|nano)/i;
  const names = (data.models || [])
    .filter((m) => /^models\/gemini/.test(m.name) && (m.supportedGenerationMethods || []).includes("generateContent") && !bad.test(m.name))
    .map((m) => m.name.replace(/^models\//, ""));
  const score = (n) => (/preview|exp/.test(n) ? 10 : 0) + (/flash/.test(n) ? 0 : 5) + (/lite/.test(n) ? 2 : 0);
  return names.sort((a, b) => score(a) - score(b) || b.localeCompare(a));
}

function geminiProblem(status, data, tried, key) {
  const msg = clean(data && data.error && data.error.message, key);
  if (status === 400 && /api key not valid|api_key_invalid/i.test(msg + JSON.stringify((data && data.error) || {}))) {
    return "Gemini rejected the API key as invalid (400). Check GEMINI_API_KEY in Vercel and redeploy.";
  }
  if (status === 400) return "Gemini rejected the request (400): " + msg;
  if (status === 401) return "Gemini did not accept the API key (401): " + msg;
  if (status === 403) return "Gemini refused access (403): " + msg + " Check the key's project, restrictions and that the Gemini API is enabled.";
  if (status === 404) return "Gemini could not find the model (404) after trying " + tried.join(", ") + ". " + msg;
  if (status === 429) return "Gemini rate limit or free quota reached (429). Please try again in a minute.";
  if (status >= 500) return "Gemini had a temporary problem (" + status + "). Please try again.";
  return "Gemini returned an unexpected error (" + status + "): " + msg;
}

async function callGemini(key, prompt) {
  const forced = process.env.GEMINI_MODEL;
  const tried = [];
  const attempt = async (model) => {
    const out = await geminiGenerate(key, model, prompt);
    tried.push(model + " -> " + out.status);
    return out;
  };
  const finish = (model, out) => {
    const cand = out.data.candidates && out.data.candidates[0];
    const text = cand && cand.content && cand.content.parts ? cand.content.parts.map((p) => p.text || "").join("") : "";
    if (!text) {
      const why = (out.data.promptFeedback && out.data.promptFeedback.blockReason) || (cand && cand.finishReason) || "no text returned";
      return { ok: false, status: 422, message: "Gemini did not return a marking (" + why + "). Please try again." };
    }
    workingGeminiModel = model;
    return { ok: true, text, model };
  };

  const list = forced ? [forced] : [workingGeminiModel, ...GEMINI_DEFAULTS].filter((m, i, a) => m && a.indexOf(m) === i);
  let last;
  for (const m of list) {
    last = await attempt(m);
    if (last.ok) return finish(m, last);
    if (last.status !== 404) return { ok: false, status: last.status, message: geminiProblem(last.status, last.data, tried, key), data: last.data };
  }
  if (!forced) {
    // Every default was "not found": ask Gemini which models this key can use and try the best few.
    const avail = (await geminiListModels(key)).filter((m) => !tried.some((t) => t.startsWith(m + " ")));
    for (const m of avail.slice(0, 3)) {
      last = await attempt(m);
      if (last.ok) return finish(m, last);
      if (last.status !== 404) break;
    }
  }
  return { ok: false, status: last.status, message: geminiProblem(last.status, last.data, tried, key), data: last.data };
}

// ---------- Anthropic / OpenAI ----------
async function callAnthropic(key, prompt) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 1800, system: SYSTEM, messages: [{ role: "user", content: prompt }] }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, message: "Anthropic API error (" + r.status + "): " + clean(data.error && data.error.message, key), data };
  return { ok: true, text: (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("") };
}

async function callOpenAI(key, prompt) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4o",
      max_completion_tokens: 4000,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }],
    }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, message: "OpenAI API error (" + r.status + "): " + clean(data.error && data.error.message, key), data };
  return { ok: true, text: (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "" };
}

function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || (req.socket && req.socket.remoteAddress) || "unknown").split(",")[0].trim();
}

// ---------- handler ----------
module.exports = async function handler(req, res) {
  const provider = pickProvider();

  // Health check: open /api/mark?check=1 in a browser. Sends no essay and never shows the key.
  if (req.method === "GET" && req.query && req.query.check) {
    if (!provider) return res.status(503).json({ ok: false, source: "backend", error: "No API key is configured (GEMINI_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY)." });
    if (limited(clientIp(req))) return res.status(429).json({ ok: false, source: "backend", error: "Too many requests. Wait a few minutes." });
    if (provider.name !== "gemini") return res.status(200).json({ ok: true, provider: provider.name, keyPresent: true });
    try {
      const out = await callGemini(provider.key, 'Reply with exactly this JSON and nothing else: {"ok":true}');
      const usable = (await geminiListModels(provider.key)).slice(0, 8);
      return res.status(out.ok ? 200 : 502).json({ ok: out.ok, provider: "gemini", keyPresent: true, modelUsed: out.model || null, configuredModel: process.env.GEMINI_MODEL || null, modelsAvailableToThisKey: usable, error: out.ok ? undefined : out.message });
    } catch (e) {
      return res.status(502).json({ ok: false, provider: "gemini", error: "Backend could not reach Gemini: " + clean(e && e.message, provider.key) });
    }
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Marking service: use POST." });
  }
  if (!provider) {
    return res.status(503).json({ error: "Marking service: no API key is configured. Add GEMINI_API_KEY in Vercel's environment variables and redeploy." });
  }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const prompt = body && body.prompt;
  if (typeof prompt !== "string" || prompt.length < 300 || prompt.length > 30000 ||
      !prompt.includes("LEARNER ESSAY:") || !prompt.includes("Tsotsi")) {
    return res.status(400).json({ error: "Marking service: this endpoint only marks Tsotsi essays." });
  }
  if (limited(clientIp(req))) {
    return res.status(429).json({ error: "Marking service: too many requests. Please wait a few minutes and try again." });
  }

  try {
    const call = provider.name === "gemini" ? callGemini : provider.name === "anthropic" ? callAnthropic : callOpenAI;
    const out = await call(provider.key, prompt);
    if (!out.ok) {
      console.error("AI provider error", provider.name, out.status, JSON.stringify(out.data || {}).slice(0, 500));
      const code = out.status === 429 ? 429 : 502;
      return res.status(code).json({ error: out.message || "The AI service returned an error (" + out.status + ")." });
    }
    return res.status(200).json({ text: out.text, model: out.model });
  } catch (e) {
    console.error("Marking request failed", e && e.message);
    return res.status(502).json({ error: "Marking service: could not reach the AI service. " + clean(e && e.message, provider.key) });
  }
};
