const express = require('express');
require('dotenv').config();
const { Pool } = require('pg');
const { GoogleGenAI } = require('@google/genai');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.static('public'));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const DDRAGON_VERSION = '16.13.1';
let championData = null;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

async function initDb() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS matchup_cache (
        key TEXT PRIMARY KEY,
        result TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS feedback (
        id SERIAL PRIMARY KEY,
        message TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
  } catch (err) {
    console.log('Database not available (this is expected in local dev without Postgres running).');
  }
}
initDb();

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

async function getChampionAbilities(name) {
  const data = await loadChampionData();
  const champ = findChampionByName(name, data);
  if (!champ) return null;

  const res = await fetch(`https://ddragon.leagueoflegends.com/cdn/${DDRAGON_VERSION}/data/en_US/champion/${champ.id}.json`);
  const detail = await res.json();
  const info = detail.data[champ.id];

  const passive = {
    name: info.passive.name,
    description: info.passive.description,
    icon: info.passive.image.full
  };

  const spells = info.spells.map((s, i) => ({
    key: ['Q', 'W', 'E', 'R'][i],
    name: s.name,
    description: s.description,
    cooldown: s.cooldown,
    cost: s.cost,
    costType: s.costType,
    icon: s.image.full
  }));

  return { name: champ.name, passive, spells };
}

function cacheKey(champions) {
  return champions.map(c => c.toLowerCase().trim()).sort().join('|');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function callGeminiWithRetry(prompt, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: 'gemini-flash-latest',
        contents: prompt,
      });
      return response.text;
    } catch (err) {
      const isLastAttempt = attempt === retries;
      if (isLastAttempt) throw err;
      const delay = 1000 * Math.pow(2, attempt);
      console.log(`Gemini call failed (attempt ${attempt + 1}), retrying in ${delay}ms...`);
      await sleep(delay);
    }
  }
}

app.get('/api/champions', async (req, res) => {
  const data = await loadChampionData();
  const list = Object.values(data)
    .map(c => ({ name: c.name, id: c.id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json({ version: DDRAGON_VERSION, champions: list });
});

const matchupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Too many requests. Please try again later.' },
});

app.post('/api/abilities', async (req, res) => {
  const { champions } = req.body;

  if (!champions || !Array.isArray(champions) || champions.length < 2) {
    return res.status(400).json({ error: 'Provide an array of at least 2 champion names.' });
  }

  const summaries = await Promise.all(champions.map(getChampionSummary));
  const missing = champions.filter((_, i) => !summaries[i]);
  if (missing.length > 0) {
    return res.status(400).json({ error: `Champion(s) not found: ${missing.join(', ')}` });
  }

  const enemyNames = champions.length === 2
    ? [champions[1]]
    : [champions[2], champions[3]];
  const enemyAbilities = await Promise.all(enemyNames.map(getChampionAbilities));

  res.json({ enemyAbilities });
});

app.post('/api/matchup', matchupLimiter, async (req, res) => {
  const { champions } = req.body;

  const allAbilities = await Promise.all(champions.map(getChampionAbilities));

  const roleLabels = champions.length === 2
    ? ['You', 'Enemy']
    : ['You', 'Your Partner', 'Enemy', "Enemy's Partner"];

  const abilitiesText = allAbilities
    .map((champ, i) => ({ champ, role: roleLabels[i] }))
    .filter(entry => entry.champ)
    .map(({ champ, role }) => {
      const spellLines = champ.spells.map(s => `${s.key} (${s.name}): ${s.description} [Cooldown: ${s.cooldown.join('/')}s, Cost: ${s.cost.join('/')} ${s.costType}]`).join('\n');
      return `${role} — ${champ.name}:\n${spellLines}`;
    }).join('\n\n');

  if (!champions || !Array.isArray(champions) || champions.length < 2) {
    return res.status(400).json({ error: 'Provide an array of at least 2 champion names.' });
  }

  const summaries = await Promise.all(champions.map(getChampionSummary));
  const missing = champions.filter((_, i) => !summaries[i]);
  if (missing.length > 0) {
    return res.status(400).json({ error: `Champion(s) not found: ${missing.join(', ')}` });
  }

  const key = cacheKey(champions);
  try {
    const cached = await pool.query('SELECT result FROM matchup_cache WHERE key = $1', [key]);
    if (cached.rows.length > 0) {
      return res.json({ result: cached.rows[0].result, cached: true });
    }
  } catch (err) {
    console.log('Cache lookup skipped (database unavailable).');
  }

  const matchupLabel = champions.length === 2
    ? `${champions[0]} vs ${champions[1]}`
    : `${champions[0]} & ${champions[1]} vs ${champions[2]} & ${champions[3]}`;

  const prompt = `Here is real ability data for the champions in this matchup, labeled by who is on my side versus the enemy's side:

${abilitiesText}

For the ${matchupLabel} matchup, using only the ability information provided above (not assumptions), provide a quick response in markdown format with exactly three bullet points, followed by two labeled lines.

  The first bullet point must identify the enemy's main trading ability — the single ability they are most likely to use to initiate or win trades against me. Include the ability's key and name, and its exact cooldown and cost values. Start this point with bold "**Enemy's main trading ability:**"

  The second bullet point should detail the main idea on how I should play the matchup, from my perspective as the "You" side. Start this point with bold "**General Idea:**"

  The third bullet point should cover one secondary or contextual factor that is crucial for the lane.

  Place the second and third bullet points close together without a blank line between them, but keep a blank line after the first bullet point to separate it from the rest.

  Use markdown bold (**text**) to highlight key terms or ability names or ability's cooldown and cost values within each point.

  After the three bullet points, add a blank line, then these two lines, each as their own separate line with a blank line between them:

  **Stronger Level 1:** [answer]
  **Upper hand overall:** [answer]

  Keep both of these answers short — a champion name or a brief phrase, not a full sentence.`;

  try {
    const text = await callGeminiWithRetry(prompt);
    try {
      await pool.query('INSERT INTO matchup_cache (key, result) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, text]);
    } catch (err) {
      console.log('Cache write skipped (database unavailable).');
    }
    res.json({ result: text, cached: false });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Gemini request failed. Try again shortly.' });
  }
});

app.post('/api/feedback', async (req, res) => {
  const { message } = req.body;

  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    return res.status(400).json({ error: 'Feedback message is required.' });
  }
  if (message.length > 1000) {
    return res.status(400).json({ error: 'Feedback is too long (max 1000 characters).' });
  }

  try {
    await pool.query('INSERT INTO feedback (message) VALUES ($1)', [message.trim()]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save feedback right now.' });
  }
});

app.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}`);
});