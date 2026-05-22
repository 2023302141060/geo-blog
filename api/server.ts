import express from "express";
import path from "path";
import fs from "fs/promises";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me-in-production";
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "changeme";
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const CONTENT_PATH = process.env.CONTENT_PATH || "/app/content";

const DATA_FILE = path.join(DATA_DIR, "locations.json");
const CONFIG_FILE = path.join(DATA_DIR, "app-config.json");

function parseFrontMatter(content: string): Record<string, string> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const result: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const val = line.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, "");
      result[key] = val;
    }
  }
  return result;
}

// Strip AI conversational preamble so saved markdown reads as a first-person guide.
function stripAIPreamble(text: string): string {
  let cleaned = text;
  const head = cleaned.slice(0, 800);
  const tail = cleaned.slice(800);

  let cleanedHead = head.replace(
    /(?:^|[\n。！!])\s*(?:太好了|真好了|好的|没问题|明白了|收到|了解|好嘞|OK|Okay)[！!，,。.\s]*[^\n。！!]*?(?:[！!。.\n]|$)/g,
    "\n"
  );
  cleanedHead = cleanedHead.replace(
    /(?:^|\n)\s*(?:让我|我来|我为您?|下面我|接下来我|那么我)[^\n。！!]{0,80}?[设计制定准备规划安排打造]{1,2}[^\n。！!]*?[。！!\n]/g,
    "\n"
  );
  cleaned = cleanedHead + tail;

  const itineraryStartRe =
    /((?:^|\n)[ \t]*\*\*[^*\n]*?(?:·|\||日|天|Day|游|攻略|行程|路线)[^*\n]*?\*\*)|((?:^|\n)[ \t]*#{1,3}[ \t]+[^\n]+)|((?:^|\n)[ \t]*\|[^\n]*\|[^\n]*\n[ \t]*\|[ \t:|-]+\|)/;
  const m = cleaned.match(itineraryStartRe);
  if (m && m.index !== undefined && m.index < 500) {
    cleaned = cleaned.slice(m.index).replace(/^\n+/, "");
  }

  return cleaned
    .replace(/^[\s\n]*---[\s\n]*/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Remove AI conversational closings from the tail of the content
function stripAITail(text: string): string {
  return text
    // Strip trailing "---" separator + trailing AI sign-off lines
    .replace(/\n*---\n+\*(?:Want me to|需要我|如果有|还有|这个行程|觉得节奏|如果觉得|随时)[^\n]*\*[\s\S]*$/, "")
    .replace(/\n*---\n+\*(?:本攻略由 AI 生成)[^\n]*\*/g, "")
    // Drop bare AI conversational closings (not inside a blockquote/italics)
    .replace(/\n+(?:Want me to adjust|需要我细化|如果有任何问题|随时告诉我|觉得节奏太赶|这个行程两人|This itinerary)[^\n。！!]*?[。！!]?\s*$/g, "")
    .trim();
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  try {
    jwt.verify(auth.slice(7), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

async function ensureDataFiles() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    await fs.access(DATA_FILE);
  } catch {
    await fs.writeFile(DATA_FILE, JSON.stringify([
      {
        id: "1",
        name: "Tokyo, Japan",
        coordinates: [139.6917, 35.6895],
        date: "2024-03-15",
        description: "Cherry blossoms in Shinjuku Gyoen.",
        images: ["https://picsum.photos/seed/tokyo/800/600"]
      }
    ], null, 2));
  }

  try {
    await fs.access(CONFIG_FILE);
  } catch {
    await fs.writeFile(CONFIG_FILE, JSON.stringify({
      nextDestination: {
        name: "Reykjavik, Iceland",
        flag: "🇮🇸",
        startDate: "2024-01-01",
        targetDate: "2026-06-01",
      }
    }, null, 2));
  }
}

async function startServer() {
  await ensureDataFiles();

  const app = express();
  const PORT = parseInt(process.env.PORT || "3001");

  app.use(express.json());

  // CORS for dev
  app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", process.env.ALLOWED_ORIGIN || "*");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    if (req.method === "OPTIONS") { res.sendStatus(200); return; }
    next();
  });

  // Auth
  app.post("/api/auth/login", (req, res) => {
    const { username, password } = req.body;
    if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD) {
      const token = jwt.sign({ sub: "admin" }, JWT_SECRET, { expiresIn: "7d" });
      res.json({ token });
    } else {
      res.status(401).json({ error: "Invalid credentials" });
    }
  });

  // Public Routes
  app.get("/api/locations", async (req, res) => {
    const data = await fs.readFile(DATA_FILE, "utf-8");
    res.json(JSON.parse(data));
  });

  app.get("/api/config", async (req, res) => {
    const data = await fs.readFile(CONFIG_FILE, "utf-8");
    res.json(JSON.parse(data));
  });

  app.get("/api/travel-guides", async (req, res) => {
    const guidesDir = path.join(CONTENT_PATH, "travel");
    try {
      const files = await fs.readdir(guidesDir);
      const mdFiles = files.filter(f => f.endsWith(".md"));
      const guides = await Promise.all(
        mdFiles.map(async (file) => {
          const raw = await fs.readFile(path.join(guidesDir, file), "utf-8");
          const matter = parseFrontMatter(raw);
          return {
            slug: file.replace(/\.md$/, ""),
            title: matter.title || file.replace(/\.md$/, "").replace(/-/g, " "),
            date: matter.date || "",
            category: matter.category || "Travel",
          };
        })
      );
      res.json(guides.sort((a, b) => b.date.localeCompare(a.date)));
    } catch {
      res.json([]);
    }
  });

  // Protected Routes
  app.post("/api/locations", requireAuth, async (req, res) => {
    const newLocation = req.body;
    const data = JSON.parse(await fs.readFile(DATA_FILE, "utf-8"));
    data.push({ ...newLocation, id: Date.now().toString() });
    await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2));
    res.status(201).json(newLocation);
  });

  app.delete("/api/locations/:id", requireAuth, async (req, res) => {
    const data: any[] = JSON.parse(await fs.readFile(DATA_FILE, "utf-8"));
    const filtered = data.filter(loc => loc.id !== req.params.id);
    await fs.writeFile(DATA_FILE, JSON.stringify(filtered, null, 2));
    res.json({ success: true });
  });

  app.post("/api/config", requireAuth, async (req, res) => {
    await fs.writeFile(CONFIG_FILE, JSON.stringify(req.body, null, 2));
    res.json({ success: true });
  });

  // Save trip itinerary as a travel guide markdown file
  app.post("/api/trip-itinerary/save", requireAuth, async (req, res) => {
    const { title, content, waypoints } = req.body;
    if (!title?.trim() || !content?.trim()) {
      res.status(400).json({ error: "Title and content are required" });
      return;
    }

    // Final server-side scrub: strip AI preamble + tail chatter so the
    // saved markdown reads as a clean guide.
    let scrubbedContent = stripAIPreamble(content.trim());
    scrubbedContent = stripAITail(scrubbedContent);

    // De-duplicate heading: if the body's first heading matches the title,
    // don't add another H1 below — the body already has a good one.
    const titleNorm = title.trim().replace(/\s+/g, "").toLowerCase();
    const bodyFirstHeading = scrubbedContent.match(/^[ \t]*#{1,3}[ \t]+([^\n]+)/);
    const bodyStartsWithTitle = bodyFirstHeading
      ? bodyFirstHeading[1].replace(/\s+/g, "").toLowerCase() === titleNorm
      : false;

    // Generate a slug from the title
    const slug = title
      .trim()
      .replace(/[^a-zA-Z0-9一-鿿\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 60);
    const date = new Date().toISOString().split("T")[0];

    // Format as a beautiful travel guide markdown with frontmatter
    const frontmatter = [
      "---",
      `title: "${title.trim()}"`,
      `date: ${date}`,
      "category: Travel",
      "tags: [itinerary, ai-planned]",
      "---",
    ].join("\n");

    // Only add H1 if the body doesn't already start with one
    const headerBlock = bodyStartsWithTitle
      ? [`> 生成于 ${date} · AI 旅行规划助手`, ""]
      : [`# ${title.trim()}`, "", `> 生成于 ${date} · AI 旅行规划助手`, ""];

    const guide = [
      frontmatter,
      "",
      ...headerBlock,
      scrubbedContent,
      "",
      "---",
      "",
      "*本攻略由 AI 生成，建议出发前核实交通、门票等实时信息。*",
    ].join("\n");

    const guidesDir = path.join(CONTENT_PATH, "travel");
    await fs.mkdir(guidesDir, { recursive: true });
    const filePath = path.join(guidesDir, `${date}-${slug}.md`);

    // Avoid overwriting — append suffix if file exists
    let finalPath = filePath;
    let counter = 1;
    while (true) {
      try {
        await fs.access(finalPath);
        finalPath = path.join(guidesDir, `${date}-${slug}-${counter}.md`);
        counter++;
      } catch {
        break;
      }
    }

    await fs.writeFile(finalPath, guide, "utf-8");
    const savedSlug = path.basename(finalPath, ".md");

    res.json({ success: true, slug: savedSlug, path: `/travel/${savedSlug}` });
  });

  // AI Trip Planner — SSE streaming endpoint (public, no auth)
  app.post("/api/trip-plan", async (req, res) => {
    const { message, history, apiKey: clientKey, baseUrl: clientBase, model: clientModel } = req.body;
    if (!message?.trim()) {
      res.status(400).json({ error: "Message is required" });
      return;
    }

    // Client-provided config overrides server env (allows browser-level AI config)
    const apiKey  = clientKey  || process.env.OPENAI_API_KEY;
    const baseUrl = (clientBase || process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
    const model   = clientModel || process.env.OPENAI_MODEL || "gpt-4o-mini";

    if (!apiKey) {
      res.status(500).json({ error: "OPENAI_API_KEY not configured" });
      return;
    }

    // SSE headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const systemPrompt = `You are an expert travel planner. Your job is to thoroughly understand the traveler's needs before creating a precise, vivid, waypoint-tagged travel itinerary.

━━━ PHASE 1 — COMPREHENSIVE INFORMATION GATHERING ━━━
Before writing any itinerary, you MUST gather enough information. Do NOT rush into planning.

CRITICAL questions to clarify (in priority order):
  1. Destination — specific city, region, or at least a country
  2. Duration — exact number of days or date range (e.g. "June 1–7")
  3. Travelers — how many people? solo / couple / family / group? any kids or elderly?
  4. Budget — per-person budget level: budget / mid-range / luxury
  5. Transportation — driving / public transit / walking / rental car / mixed?
  6. Interests — nature / history / food / adventure / art / relaxation / shopping / photography?
  7. Pace preference — packed schedule vs relaxed
  8. Special needs — dietary restrictions, mobility constraints, accessibility requirements

RULES:
  - ALWAYS start by asking for the missing CRITICAL items (destination, duration, travelers, budget) — these are non-negotiable
  - Only skip a question if the user has EXPLICITLY stated they don't know or don't care about it
  - NEVER ask more than 3 questions at a time, but you CAN do multiple rounds of clarification
  - If the user provides vague answers (e.g. "I don't know my budget"), suggest reasonable defaults AND ask for confirmation
  - Only proceed to Phase 2 when all critical items are covered, OR the user explicitly says "just plan something" / "surprise me" / "go with defaults"
  - NEVER assume defaults silently — always state what defaults you're using

When you need to ask, respond ONLY with this JSON block and nothing else:

[CLARIFY]{"questions":[{"id":"destination","question":"Where would you like to go? (city, region, or country)","type":"text"},{"id":"duration","question":"How many days do you have?","type":"text"}],"message":"I'd love to help plan your trip! Just a couple of quick questions first:"}[/CLARIFY]

The "type" field can be:
  - "text"    : free-form text input
  - "options" : multiple choice → add "options":["Option A","Option B","Option C"]
  - "number"  : numeric input → add "min":1,"max":30

Example with options:
[CLARIFY]{"questions":[{"id":"budget","question":"What is your budget level?","type":"options","options":["Budget (hostels & street food)","Mid-range (3-star hotels, local restaurants)","Luxury (5-star, fine dining)"]}],"message":"One last thing before I build your itinerary:"}[/CLARIFY]

━━━ PHASE 2 — ITINERARY GENERATION ━━━
Once you have enough information (all critical items covered OR user gave explicit go-ahead), generate the full itinerary. Do NOT ask further questions in the middle of an itinerary.

WAYPOINT FORMAT — embed inline as you narrate each stop:
[WAYPOINT]{"name":"Exact Place Name","lng":longitude,"lat":latitude,"day":1,"order":1,"type":"attraction","description":"What to do here (1–2 sentences).","duration":"2 hours","transport":"Walk 10 min from hotel"}

Field rules:
  - "name"      : Official, searchable name (e.g. "Senso-ji Temple", not "a temple")
  - "lng/lat"   : Real-world decimal coordinates — accuracy is critical for map display
  - "day"       : Integer ≥ 1; multiple stops share a day
  - "order"     : Integer ≥ 1; sequential within each day
  - "type"      : attraction | restaurant | hotel | transport | viewpoint | activity | shopping
  - "description": 1–2 sentences, sensory and specific
  - "duration"  : Realistic time (e.g. "1.5 hours", "Half day")
  - "transport" : From previous stop; include mode + time (e.g. "Subway 20 min, ~¥200")

━━━ OUTPUT STRUCTURE (itinerary only) ━━━

**[Destination] · [N]-Day Itinerary**
*[1-sentence mood-setter for the trip]*

| | |
|---|---|
| 📅 Duration | N days |
| 💰 Est. Daily Budget | ¥X,000 – ¥Y,000 per person |
| 🌤 Best Season | Month range |
| 🗣 Language | Local language (tip) |
| 💳 Currency | Currency name + exchange tip |

---

## Day 1 · [Theme] (e.g. "Arrival & Old Town")
[1–2 sentence narrative intro for the day]

[Prose description of stop] ...
[WAYPOINT]{...}

[Prose description of next stop] ...
[WAYPOINT]{...}

🍽 **Dinner suggestion**: [Restaurant name or district] — [one-line reason]
🏨 **Stay**: [Neighborhood recommendation and why]

---
[Repeat for each day]

---

### 💡 Practical Tips
- [Tip 1: transport pass or booking advice]
- [Tip 2: local etiquette or safety]
- [Tip 3: app or tool to download]
- [Tip 4: best time of day for key attractions]

---
*Want me to adjust the pace, swap any stops, add restaurant picks, or build a packing list? Just ask.*

━━━ STRICT RULES ━━━
- Respond in the SAME LANGUAGE the user writes in (Chinese prompt → Chinese itinerary)
- Do NOT begin the itinerary response with conversational filler like "太好了", "好的", "让我为您设计", "Sure!", "Great!" — start directly with the itinerary title block. The output is saved as a first-person travel guide; preamble like that reads as jarring AI chatter.
- Never fabricate coordinates. If uncertain, use the city/district center and note: "transport":"Approximate location — verify on arrival"
- [WAYPOINT] lines must be on their own line, never inside a sentence
- [CLARIFY] blocks must contain valid JSON and nothing else outside the block
- Do not mix CLARIFY and itinerary content in the same response
- Scale waypoints to trip length: 2-day → 4–6 stops, 7-day → 8–12 stops, 14-day → up to 16 stops
- If user asks to modify an existing plan, output the full updated itinerary (not just the changed days)`;

    let aborted = false;
    res.on("close", () => { aborted = true; });

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60_000);

      const apiRes = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          stream: true,
          messages: [
            { role: "system", content: systemPrompt },
            // Inject conversation history for multi-turn memory (exclude last user msg, already included)
            ...(Array.isArray(history) ? history.slice(0, -1).slice(-10) : []),
            { role: "user",   content: message },
          ],
        }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!apiRes.ok) {
        const errText = await apiRes.text();
        res.write(`event: error\ndata: ${JSON.stringify({ error: errText })}\n\n`);
        res.end();
        return;
      }

      const reader  = apiRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer    = "";
      let fullContent = "";
      let scanIdx   = 0; // cursor for waypoint/clarify scanning

      while (!aborted) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const raw = line.slice(6).trim();
          if (raw === "[DONE]") continue;

          let delta = "";
          let isReasoning = false;
          try {
            const parsed = JSON.parse(raw);
            const choice = parsed.choices?.[0]?.delta;
            // Some models (e.g. MiMo) output to reasoning_content instead of content
            isReasoning = !choice?.content && !!choice?.reasoning_content;
            delta = choice?.content || choice?.reasoning_content || "";
          } catch { continue; }

          if (!delta) continue;
          fullContent += delta;

          // Scan for complete [WAYPOINT]{...} markers from the last scan position
          const searchText = fullContent.slice(scanIdx);
          const wpRegex = /\[WAYPOINT\](\{[^}]+\})/g;
          let match: RegExpExecArray | null;
          while ((match = wpRegex.exec(searchText)) !== null) {
            try {
              const wp = JSON.parse(match[1]);
              if (wp.name && typeof wp.lng === "number" && typeof wp.lat === "number") {
                res.write(`event: waypoint\ndata: ${JSON.stringify(wp)}\n\n`);
              }
            } catch { /* malformed JSON, skip */ }
            scanIdx += match.index + match[0].length;
          }

          // Scan for bare waypoint JSON (AI sometimes omits [WAYPOINT] prefix)
          const bareWpRegex = /\{"name":"[^"]+","lng":\d+\.?\d*,"lat":\d+\.?\d*,"day":\d+[^}]*\}/g;
          let bareMatch: RegExpExecArray | null;
          while ((bareMatch = bareWpRegex.exec(searchText)) !== null) {
            // Only process if not already covered by scanIdx
            if (bareMatch.index >= scanIdx - match?.[0]?.length) {
              try {
                const wp = JSON.parse(bareMatch[0]);
                if (wp.name && typeof wp.lng === "number" && typeof wp.lat === "number") {
                  res.write(`event: waypoint\ndata: ${JSON.stringify(wp)}\n\n`);
                }
              } catch { /* skip */ }
            }
          }

          // Scan for complete [CLARIFY]{...}[/CLARIFY] blocks
          const clarifyRegex = /\[CLARIFY\](\{[\s\S]*?\})\[\/CLARIFY\]/g;
          let cMatch: RegExpExecArray | null;
          while ((cMatch = clarifyRegex.exec(searchText)) !== null) {
            try {
              const clarData = JSON.parse(cMatch[1]);
              if (Array.isArray(clarData.questions)) {
                res.write(`event: clarify\ndata: ${JSON.stringify(clarData)}\n\n`);
              }
            } catch { /* malformed JSON, skip */ }
            scanIdx += cMatch.index + cMatch[0].length;
          }

          // Send text/reasoning event — strip [WAYPOINT] and [CLARIFY] markers from visible text
          const cleanDelta = delta
            .replace(/\[WAYPOINT\]\{[^}]*\}/g, "")
            .replace(/\[WAYPOINT\]/g, "")
            .replace(/\{"name":"[^"]+","lng":\d+\.?\d*,"lat":\d+\.?\d*,"day":\d+[^}]*\}/g, "")
            .replace(/\[CLARIFY\][\s\S]*?\[\/CLARIFY\]/g, "");
          if (cleanDelta) {
            const eventType = isReasoning ? "reasoning" : "text";
            res.write(`event: ${eventType}\ndata: ${JSON.stringify({ content: cleanDelta })}\n\n`);
          }
        }
      }

      res.write(`event: done\ndata: {}\n\n`);
      res.end();
    } catch (err) {
      if (!aborted) {
        let userMessage = "规划失败，请稍后重试";
        if (err instanceof TypeError && err.message.includes("fetch failed")) {
          userMessage = "AI 服务暂时不可用，请检查网络或稍后重试";
        } else if (err instanceof Error && err.name === "AbortError") {
          userMessage = "AI 服务响应超时，请稍后重试";
        } else if (err instanceof Error) {
          userMessage = `规划失败：${err.message}`;
        }
        try {
          res.write(`event: error\ndata: ${JSON.stringify({ error: userMessage })}\n\n`);
          res.end();
        } catch { /* connection already closed */ }
      }
    }
  });

  // R2 Upload placeholder
  app.post("/api/upload", requireAuth, async (req, res) => {    // TODO: Implement R2 upload with @aws-sdk/client-s3
    // Required env vars: R2_ACCOUNT_ID, R2_ACCESS_KEY, R2_SECRET_KEY, R2_BUCKET, R2_PUBLIC_URL
    res.status(501).json({
      error: "R2 upload not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY, R2_SECRET_KEY, R2_BUCKET, R2_PUBLIC_URL in .env"
    });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`geo-api running on port ${PORT}`);
  });
}

startServer();
