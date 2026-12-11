// Vercel serverless function: POST /api/mark   (plus GET /api/mark?check=1 and ?check=full)
// Sends the essay-marking prompt to an AI provider and returns the reply text.
//
// Environment variables (Vercel -> Settings -> Environment Variables). See .env.example.
//   GEMINI_API_KEY          Google AI Studio key (required for Gemini)
//   GEMINI_MODEL            optional: preferred model. If empty, gemini-3.5-flash is used.
//   GEMINI_FALLBACK_MODELS  optional: comma-separated extra models to try if the preferred one fails
//   ANTHROPIC_API_KEY / OPENAI_API_KEY   optional alternative providers; AI_PROVIDER forces one
//
// Gemini behaviour: the chosen models are checked against the models the key can actually use
// (ListModels). A temporary 503/429 is retried at most twice with exponential backoff, then up to
// two other verified models are tried once each. 400/401/403 errors are never retried.
// Identical essays sent twice are answered once (in-flight + 2-minute cache).
// Keys are never logged, returned or placed in error messages; essays are never logged.

const crypto = require("crypto");

const WINDOW_MS = 10 * 60 * 1000;
const MAX_CALLS = 8;
const hits = new Map();

const SYSTEM =
  "You are a strict, fair Grade 11 English literature examiner for Athol Fugard's novel Tsotsi. " +
  "Follow the instructions in the user message exactly. Never invent events or quotations. " +
  "Reply with ONLY the JSON object requested, with no other text.";

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const GEMINI_DEFAULTS = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
const DEADLINE_MS = 52000;   // whole request budget (vercel.json allows 60 s)
const ATTEMPT_MS = 28000;    // one Gemini call
const BACKOFF_MS = () => Number(process.env.GEMINI_BACKOFF_MS) || 700;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_CALLS) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}
function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || (req.socket && req.socket.remoteAddress) || "unknown").split(",")[0].trim();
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
function clean(s, key) {
  let t = String(s || "").replace(/\s+/g, " ").slice(0, 300);
  if (key) t = t.split(key).join("[key hidden]");
  return t.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[key hidden]");
}

// ---------- duplicate protection ----------
const inflight = new Map();
const recent = new Map();
const sha = (p) => crypto.createHash("sha256").update(p).digest("hex");
function dedupe(prompt, fn) {
  const k = sha(prompt), now = Date.now(), c = recent.get(k);
  if (c && now - c.t < 120000) return Promise.resolve(Object.assign({}, c.out, { cached: true }));
  if (inflight.has(k)) return inflight.get(k);
  const p = fn().then((o) => {
    if (o.ok) { recent.set(k, { t: Date.now(), out: o }); if (recent.size > 200) recent.clear(); }
    return o;
  }).finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

// ---------- Gemini ----------
async function geminiGenerate(key, model, prompt, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(GEMINI_BASE + "/models/" + encodeURIComponent(model) + ":generateContent", {
      method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", maxOutputTokens: 8000 },
      }),
      signal: ac.signal,
    });
    let data = {};
    try { data = await r.json(); } catch (e) { /* non-JSON body */ }
    return { status: r.status, ok: r.ok, data };
  } catch (e) {
    const timeout = e && e.name === "AbortError";
    return { status: timeout ? 504 : 0, ok: false, data: { error: { status: timeout ? "TIMEOUT" : "NETWORK", message: timeout ? "request timed out" : String(e && e.message) } } };
  } finally { clearTimeout(timer); }
}

