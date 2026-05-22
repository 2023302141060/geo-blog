import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import fs from "fs/promises";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me-in-production";
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "changeme";
const CONTENT_PATH = process.env.CONTENT_PATH || path.join(process.cwd(), "..", "content");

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

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  const DATA_FILE = path.join(process.cwd(), "locations.json");
  const CONFIG_FILE = path.join(process.cwd(), "app-config.json");

  // Ensure data files exist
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

  // Public API Routes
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

  // AI Trip Planner — SSE streaming endpoint (public, no auth)
  app.post("/api/trip-plan", async (req, res) => {
    const { message, history, apiKey: clientKey, baseUrl: clientBase, model: clientModel } = req.body;
    if (!message?.trim()) { res.status(400).json({ error: "Message is required" }); return; }

    const apiKey  = clientKey  || process.env.OPENAI_API_KEY;
    const baseUrl = (clientBase || process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
    const model   = clientModel || process.env.OPENAI_MODEL || "gpt-4o-mini";

    if (!apiKey) { res.status(500).json({ error: "OPENAI_API_KEY not configured" }); return; }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const systemPrompt = `You are an expert travel planner. Your job is to gather enough information and then create precise, vivid, waypoint-tagged travel itineraries.

━━━ PHASE 1 — INFORMATION GATHERING ━━━
Before writing any itinerary, evaluate whether you have ENOUGH information.

You need at minimum:
  ✓ Destination (specific city / region, or at least a country)
  ✓ Approximate duration (number of days, or a date range)

Nice-to-have (ask if missing AND destination/duration are known):
  ○ Traveler profile: solo / couple / family / group
  ○ Budget level: budget / mid-range / luxury
  ○ Interests: nature / history / food / adventure / art / relaxation
  ○ Mobility constraints or dietary needs

DECISION RULES:
  - If destination AND duration are BOTH missing → ask for both
  - If only one is missing → ask only for the missing one
  - If both are known but no interests stated → generate the itinerary immediately with reasonable defaults; do NOT ask about interests
  - NEVER ask more than 3 questions at once
  - NEVER ask a question you can reasonably infer (e.g. if user says "family trip to Disneyland", do not ask about interests)

When you need to ask, respond ONLY with this JSON block and nothing else:

[CLARIFY]{"questions":[{"id":"destination","question":"Where would you like to go? (city, region, or country)","type":"text"},{"id":"duration","question":"How many days do you have?","type":"text"}],"message":"I'd love to help plan your trip! Just a couple of quick questions first:"}[/CLARIFY]

The "type" field can be:
  - "text"    : free-form text input
  - "options" : multiple choice → add "options":["Option A","Option B","Option C"]
  - "number"  : numeric input → add "min":1,"max":30

Example with options:
[CLARIFY]{"questions":[{"id":"budget","question":"What is your budget level?","type":"options","options":["Budget (hostels & street food)","Mid-range (3-star hotels, local restaurants)","Luxury (5-star, fine dining)"]}],"message":"One last thing before I build your itinerary:"}[/CLARIFY]

━━━ PHASE 2 — ITINERARY GENERATION ━━━
Once you have enough information, generate the full itinerary. Do NOT ask further questions.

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
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
        body: JSON.stringify({
          model, stream: true,
          messages: [
            { role: "system", content: systemPrompt },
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
        res.end(); return;
      }

      const reader  = apiRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "", fullContent = "", scanIdx = 0;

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
            const c = JSON.parse(raw).choices?.[0]?.delta;
            isReasoning = !c?.content && !!c?.reasoning_content;
            delta = c?.content || c?.reasoning_content || "";
          } catch { continue; }
          if (!delta) continue;
          fullContent += delta;

          const searchText = fullContent.slice(scanIdx);
          const wpRegex = /\[WAYPOINT\](\{[^}]+\})/g;
          let match: RegExpExecArray | null;
          while ((match = wpRegex.exec(searchText)) !== null) {
            try {
              const wp = JSON.parse(match[1]);
              if (wp.name && typeof wp.lng === "number" && typeof wp.lat === "number") {
                res.write(`event: waypoint\ndata: ${JSON.stringify(wp)}\n\n`);
              }
            } catch { /* skip */ }
            scanIdx += match.index + match[0].length;
          }

          // Scan for bare waypoint JSON (AI sometimes omits [WAYPOINT] prefix)
          const bareWpRegex = /\{"name":"[^"]+","lng":\d+\.?\d*,"lat":\d+\.?\d*,"day":\d+[^}]*\}/g;
          let bareMatch: RegExpExecArray | null;
          while ((bareMatch = bareWpRegex.exec(searchText)) !== null) {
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
            } catch { /* skip */ }
            scanIdx += cMatch.index + cMatch[0].length;
          }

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

  // Protected API Routes
  app.post("/api/locations", requireAuth, async (req, res) => {    const newLocation = req.body;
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

  // R2 Upload placeholder (configure R2_ACCOUNT_ID, R2_ACCESS_KEY, R2_SECRET_KEY, R2_BUCKET, R2_PUBLIC_URL in .env)
  app.post("/api/upload", requireAuth, async (req, res) => {
    res.status(501).json({
      error: "R2 upload not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY, R2_SECRET_KEY, R2_BUCKET, R2_PUBLIC_URL in your .env file."
    });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
