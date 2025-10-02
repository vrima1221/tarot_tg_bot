import { Input, Telegraf } from 'telegraf';
import OpenAI from 'openai';
import { mergeImages } from './helpers/mergeImages.js';
import { drawCards, escapeForPrompt } from './helpers/utils.js';
import cors from 'cors'
import express from 'express'
import deckJson from './deck.json' with { type: 'json' }

import 'dotenv/config'

const botToken = process.env.TELEGRAM_TOKEN;
const deepseekKey = process.env.DEEPSEEK_API_KEY;
const DECK = deckJson;
const s3BucketUrl = process.env.IMAGE_API_URL

if (!botToken) {
  console.error('Please set TELEGRAM_TOKEN in .env');
  process.exit(1);
}
if (!deepseekKey) {
  console.error('Please set DEEPSEEK_API_KEY in .env');
  process.exit(1);
}

const bot = new Telegraf(botToken);
const openai = new OpenAI({ baseURL: 'https://api.deepseek.com',apiKey: deepseekKey });

/** In-memory per-user last question store to prevent duplicates.
 * Map<userId, lastQuestionString>
 * For production consider persistent storage.
 */
const lastQuestionByUser = new Map();


/** Build a single prompt asking ChatGPT to explain all cards in structured JSON.
 * We ask for a JSON array with objects {position, cardName, orientation, shortKeywords, interpretation}
 */
function buildOpenAIPrompt(question, positions) {
  // positions: [{role: 'Past', card}, ...]
  const cardsBlock = positions.map((p, idx) => {
    return `${idx + 1}. Position: ${p.position}
Card: ${p.card.name}
Orientation: ${p.card.reversed ? 'Reversed' : 'Upright'}
Keywords: ${p.card.keywords}`;
  }).join('\n\n');

  const instruction = `
User question: "${escapeForPrompt(question)}"

We performed a 3-card reading. For each card produce:
- a short title line,
- a one-sentence concise summary (15-25 words),
- a three-sentence interpretation oriented to the user's question (practical, kind),
- whether the card suggests an action the user can take (Yes/No) and a one-line suggested action if Yes.

Return JSON only (no extra text) in this exact shape:
[
  {
    "position": "Past" | "Present" | "Future",
    "cardName": "<card name>",
    "orientation": "Upright" | "Reversed",
    "keywords": "<the keywords provided>",
    "summary": "<15-25 word summary>",
    "interpretation": "<three sentences>",
    "actionRecommended": true|false,
    "action": "<one-line action or empty string>"
  },
  ...
]

Cards:
${cardsBlock}

Make sure the JSON is valid. Keep all text short, but deep and focused on the user's question. All text should be in Ukrainian.
`;

  return instruction;
}

/** Call OpenAI chat completions */
async function getInterpretations(question, positions) {
  const prompt = buildOpenAIPrompt(question, positions);

  // Use chat completions API (messages format).
  // Model choice: allow default (GPT-4o / latest) — using "gpt-4o" or "gpt-4o-mini" is up to you.
  // If your OpenAI plan only supports gpt-4o-mini or gpt-3.5, swap below.
  const model = process.env.DEEPSEEK_MODEL || 'deepseek-chat'; // change as needed based on your account

  const resp = await openai.chat.completions.create({
    model,
    messages: [
      { role: 'system', content: 'You are a sympathetic, concise tarot reader and an expert at giving insightful yet practical interpretations.' },
      { role: 'user', content: prompt }
    ],
    temperature: 1.3,
    max_tokens: 700
  });

  // The API wrapper returns depending on version. We try to parse the response string.
  const text = resp.choices?.[0]?.message?.content ?? resp.choices?.[0]?.text;
  if (!text) throw new Error('No response from OpenAI');

  // Extract JSON from text robustly
  const jsonTextMatch = text.match(/(\[.*\])/s);
  const jsonText = jsonTextMatch ? jsonTextMatch[1] : text;

  try {
    const parsed = JSON.parse(jsonText);
    return parsed;
  } catch (e) {
    // If parsing fails, return raw text for debugging
    throw new Error('Failed to parse JSON from OpenAI response. Raw response:\n' + text);
  }
}

/** Commands */
bot.start((ctx) => {
  ctx.reply(
    `Hello — I do tarot readings and explain each card with ChatGPT.\n\n` +
    `Usage:\n` +
    `/ask <your question>  — ask about love, career, decisions, etc.\n\n` +
    `Rules: You can't ask the *exact same* question twice in a row. If you repeat the exact same question, I'll ask you to rephrase.\n\n` +
    `Example: /ask Will I find a new job this year?`
  );
});

bot.help((ctx) => ctx.reply('Use /ask <your question> to get a 3-card reading.'));