let listCache = null;
async function geminiModels(key) {
  if (listCache && Date.now() - listCache.t < 10 * 60 * 1000) return listCache.names;
  try {
    const r = await fetch(GEMINI_BASE + "/models?pageSize=200", { headers: { "x-goog-api-key": key } });
    if (!r.ok) return null;
    const data = await r.json();
    const bad = /(image|tts|audio|live|embed|robotics|computer-use|veo|imagen|aqa|learnlm|research|omni|nano)/i;
    const names = (data.models || [])
      .filter((m) => /^models\/gemini/.test(m.name) && (m.supportedGenerationMethods || []).includes("generateContent") && !bad.test(m.name))
      .map((m) => m.name.replace(/^models\//, ""));
    if (!names.length) return null;
    listCache = { t: Date.now(), names };
    return names;
  } catch (e) { return null; }
}

function planModels(verified) {
  const csv = (process.env.GEMINI_FALLBACK_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const pref = [process.env.GEMINI_MODEL && process.env.GEMINI_MODEL.trim(), ...GEMINI_DEFAULTS, ...csv].filter(Boolean);
  let plan = pref;
  const notes = [];
  if (verified) {
    const ok = pref.filter((m) => verified.includes(m));
    pref.filter((m) => !verified.includes(m)).forEach((m) => notes.push(m + " is not available to this key"));
    const score = (n) => (/preview|exp/.test(n) ? 10 : 0) + (/flash/.test(n) ? 0 : 5) + (/lite/.test(n) ? 2 : 0);
    const extras = verified.filter((m) => !pref.includes(m) && !/latest/.test(m)).sort((a, b) => score(a) - score(b) || b.localeCompare(a));
    plan = ok.concat(extras);
  }
  return { plan: plan.filter((m, i, a) => a.indexOf(m) === i).slice(0, 3), notes };
}

function problem(status, data, key) {
  const msg = clean(data && data.error && data.error.message, key);
  const gs = (data && data.error && data.error.status) || "";
  if (status === 400 && /api key not valid|api_key_invalid/i.test(msg + JSON.stringify((data && data.error) || {}))) return "Gemini rejected the API key as invalid (400). Check GEMINI_API_KEY in Vercel and redeploy.";
  if (status === 400) return "Gemini rejected the request (400 " + gs + "): " + msg;
  if (status === 401) return "Gemini did not accept the API key (401): " + msg;
  if (status === 403) return "Gemini refused access (403): " + msg + " Check the key's project and restrictions.";
  if (status === 404) return "Gemini could not find the model (404): " + msg;
  if (status === 429) return "Gemini rate limit or free quota reached (429 " + gs + "). Please try again in a minute.";
  if (status === 503) return "Gemini is overloaded or temporarily unavailable (503 " + gs + "): " + msg;
  if (status === 504) return "Gemini took too long to answer (timeout).";
  if (status >= 500) return "Gemini had a temporary problem (" + status + " " + gs + "): " + msg;
  if (status === 0) return "The server could not reach Gemini: " + msg;
  return "Gemini returned an unexpected error (" + status + "): " + msg;
}

function logAttempt(model, n, out, key) {
  const e = out.data && out.data.error;
  console.log(JSON.stringify({ evt: "gemini_attempt", model, attempt: n, status: out.status, gemini_status: e && e.status, message: out.ok ? undefined : clean(e && e.message, key) }));
}

async function callGemini(key, prompt) {
  const t0 = Date.now(), attempts = [];
  const left = () => DEADLINE_MS - (Date.now() - t0);
  const verified = await geminiModels(key);
  const { plan, notes } = planModels(verified);
  if (notes.length) console.log(JSON.stringify({ evt: "gemini_model_notes", notes }));
  let last = null;
  for (let i = 0; i < plan.length; i++) {
    const model = plan[i];
    const maxRetry = i === 0 ? 2 : 0;   // retries only on the first model: two in total per request
    for (let r = 0; r <= maxRetry; r++) {
      if (left() < 4000) break;
      const out = await geminiGenerate(key, model, prompt, Math.min(ATTEMPT_MS, left()));
      last = out;
      attempts.push({ model, status: out.status, state: (out.data && out.data.error && out.data.error.status) || (out.ok ? "OK" : "") });
      logAttempt(model, attempts.length, out, key);
      if (out.ok) {
        const cand = out.data.candidates && out.data.candidates[0];
        const text = cand && cand.content && cand.content.parts ? cand.content.parts.map((p) => p.text || "").join("") : "";
        if (text) return { ok: true, text, model, attempts };
        const why = (out.data.promptFeedback && out.data.promptFeedback.blockReason) || (cand && cand.finishReason) || "no text returned";
        last = { status: 422, ok: false, data: { error: { status: "EMPTY", message: "no marking returned (" + why + ")" } } };
        break;                                   // try another model
      }
      if (out.status === 400 || out.status === 401 || out.status === 403) {
        return { ok: false, status: out.status, source: "gemini", message: problem(out.status, out.data, key), attempts };
      }
      const temporary = out.status === 503 || out.status === 429;
      if (temporary && r < maxRetry && left() > ATTEMPT_MS * 0.5) { await sleep(BACKOFF_MS() * Math.pow(2, r)); continue; }
      break;                                     // fall back to the next verified model
    }
  }
  if (!last) return { ok: false, status: 504, source: "backend", message: "Marking service: ran out of time before Gemini answered.", attempts };
  const trail = attempts.map((a) => a.model + " " + a.status + (a.state ? " " + a.state : "")).join("; ");
  const msg = last.status === 422 ? "Gemini did not return a marking: " + clean(last.data.error.message) : problem(last.status, last.data, key);
  return { ok: false, status: last.status, source: "gemini", message: msg + " (tried: " + trail + ")", attempts };
}

// ---------- Anthropic / OpenAI ----------
async function callAnthropic(key, prompt) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 1800, system: SYSTEM, messages: [{ role: "user", content: prompt }] }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, source: "anthropic", message: "Anthropic API error (" + r.status + "): " + clean(data.error && data.error.message, key) };
  return { ok: true, text: (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("") };
}
async function callOpenAI(key, prompt) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.OPENAI_MODEL || "gpt-4o", max_completion_tokens: 4000, response_format: { type: "json_object" }, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }] }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, source: "openai", message: "OpenAI API error (" + r.status + "): " + clean(data.error && data.error.message, key) };
  return { ok: true, text: (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "" };
}

