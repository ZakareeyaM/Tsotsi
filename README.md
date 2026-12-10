# Tsotsi – Grade 11 study site

An interactive study site for *Tsotsi* by Athol Fugard, built for South African Grade 11 English learners. Plain HTML, CSS and JavaScript with one serverless function. No framework and no build step.

**Live site:** _add your Vercel link here_

## What it does
- 12 chapter pages with summaries, event tables and mood analysis, plus a progress tracker
- 20 character study pages (journey tables, decisions, development, exam questions)
- Practice modes: multiple choice, fill-in-the-blanks (with spelling tolerance), short answer, essays and a review of past mistakes
- Essay practice in four modes, including a timed mode with autosave
- Essay marking in two layers:
  - a rule-based quick check that first judges whether the essay answers the question at all, then rates each point from "mentioned" to "thoroughly analysed";
  - an optional AI marking pass through a serverless function that keeps the API key secret
- Dashboard and progress saved in the browser (localStorage)
- Responsive layout (desktop, tablet, phone), dark theme, keyboard focus styles

## Structure
```
index.html   styles.css   app.js   api/mark.js   vercel.json
```
`api/mark.js` supports Gemini, Anthropic or OpenAI keys through environment variables (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) and rate-limits requests.

## Deploying
Import the repository into Vercel (framework: Other), add one API key as an environment variable, and redeploy.

## Notes
- Study content follows a supplied study-guide pack; essay rubric and practice questions are original and marked as practice material, not official memos.
- Character portraits in this public version are original illustrations.
