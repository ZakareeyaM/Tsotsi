# Tsotsi – Grade 11 study site

Plain HTML, CSS and JavaScript, plus one Vercel serverless function for AI essay marking.

```
index.html      page shell
styles.css      all styling
app.js          all content, quizzes, essay marking, progress tracking
images/         character photos, cover, favicon
api/mark.js     serverless function that calls the Anthropic API (keeps your key secret)
vercel.json     lets the marking function run up to 60 seconds
```

## Deploy to Vercel (GitHub route)
1. Create a GitHub repository and upload everything in this folder (keep the `api` and `images` folders).
2. Go to vercel.com, sign in, choose **Add New → Project**, import the repository.
3. Framework preset: **Other**. Leave build and output settings empty. Click **Deploy**.
4. In the project, open **Settings → Environment Variables** and add:
   - `ANTHROPIC_API_KEY` = your key from console.anthropic.com
   - (optional) `ANTHROPIC_MODEL` = a different Claude model id
5. Open **Deployments**, click the three dots on the latest one, choose **Redeploy** so the key takes effect.

## Deploy with the Vercel CLI
```
npm i -g vercel
cd tsotsi-site
vercel            # first deploy, answer the prompts
vercel env add ANTHROPIC_API_KEY
vercel --prod
```

## Test locally
`vercel dev` runs the site and the API function together (put the key in a `.env.local` file, which is git-ignored).
Opening `index.html` directly works too, but the "Mark with AI" button needs the function.

## Notes
- Without `ANTHROPIC_API_KEY` the site works fully; the AI button shows a clear "not set up" message.
- Progress is saved in each learner's own browser (localStorage), not on a server.
- The function limits each visitor to 8 AI markings per 10 minutes (best effort). Also set a monthly spend limit in the Anthropic console.
- Several images are film stills, a film poster and archival photographs. Check permissions before sharing the site publicly.
