// Vercel serverless function: POST /api/mark
// Sends the essay-marking prompt to an AI provider and returns the reply text.
//
// Set ONE of these environment variables in Vercel (Settings -> Environment Variables):
//   GEMINI_API_KEY     Google AI Studio / Gemini   (optional GEMINI_MODEL, default gemini-2.5-flash)
//   ANTHROPIC_API_KEY  Claude                      (optional ANTHROPIC_MODEL)
//   OPENAI_API_KEY     OpenAI                      (optional OPENAI_MODEL)
// Optional AI_PROVIDER = gemini | anthropic | openai  forces a provider when several keys are set.
// If AI_PROVIDER is not set, the first key found is used in the order: Gemini, Anthropic, OpenAI.
//
// Keys live only in Vercel's environment settings and are never sent to the browser.

const WINDOW_MS = 10 * 60 * 1000;   // rate-limit window
const MAX_CALLS = 8;                // calls per visitor per window (best effort, per server instance)
const hits = new Map();

const SYSTEM =
  "You are a strict, fair Grade 11 English literature examiner for Athol Fugard's novel Tsotsi. " +
  "Follow the instructions in the user message exactly. Never invent events or quotations. " +
  "Reply with ONLY the JSON object requested, with no other text.";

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

async function callGemini(key, prompt) {
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent", {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.2, maxOutputTokens: 4000 },
    }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, data };
  const cand = data.candidates && data.candidates[0];
  const text = cand && cand.content && cand.content.parts ? cand.content.parts.map((p) => p.text || "").join("") : "";
  if (!text) {
    const why = (data.promptFeedback && data.promptFeedback.blockReason) || (cand && cand.finishReason) || "no text returned";
    return { ok: false, status: 422, data, message: "The AI service did not return a marking (" + why + "). Please try again." };
  }
  return { ok: true, text };
}

async function callAnthropic(key, prompt) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
      max_tokens: 1800,
      system: SYSTEM,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, data };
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
  if (!r.ok) return { ok: false, status: r.status, data };
  return { ok: true, text: (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "" };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  const provider = pickProvider();
  if (!provider) {
    return res.status(503).json({ error: "AI marking is not set up on this site yet (add GEMINI_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY in Vercel's environment variables, then redeploy)." });
  }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const prompt = body && body.prompt;
  if (typeof prompt !== "string" || prompt.length < 300 || prompt.length > 30000 ||
      !prompt.includes("LEARNER ESSAY:") || !prompt.includes("Tsotsi")) {
    return res.status(400).json({ error: "This endpoint only marks Tsotsi essays." });
  }

  const ip = String(req.headers["x-forwarded-for"] || (req.socket && req.socket.remoteAddress) || "unknown").split(",")[0].trim();
  if (limited(ip)) {
    return res.status(429).json({ error: "Too many marking requests. Please wait a few minutes and try again." });
  }

  try {
    const call = provider.name === "gemini" ? callGemini : provider.name === "anthropic" ? callAnthropic : callOpenAI;
    const out = await call(provider.key, prompt);
    if (!out.ok) {
      console.error("AI provider error", provider.name, out.status, JSON.stringify(out.data).slice(0, 500));
      if (out.message) return res.status(502).json({ error: out.message });
      if (out.status === 429) return res.status(429).json({ error: "The AI service is busy or its free limit has been reached. Please try again in a minute." });
      return res.status(502).json({ error: "The AI service returned an error (" + out.status + "). Check the API key, the model name and your account limits." });
    }
    return res.status(200).json({ text: out.text });
  } catch (e) {
    console.error("Marking request failed", e);
    return res.status(502).json({ error: "Could not reach the AI service. Please try again." });
  }
};
