const express = require('express');
const path = require('path');
const app = express();
const PORT = 3457;
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '..')));
const askHandler = require('./ask');
app.post('/api/ask', async (req, res) => {
  req.headers['x-forwarded-for'] = req.headers['x-forwarded-for'] || req.ip || '127.0.0.1';
  await askHandler(req, res);
});
app.listen(PORT, () => {
  console.log(`\n  ❤️ Love Analytics rodando em:`);
  console.log(`  📍 http://localhost:${PORT}`);
  console.log(`  🤖 API: http://localhost:${PORT}/api/ask\n`);
});
