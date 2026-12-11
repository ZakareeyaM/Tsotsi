// Run against your deployed site:  node tests/live-check.mjs https://tsotsi.vercel.app
// Needs Node 18+. Sends no secrets; it calls the site's own /api/mark health checks.
const base = (process.argv[2] || "").replace(/\/$/, "");
if (!base) { console.log("Usage: node tests/live-check.mjs https://your-site.vercel.app"); process.exit(1); }
for (const mode of ["1", "full"]) {
  const t = Date.now();
  const r = await fetch(`${base}/api/mark?check=${mode}`);
  let d = {}; try { d = await r.json(); } catch {}
  console.log(`\n/api/mark?check=${mode} -> HTTP ${r.status} in ${Date.now() - t} ms`);
  console.log(JSON.stringify(d, null, 2));
}