// A realistic marking request for the ?check=full test (sent with the real pipeline, no essay data of anyone).
const SAMPLE_PROMPT = [
  "You are a strict, fair Grade 11 examiner marking an essay on Athol Fugard's novel Tsotsi (the novel, not the film).",
  "ESSAY QUESTION: Critically assess the statement: Tsotsi is the story of one man's redemption from numbness and moral indecency.",
  "Marks: 25. RUBRIC: Content and evidence 10; Argument and analysis 7; Structure 5; Language and length 3.",
  "RULES: classify relevance as one of: completely irrelevant, mostly irrelevant, partially relevant, mostly relevant, fully relevant.",
  'Reply with ONLY JSON: {"relevance":"...","relevance_reason":"...","criteria":[{"name":"Content and evidence","mark":0,"max":10,"reason":"..."},{"name":"Argument and analysis","mark":0,"max":7,"reason":"..."},{"name":"Structure","mark":0,"max":5,"reason":"..."},{"name":"Language and length","mark":0,"max":3,"reason":"..."}],"errors":[],"strengths":[],"improvements":[]}',
  "LEARNER ESSAY:\nIn Tsotsi, Boston asks about his soul and Tsotsi beats him. The baby makes him feed and protect something helpless, and Miriam shows him care. In conclusion, he is redeemed when he dies saving the baby in the ruins.",
].join("\n\n");

function stripJson(t) {
  const s = String(t || "").replace(/```json|```/g, "").trim(), a = s.indexOf("{"), b = s.lastIndexOf("}");
  return a >= 0 && b > a ? s.slice(a, b + 1) : s;
}

// ---------- handler ----------
module.exports = async function handler(req, res) {
  const provider = pickProvider();
  const q = req.query || {};

  if (req.method === "GET" && q.check) {
    if (!provider) return res.status(503).json({ ok: false, source: "backend", error: "No API key is configured (GEMINI_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY)." });
    if (limited(clientIp(req))) return res.status(429).json({ ok: false, source: "backend", error: "Too many requests. Wait a few minutes." });
    if (provider.name !== "gemini") return res.status(200).json({ ok: true, provider: provider.name, keyPresent: true });
    const t0 = Date.now();
    try {
      const verified = await geminiModels(provider.key);
      const { plan, notes } = planModels(verified);
      const full = q.check === "full";
      const out = await callGemini(provider.key, full ? SAMPLE_PROMPT : 'Reply with exactly this JSON and nothing else: {"ok":true}');
      let jsonValid;
      if (full && out.ok) { try { jsonValid = !!JSON.parse(stripJson(out.text)).criteria; } catch (e) { jsonValid = false; } }
      return res.status(out.ok ? 200 : 502).json({
        ok: out.ok, test: full ? "full marking request" : "basic", provider: "gemini", keyPresent: true,
        configuredModel: process.env.GEMINI_MODEL || null,
        note: process.env.GEMINI_MODEL ? undefined : "configuredModel is null because GEMINI_MODEL is not set; the built-in default is used.",
        fallbackModels: process.env.GEMINI_FALLBACK_MODELS || null,
        modelPlan: plan, modelNotes: notes, modelsVerifiedAgainstKey: !!verified,
        modelUsed: out.model || null, attempts: out.attempts, jsonValid, ms: Date.now() - t0,
        error: out.ok ? undefined : out.message,
      });
    } catch (e) {
      return res.status(500).json({ ok: false, source: "backend", error: "Backend error during the check: " + clean(e && e.message, provider.key) });
    }
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Marking service: use POST.", source: "backend" });
  }
  if (!provider) {
    return res.status(503).json({ error: "Marking service: no API key is configured. Add GEMINI_API_KEY in Vercel's environment variables and redeploy.", source: "backend" });
  }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const prompt = body && body.prompt;
  if (typeof prompt !== "string" || prompt.length < 300 || prompt.length > 30000 ||
      !prompt.includes("LEARNER ESSAY:") || !prompt.includes("Tsotsi")) {
    return res.status(400).json({ error: "Marking service: this endpoint only marks Tsotsi essays.", source: "backend" });
  }
  if (limited(clientIp(req))) {
    return res.status(429).json({ error: "Marking service: too many requests. Please wait a few minutes and try again.", source: "backend" });
  }

  try {
    const call = provider.name === "gemini" ? callGemini : provider.name === "anthropic" ? callAnthropic : callOpenAI;
    const out = await dedupe(provider.name + ":" + prompt, () => call(provider.key, prompt));
    if (!out.ok) {
      console.error(JSON.stringify({ evt: "marking_failed", provider: provider.name, status: out.status, attempts: out.attempts }));
      return res.status(out.status === 429 ? 429 : 502).json({ error: out.message || "The AI service returned an error (" + out.status + ").", source: out.source || provider.name, attempts: out.attempts });
    }
    return res.status(200).json({ text: out.text, model: out.model, attempts: out.attempts, cached: !!out.cached });
  } catch (e) {
    console.error(JSON.stringify({ evt: "backend_exception", message: clean(e && e.message, provider.key) }));
    return res.status(500).json({ error: "Marking service (our server) hit an unexpected error: " + clean(e && e.message, provider.key), source: "backend" });
  }
};
