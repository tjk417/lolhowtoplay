const express = require('express');
require('dotenv').config();
const { GoogleGenAI } = require('@google/genai');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.static('public'));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const DDRAGON_VERSION = '16.13.1';
let championData = null;

async function loadChampionData() {
  if (championData) return championData;
  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${DDRAGON_VERSION}/data/en_US/champion.json`);
  const json = await res.json();
  championData = json.data;
  return championData;
}

function findChampionByName(name, data) {
  const normalized = name.toLowerCase().replace(/[^a-z]/g, '');
  return Object.values(data).find(champ =>
    champ.name.toLowerCase().replace(/[^a-z]/g, '') === normalized ||
    champ.id.toLowerCase() === normalized
  );
}

async function getChampionSummary(name) {
  const data = await loadChampionData();
  const champ = findChampionByName(name, data);
  if (!champ) return null;
  return `${champ.name} (${champ.title}): ${champ.tags.join(', ')} champion. ${champ.blurb}`;
}

app.get('/api/champions', async (req, res) => {
  const data = await loadChampionData();
  const list = Object.values(data)
    .map(c => ({ name: c.name, id: c.id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json({ version: DDRAGON_VERSION, champions: list });
});

const matchupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 1 hour
  max: 100, // 100 requests per IP per hour
  message: { error: 'Too many requests. Please try again later.' },
});

app.post('/api/matchup', matchupLimiter, async (req, res) => {
  const { champions } = req.body;

  if (!champions || !Array.isArray(champions) || champions.length < 2) {
    return res.status(400).json({ error: 'Provide an array of at least 2 champion names.' });
  }

  const summaries = await Promise.all(champions.map(getChampionSummary));
  const missing = champions.filter((_, i) => !summaries[i]);
  if (missing.length > 0) {
    return res.status(400).json({ error: `Champion(s) not found: ${missing.join(', ')}` });
  }

  const prompt = `Give a short strategic breakdown for this League of Legends matchup:\n\n${summaries.join('\n')}\n\nCover key power spikes, threats, and tips for playing against this combo.`;

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-flash-latest',
      contents: prompt,
    });
    res.json({ result: response.text });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Gemini request failed. Try again shortly.' });
  }
});

app.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}`);
});
