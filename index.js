const express = require('express');
require('dotenv').config();
const { Pool } = require('pg');
const { GoogleGenAI } = require('@google/genai');
const { rateLimit } = require('express-rate-limit');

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

  return { name: champ.name, id: champ.id, passive, spells };
}

// Bump this whenever the prompt's output format changes, so old cached
// answers (written in the old format) are not served with the new layout.
const PROMPT_VERSION = 'v6'; // was v5

function cacheKey(champions, isJungle) {
  const mode = isJungle ? 'jungle:' : '';
  const names = champions.map(c => c.toLowerCase().trim());
  const half = names.length / 2;
  const mySide = names.slice(0, half);            // order matters: you, then partner
  const enemySide = names.slice(half).sort();     // enemy order doesn't matter
  return `${PROMPT_VERSION}:${mode}${mySide.join('|')}>${enemySide.join('|')}`;
}

function normalizeName(name) {
  return String(name).toLowerCase().replace(/[^a-z]/g, '');
}

// [8, 8, 8] → "8"      [11, 10.5, 10] → "11/10.5/10"
function formatValues(values) {
  if (!values || values.length === 0) return 'none';
  return values.every(v => v === values[0]) ? String(values[0]) : values.join('/');
}

// Cleans Data Dragon's cost text, e.g. " {{ abilityresourcename }}" or "No Cost"
function formatCostForPrompt(cost, costType) {
  if (!cost || cost.every(v => v === 0)) return 'no cost';
  const type = (costType || '').replace(/\{\{.*?\}\}/g, '').replace(/no cost/i, '').trim();
  return type ? `${formatValues(cost)} ${type}` : formatValues(cost);
}

