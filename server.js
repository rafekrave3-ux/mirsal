// Mirsal — local / Render-style launcher. Vercel uses api/index.js instead.
import app from './app.js';

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Mirsal listening on :${PORT}`));
