// Vercel Serverless entry: the Express app runs as one function.
// vercel.json rewrites /api/:path* here; static files come from /public;
// /s/:id is rewritten to /index.html.
import app from '../app.js';

export default app;
