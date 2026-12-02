// Vercel Serverless entry: the Express app runs as one function.
// Static files come from /public; /api/* and /s/:id are routed here by vercel.json.
import app from '../app.js';

export default app;
