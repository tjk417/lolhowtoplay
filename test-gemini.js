require('dotenv').config();
const { GoogleGenAI } = require('@google/genai');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

async function run() {
  const response = await ai.models.generateContent({
    model: 'gemini-flash-latest',
    contents: 'Say hello in one short sentence.',
  });
  console.log(response.text);
}

run();
