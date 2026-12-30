import "dotenv/config";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import http from "node:http";

const logger = pino({ level: "silent" });
const GROUP_ID = (process.env.TARGET_GROUP_ID || "").trim();
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
const MODEL = process.env.MODEL || "llama-3.3-70b-versatile";
const MAX_WORDS = Number(process.env.MAX_ANSWER_WORDS || 25);
const SEARCH_TIMEOUT = Number(process.env.SEARCH_TIMEOUT_MS || 1800);
const AI_TIMEOUT = Number(process.env.AI_TIMEOUT_MS || 2500);
const DRY_RUN = (process.env.DRY_RUN || "false").toLowerCase() === "true";
const PORT = Number(process.env.PORT || 3000);

if (!GROQ_API_KEY) console.warn("⚠️ GROQ_API_KEY is missing. Add it in the host's environment variables.");
if (!TAVILY_API_KEY) console.warn("⚠️ TAVILY_API_KEY is missing. Current-information answers may be limited.");

const recent = new Map();
const context = new Map();
let whatsappStatus = "Starting";
let reconnectTimer = null;
let reconnectAttempts = 0;
let isConnecting = false;
let stopReconnect = false;

// A tiny status/wake page. Visiting it wakes a sleeping Render web service;
// it does not itself restore WhatsApp. The WhatsApp client reconnects below.
const server = http.createServer((req, res) => {
  if (req.url === "/health" || req.url === "/status") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ service: "QuickFact", serviceStatus: "running", whatsapp: whatsappStatus }));
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QuickFact</title><style>body{font:16px Arial,sans-serif;max-width:520px;margin:12vh auto;padding:24px;color:#17202a}main{border:1px solid #ddd;border-radius:16px;padding:24px}button{padding:12px 18px;border:0;border-radius:8px;background:#1769e0;color:white;font-size:16px}small{color:#555}</style><main><h1>QuickFact</h1><p>Your QuickFact service is running.</p><p><b>WhatsApp status:</b> ${escapeHtml(whatsappStatus)}</p><button onclick="location.reload()">Refresh status</button><p><small>Opening this page can wake a sleeping service. WhatsApp may need additional time to reconnect.</small></p></main></html>`);
});
server.listen(PORT, "0.0.0.0", () => console.log(`🌐 QuickFact status page listening on port ${PORT}`));

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function isQuestion(text) {
  const t = text.trim();
  if (t.length < 8 || t.length > 700) return false;
  if (/^(hi|hello|good morning|good afternoon|good evening|thanks|thank you|lol|😂|🤣)\b/i.test(t)) return false;
  const hasQuestionMark = t.includes("?");
  const startsQuestion = /^(who|what|when|where|why|how|which|whose|whom|is|are|was|were|does|do|did|can|could|would|will|has|have)\b/i.test(t);
  const factualCue = /\b(define|meaning of|capital of|population|current price|latest|statistics|percentage|how many|how much|formula|discovered|invented|founded|president of|prime minister|currency of)\b/i.test(t);
  return hasQuestionMark || startsQuestion || factualCue;
}

function needsFreshInfo(text) {
  return /\b(current|currently|latest|today|now|this year|2026|2025|recent|population|price|exchange rate|statistics|ranking|score|president|prime minister|election|market)\b/i.test(text);
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })
    ]);
  } finally { clearTimeout(timer); }
}

async function searchWeb(query) {
  if (!TAVILY_API_KEY) return "";
  const response = await withTimeout(fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: TAVILY_API_KEY, query, search_depth: "basic", max_results: 3, include_answer: true })
  }), SEARCH_TIMEOUT);
  if (!response.ok) throw new Error(`Search HTTP ${response.status}`);
  const data = await response.json();
  const snippets = (data.results || []).slice(0, 3).map(x => `${x.title}: ${x.content}`).join("\n");
  return [data.answer || "", snippets].filter(Boolean).join("\n").slice(0, 4500);
}