bot.command('ask', async (ctx) => {  
  const userId = ctx.from.id;
  const raw = ctx.message.text.trim();
  const parts = raw.split(' ');
  parts.shift(); // remove '/ask'
  const question = parts.join(' ').trim();

  if (!question) {
    return ctx.reply('Please provide a question. Example: /ask Will I change jobs this year?');
  }

  // Enforce "You can't ask 1 question 2 times in a row."
  const last = lastQuestionByUser.get(userId);
  if (last && last.toLowerCase().trim() === question.toLowerCase().trim()) {
    return ctx.reply("You can't ask the exact same question twice in a row. Please rephrase your question or ask something different.");
  }

  // Store this question as last for this user (we do it now to avoid race conditions on quick repeat)
  lastQuestionByUser.set(userId, question);

  // Acknowledge and proceed
  await ctx.reply('Shuffling the deck and drawing 3 cards for you... 🔮');

  // Draw cards
  const cards = drawCards(3, DECK);
  const positions = [
    { position: 'Past', card: cards[0] },
    { position: 'Present', card: cards[1] },
    { position: 'Future', card: cards[2] }
  ];

  const drawnCardsImages = cards.map(c => {
    const isReversed = c.reversed
    return isReversed ? s3BucketUrl + c.imageUrl.replace('.jpg', '_reverse.jpg') : s3BucketUrl + c.imageUrl
  })

  // Show the raw draw to user
  const drawText = positions.map((p, i) =>
    `${['🕰️ Past','⚡ Present','🔮 Future'][i]} — ${p.card.name} ${p.card.reversed ? '(Reversed)' : ''}\nKeywords: ${p.card.keywords}`
  ).join('\n\n');

  const drawResultImage = await mergeImages(drawnCardsImages)

  await ctx.replyWithPhoto(Input.fromBuffer(drawResultImage), {
    caption: drawText
  })
  await ctx.reply('Читаю твою долю🔮 Зачекай😉');

  // Ask OpenAI for interpretations
  try {
    const interpretations = await getInterpretations(question, positions);

    // Format and send results
    const messages = interpretations.map((it, i) => {
      const actionLine = it.actionRecommended ? `Action: ${it.action}` : 'No specific action recommended.';
      return `${['🕰️ Past','⚡ Present','🔮 Future'][i]}${it.position}: ${it.cardName} (${it.orientation})\n` +
             `Keywords: ${it.keywords}\n` +
             `${it.summary}\n\n` +
             `${it.interpretation}\n\n` +
             `${actionLine}`;
    });

    // Send as a single message (or split if too long)
    const fullReply = messages.join('\n\n────────\n\n');
    // Telegram message limit roughly ~4096 chars; split if necessary
    if (fullReply.length <= 3500) {
      await ctx.reply(fullReply);
    } else {
      // split into per-card messages
      for (const part of messages) {
        await ctx.reply(part);
      }
    }
  } catch (err) {
    console.error('OpenAI error:', err);
    // On error, clear lastQuestion so user can retry
    lastQuestionByUser.delete(userId);
    await ctx.reply('Sorry — I had trouble getting a reading from ChatGPT. Please try again in a moment.');
  }
});

/** Optional: a /draw command to just draw cards without a question */
bot.command('draw', async (ctx) => {
  const cards = drawCards(3, DECK);
  const positions = [
    { position: 'Past', card: cards[0] },
    { position: 'Present', card: cards[1] },
    { position: 'Future', card: cards[2] }
  ];
  const drawnCardsImages = cards.map(c => {
    const isReversed = c.reversed
    return isReversed ? s3BucketUrl + c.imageUrl.replace('.jpg', '_reverse.jpg') : s3BucketUrl + c.imageUrl
  })

  const drawText = positions.map((p, i) =>
    `${['🕰️ Past','⚡ Present','🔮 Future'][i]} — ${p.card.name} ${p.card.reversed ? '(Reversed)' : ''}\nKeywords: ${p.card.keywords}`
  ).join('\n\n');

  try {
    const drawResultImage = await mergeImages(drawnCardsImages)
  
    await ctx.replyWithPhoto(Input.fromBuffer(drawResultImage), {
      caption: drawText
    })
  } catch (error) {
    console.log(`Error merging images ${error}`)
  }
});

/** Very basic error handler */
bot.catch((err, ctx) => {
  console.error(`Bot error for ${ctx.updateType}`, err);
});


// ===== WEBHOOK SETUP FOR RENDER =====
const app = express();
app.use(cors())
app.use(express.json());

const PORT = process.env.PORT || 3000;
const webhookPath = `/bot${botToken}`;
const webhookUrl = process.env.RENDER_EXTERNAL_URL + webhookPath || `http://localhost:3000${webhookPath}`;

// Set the webhook URL in Telegram
await bot.telegram.setWebhook(webhookUrl);

// Route to receive updates from Telegram
app.post(webhookPath, async (req, res) => {
  try {    
    await bot.handleUpdate(req.body);
    res.sendStatus(200);
  } catch (err) {
    console.error('Error handling update', err);
    res.sendStatus(500);
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}, webhook URL: ${webhookUrl}`);
});
