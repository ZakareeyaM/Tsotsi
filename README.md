# Tsotsi – Grade 11 study site

Interactive study site for *Tsotsi* by Athol Fugard. Plain HTML, CSS and JavaScript plus one Vercel serverless function (`api/mark.js`) for optional AI essay marking. No build step and no dependencies to install.

```
index.html  styles.css  app.js        the site
favicon.ico site.webmanifest images/  tab icon, install icons, header cover and character photos
api/mark.js                           AI marking function (keeps the API key on the server)
vercel.json  package.json  .env.example  tests/live-check.mjs
```

## Run it
- **Just the site:** open `index.html`, or run `python3 -m http.server` in this folder. The quick-check marking works without any server function.
- **With AI marking locally:** install the Vercel CLI (`npm i -g vercel`), copy `.env.example` to `.env.local`, put your key in it, then run `vercel dev`.
- **Deploy:** push the folder to GitHub and import it in Vercel (framework: Other, no build command). Add the environment variables below, then redeploy.

## Environment variables (Vercel -> Settings -> Environment Variables)
| Name | Required | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | yes (for AI marking) | Google AI Studio key |
| `GEMINI_MODEL` | no | Preferred model. If empty, `gemini-3.5-flash` is used. Leave it unset unless you need to override |
| `GEMINI_FALLBACK_MODELS` | no | Extra models to try if the preferred one fails, e.g. `gemini-3.5-flash-lite,gemini-3.6-flash` |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AI_PROVIDER` | no | Alternative providers |

## How the AI function behaves
- Checks the chosen models against the models your key can actually use.
- A temporary 503 or 429 is retried at most twice with exponential backoff; then up to two other verified models are tried once each.
- 400, 401 and 403 errors are not retried and are reported plainly. Errors say whether they came from Gemini or from our server.
- The same essay sent twice is answered once (in-flight and 2-minute cache). The page also ignores repeat submissions of an unchanged essay.
- Keys and essays are never logged or returned.

## Checking a deployment
Open `/api/mark?check=1` (quick) or `/api/mark?check=full` (a realistic marking request through the real pipeline). `configuredModel: null` just means `GEMINI_MODEL` is not set. Or run `node tests/live-check.mjs https://your-site.vercel.app`.

## Notes
- Progress is saved in each learner's browser (localStorage).
- Study content follows a supplied study-guide pack. The essay rubric and practice questions are original practice material, not official memos.
- The cover/favicon artwork comes from the film adaptation's artwork. Check permissions before sharing publicly.