// Gemini's answer starts with one line per enemy, like "PUNISH: Cho'Gath W", naming the
// ability whose cooldown you should wait for before going in (one line in a 1v1, two in
// a 2v2). Pull those lines out, look each ability up in the real Data Dragon data, and
// return the remaining markdown plus the abilities.
function extractPunishAbilities(text, enemyAbilities) {
  const enemies = enemyAbilities.filter(Boolean);
  const lineRegex = /^\s*PUNISH:\s*(.+?)\s+(P|Q|W|E|R)\s*$/gmi;
  const found = [];

  for (const match of text.matchAll(lineRegex)) {
    const champ = enemies.find(c => normalizeName(c.name) === normalizeName(match[1]));
    if (!champ || found.some(f => f.champion === champ.name)) continue; // unknown or duplicate

    const key = match[2].toUpperCase();
    const ability = key === 'P'
      ? { key: 'P', isPassive: true, ...champ.passive }
      : champ.spells.find(sp => sp.key === key);
    if (ability) found.push({ champion: champ.name, ...ability });
  }

  // Show them in the same order as the enemies were entered
  found.sort((x, y) =>
    enemies.findIndex(c => c.name === x.champion) - enemies.findIndex(c => c.name === y.champion));

  const cleaned = text.replace(/^\s*PUNISH:.*(\r?\n)?/gmi, '').trim();
  return { text: cleaned, punishAbilities: found };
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

  // Validate first, before using `champions` for anything
  if (!Array.isArray(champions) || ![2, 4].includes(champions.length)) {
    return res.status(400).json({ error: 'Provide 2 champion names (1v1) or 4 (2v2).' });
  }

  const summaries = await Promise.all(champions.map(getChampionSummary));
  const missing = champions.filter((_, i) => !summaries[i]);
  if (missing.length > 0) {
    return res.status(400).json({ error: `Champion(s) not found: ${missing.join(', ')}` });
  }

  // Jungle is a 1v1 like Top/Mid, but the advice is about jungle fights, not laning
  const isJungle = req.body.position === 'jungle' && champions.length === 2;

  const allAbilities = await Promise.all(champions.map(getChampionAbilities));
  const enemyAbilities = champions.length === 2
    ? [allAbilities[1]]
    : [allAbilities[2], allAbilities[3]];

  const key = cacheKey(champions, isJungle);
  try {
    const cached = await pool.query('SELECT result FROM matchup_cache WHERE key = $1', [key]);
    if (cached.rows.length > 0) {
      const { text, punishAbilities } = extractPunishAbilities(cached.rows[0].result, enemyAbilities);
      return res.json({ result: text, punishAbilities, champions: allAbilities, cached: true });
    }
  } catch (err) {
    console.log('Cache lookup skipped (database unavailable).');
  }

  const roleLabels = champions.length === 2
    ? ['MY CHAMPION', 'ENEMY']
    : ['MY CHAMPION', 'MY PARTNER', 'ENEMY 1', 'ENEMY 2'];

  const abilitiesText = allAbilities
    .map((champ, i) => ({ champ, role: roleLabels[i] }))
    .filter(entry => entry.champ)
    .map(({ champ, role }) => {
      const spellLines = champ.spells.map(s =>
        `${s.key} (${s.name}): ${s.description} [Cooldown: ${formatValues(s.cooldown)}s, Cost: ${formatCostForPrompt(s.cost, s.costType)}]`
      ).join('\n');
      return `${role} — ${champ.name}:\nP (${champ.passive.name}): ${champ.passive.description}\n${spellLines}`;
    }).join('\n\n');

  const matchupLabel = champions.length === 2
    ? `${champions[0]} vs ${champions[1]}`
    : `${champions[0]} & ${champions[1]} vs ${champions[2]} & ${champions[3]}`;

  const isDuo = champions.length === 4;

  const sidesText = isDuo
  ? `I am playing ${champions[0]} and my partner is playing ${champions[1]}. The enemies are ${champions[2]} and ${champions[3]}.`
  : `I am playing ${champions[0]}. The enemy is playing ${champions[1]}.`;

  const punishInstructions = isDuo
    ? `The first two lines must name, for EACH enemy champion, the ability whose cooldown my side should wait for before going in, one per line, in this exact form:
  PUNISH: ${champions[2]} <key>
  PUNISH: ${champions[3]} <key>
  - For each one, pick the ability that, once that champion has used it, leaves them least able to fight back or escape, so that is the best moment for my side to trade or all-in.`
    : `The very first line must be exactly: PUNISH: ${champions[1]} <key>
  - Pick the enemy ability that, once they have used it, leaves them least able to fight back or escape, so that is the best moment for me to ${isJungle ? 'fight them' : 'trade or all-in'}.`;

  const jungleContext = isJungle
    ? `\nWe are both junglers, so this is not a lane matchup. Focus on early jungle fights: invades, scuttle crab contests, 1v1 skirmishes, and which of us should play aggressively or avoid the other in the early game. Do not talk about laning or trading in lane.\n`
    : '';

  const whyInstructions = isDuo
    ? `The first bullet point must start with bold "**When to go in:**" and explain in one or two short sentences what my side should watch for and what to do once those abilities are on cooldown. Do not repeat their cooldown or cost numbers, because they are shown separately.`
    : `The first bullet point must start with bold "**When to go in:**" and explain in one or two short sentences what I should watch for and what to do once that ability is on cooldown. Do not repeat its cooldown or cost numbers, because they are shown separately.`;

  const prompt = `Here is real ability data for the champions in this matchup, labeled by who is on my side versus the enemy's side:

${abilitiesText}
${jungleContext}
${sidesText}
All advice must be for me playing ${champions[0]}. In your answer, "you" always means ${champions[0]}, never an enemy champion.
For the ${matchupLabel} matchup, using only the ability information provided above (not assumptions), respond in exactly this format.

  ${punishInstructions}
  - <key> is one of P, Q, W, E, R, where P means the passive.
  - Put nothing else on those lines and do not use markdown on them.

  After that, add a blank line, then exactly three markdown bullet points.

  ${whyInstructions}

  The second bullet point should detail the main idea on how I should play the matchup as ${champions[0]}. Start this point with bold "**General Idea:**"
  
  The third bullet point should cover one secondary or contextual factor that is crucial for the lane.

  Place the second and third bullet points close together without a blank line between them, but keep a blank line after the first bullet point to separate it from the rest.

  Whenever you mention any champion's ability (mine or the enemy's), write it as a tag in double square brackets: [[<champion name> <key>]], for example [[Riven E]] or [[Darius P]] for a passive. Do not write the ability's name next to the tag and do not put ** around the tag; the tag is automatically shown as the key, icon and name.

  Use markdown bold (**text**) to highlight other key terms within each point.

  After the three bullet points, add a blank line, then these two lines, each as their own separate line with a blank line between them:

  **Stronger Level 1:** [answer]
  **Upper hand overall:** [answer]

  Keep both of these answers short — a champion name or a brief phrase, not a full sentence. When the answer is a champion, write it as a tag: [[<champion name>]], for example [[Riven]].`;

  try {
    const raw = await callGeminiWithRetry(prompt);
    try {
      // Store Gemini's raw answer (including the PUNISH lines) so it can be re-parsed later
      await pool.query('INSERT INTO matchup_cache (key, result) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, raw]);
    } catch (err) {
      console.log('Cache write skipped (database unavailable).');
    }
    const { text, punishAbilities } = extractPunishAbilities(raw, enemyAbilities);
    res.json({ result: text, punishAbilities, champions: allAbilities, cached: false });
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
