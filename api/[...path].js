// Vercel Serverless entry (catch-all): every /api/* request lands here.
// Vercel routes /api/health, /api/shares, ... to this file by its [...path]
// name; the Express app sees the original /api/... URL. Static files come
// from /public; /s/:id is rewritten to /index.html by vercel.json.
import app from '../app.js';

export default app;