async function askAI(question, webContext, priorContext) {
  if (!GROQ_API_KEY) return null;
  const system = `You are a fast factual WhatsApp group assistant. Answer only factual/knowledge questions. Use a natural, ordinary human tone. Give the shortest direct answer that fully answers the question, usually one sentence and no more than ${MAX_WORDS} words. No greeting, preamble, follow-up offer, filler, or unnecessary explanation. If a fact is uncertain or sources conflict, say so briefly; never invent a number. For current facts, prioritize supplied web results and state the year when relevant.`;
  const response = await withTimeout(fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${GROQ_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL, temperature: 0.2, max_tokens: 100,
      messages: [
        { role: "system", content: system },
        ...(priorContext ? [{ role: "user", content: `Recent group context:\n${priorContext}` }] : []),
        ...(webContext ? [{ role: "user", content: `Web results (use only if relevant):\n${webContext}` }] : []),
        { role: "user", content: question }
      ]
    })
  }), AI_TIMEOUT);
  if (!response.ok) throw new Error(`AI HTTP ${response.status}`);
  const data = await response.json();
  return data.choices?.[0]?.message?.content?.trim() || null;
}

function cleanAnswer(answer) {
  return (answer || "").replace(/^["'\s]+|["'\s]+$/g, "").replace(/\n{2,}/g, "\n").trim();
}

async function handleMessages(sock, messages, type) {
  if (type !== "notify") return;
  for (const msg of messages) {
    const jid = msg.key?.remoteJid;
    if (!jid || !jid.endsWith("@g.us") || msg.key?.fromMe) continue;
    const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || "";
    if (!text) continue;
    if (!GROUP_ID) {
      console.log(`GROUP FOUND: ${jid} | ${text.slice(0, 80)}`);
      continue;
    }
    if (jid !== GROUP_ID || !isQuestion(text)) continue;

    const key = `${jid}:${text.toLowerCase().replace(/\W/g, "").slice(0, 120)}`;
    const now = Date.now();
    if (recent.has(key) && now - recent.get(key) < 120000) continue;
    recent.set(key, now);

    const previous = context.get(jid) || [];
    const priorContext = previous.slice(-5).join("\n");
    previous.push(`Message: ${text}`);
    context.set(jid, previous.slice(-8));

    console.log("Question detected:", text);
    try {
      let webContext = "";
      if (needsFreshInfo(text)) {
        try { webContext = await searchWeb(text); }
        catch (e) { console.warn("Web search skipped:", e.message); }
      }
      const answer = cleanAnswer(await askAI(text, webContext, priorContext));
      if (!answer) continue;
      console.log("Answer:", answer);
      if (!DRY_RUN) await sock.sendMessage(jid, { text: answer }, { quoted: msg });
    } catch (e) { console.warn("Could not answer:", e.message); }
  }
}

function scheduleReconnect() {
  if (stopReconnect || reconnectTimer) return;
  reconnectAttempts += 1;
  const delay = Math.min(30000, 2000 * (2 ** Math.min(reconnectAttempts - 1, 4)));
  whatsappStatus = `Reconnecting in ${Math.round(delay / 1000)}s`;
  console.log(`🔄 WhatsApp reconnect scheduled in ${Math.round(delay / 1000)} seconds.`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWhatsApp().catch(err => {
      console.error("Reconnect attempt failed:", err);
      scheduleReconnect();
    });
  }, delay);
}

async function connectWhatsApp() {
  if (isConnecting || stopReconnect) return;
  isConnecting = true;
  whatsappStatus = "Connecting";
  try {
    fs.mkdirSync("./auth_info", { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState("./auth_info");
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
      version, auth: state, logger, printQRInTerminal: true,
      browser: ["QuickFact Assistant", "Chrome", "1.0.0"],
      markOnlineOnConnect: false, syncFullHistory: false
    });
    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      handleMessages(sock, messages, type).catch(err => console.error("Message handler error:", err));
    });
    sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
      if (qr) console.log("📱 Scan the QR using WhatsApp > Linked devices > Link a device.");
      if (connection === "connecting") whatsappStatus = "Connecting";
      if (connection === "open") {
        reconnectAttempts = 0;
        whatsappStatus = "Connected";
        console.log("✅ WhatsApp connected.");
        if (!GROUP_ID) console.log("⚠️ TARGET_GROUP_ID is blank. The bot will list groups but will not answer until you set one.");
      }
      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log("WhatsApp connection closed:", code);
        if (code === DisconnectReason.loggedOut) {
          whatsappStatus = "Logged out — scan a new QR code";
          stopReconnect = true;
          console.log("Logged out. Remove auth_info and link again.");
        } else {
          whatsappStatus = "Disconnected";
          scheduleReconnect();
        }
      }
    });
  } finally {
    isConnecting = false;
  }
}

connectWhatsApp().catch(err => {
  console.error("Startup error:", err);
  scheduleReconnect();
});

process.on("SIGTERM", () => {
  console.log("Stopping QuickFact...");
  if (reconnectTimer) clearTimeout(reconnectTimer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
