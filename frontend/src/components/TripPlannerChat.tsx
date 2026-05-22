import { useState, useRef, useEffect, useCallback, Component, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "motion/react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Send, X, Loader2, MapPin, Route, Sparkles,
  Settings, ChevronLeft, ChevronRight, CheckCircle2, AlertCircle, Wifi,
  Trash2, MessageSquare, Plus, RotateCcw, Bookmark, BookmarkCheck, LogIn,
} from "lucide-react";
import { TripWaypoint } from "@/src/types";
import { MapRef } from "./MapContainer";
import { isAuthenticated, authFetch } from "@/src/lib/auth";

const MAPBOX_TOKEN =
  import.meta.env.VITE_MAPBOX_ACCESS_TOKEN ||
  (process.env as any).VITE_MAPBOX_ACCESS_TOKEN;

const STORAGE_KEY = "geo_trip_sessions";
const CONFIG_KEY  = "geo_trip_config";

// ── Types ──────────────────────────────────────────────────────────────────

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  waypoints?: TripWaypoint[];
  reasoning?: string;
  clarifyQuestions?: ClarifyData["questions"];
  saved?: boolean;
}

interface ClarifyData {
  questions: { id: string; question: string; type: string; options?: string[] }[];
  message?: string;
}

interface TripSession {
  id: string;
  title: string;
  createdAt: number;
  messages: ChatMessage[];
  waypoints: TripWaypoint[];
  routeCoords?: [number, number][];
}

interface AIConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

interface TripPlannerChatProps {
  mapRef: React.RefObject<MapRef | null>;
  onClose: () => void;
}

type PanelView = "chat" | "history" | "settings";

// ── Storage helpers ────────────────────────────────────────────────────────

function loadSessions(): TripSession[] {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"); }
  catch { return []; }
}
function saveSessions(s: TripSession[]) {
  // Keep latest 20 sessions
  localStorage.setItem(STORAGE_KEY, JSON.stringify(s.slice(-20)));
}
function loadConfig(): AIConfig {
  try {
    const c = JSON.parse(localStorage.getItem(CONFIG_KEY) || "{}");
    return {
      apiKey:  c.apiKey  || "",
      baseUrl: c.baseUrl || "",
      model:   c.model   || "",
    };
  } catch {
    return { apiKey: "", baseUrl: "", model: "" };
  }
}
function saveConfig(c: AIConfig) {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(c));
}

// ── Content helpers ────────────────────────────────────────────────────────

function cleanContent(text: string): string {
  return text
    // Strip [WAYPOINT]{...} markers
    .replace(/\[WAYPOINT\]\{[^}]*\}/g, "")
    .replace(/\[WAYPOINT\]/g, "")
    // Strip bare waypoint JSON objects (AI sometimes omits [WAYPOINT] prefix)
    .replace(/\{"name":"[^"]+","lng":\d+\.?\d*,"lat":\d+\.?\d*,"day":\d+[^}]*\}/g, "")
    // Strip [CLARIFY]...[/CLARIFY] blocks
    .replace(/\[CLARIFY\][\s\S]*?\[\/CLARIFY\]/g, "")
    // Clean up leftover blank lines
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Strip AI conversational preamble so saved markdown reads as a first-person guide.
// Removes opening sentences like "太好了！现在信息已全...", "让我为您设计...", "好的，..."
// that the model emits before the actual itinerary.
function stripAIPreamble(text: string): string {
  let cleaned = text;

  // Markers that indicate "real itinerary starts here"
  const itineraryStartRe =
    /((?:^|\n)[ \t]*\*\*[^*\n]*?(?:·|\||日|天|Day|游|攻略|行程|路线)[^*\n]*?\*\*)|((?:^|\n)[ \t]*#{1,3}[ \t]+[^\n]+)|((?:^|\n)[ \t]*\|[^\n]*\|[^\n]*\n[ \t]*\|[ \t:|-]+\|)/;

  // 1) Drop conversational phrases anywhere they appear in the first ~600 chars
  const head = cleaned.slice(0, 800);
  const tail = cleaned.slice(800);
  const phraseRe =
    /(?:^|[\n。！!])\s*(?:太好了|真好了|好的|没问题|明白了|收到|了解|好嘞|OK|Okay)[！!，,。.\s]*[^\n。！!]*?(?:[！!。.\n]|$)/g;
  let cleanedHead = head.replace(phraseRe, "\n");
  // "让我为您..." / "我为您..." / "我来为您..." 这类自我介绍开场
  cleanedHead = cleanedHead.replace(
    /(?:^|\n)\s*(?:让我|我来|我为您?|下面我|接下来我|那么我)[^\n。！!]{0,80}?[设计制定准备规划安排打造]{1,2}[^\n。！!]*?[。！!\n]/g,
    "\n"
  );
  cleaned = cleanedHead + tail;

  // 2) If we can find a clear itinerary start near the top, drop everything before it
  const m = cleaned.match(itineraryStartRe);
  if (m && m.index !== undefined && m.index < 500) {
    cleaned = cleaned.slice(m.index).replace(/^\n+/, "");
  }

  // 3) Final tidy-up
  return cleaned
    .replace(/^[\s\n]*---[\s\n]*/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ── Trip Markdown renderer ─────────────────────────────────────────────────

class MarkdownErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() { return { hasError: true }; }
  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

function TripMarkdown({ content }: { content: string }) {
  const cleaned = cleanContent(content);
  if (!cleaned) return null;

  const fallback = (
    <p className="text-xs leading-relaxed text-white/70 whitespace-pre-wrap">{cleaned}</p>
  );

  return (
    <MarkdownErrorBoundary fallback={fallback}>
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        table: ({ children }) => (
          <table className="w-full text-xs my-3 border border-white/10 rounded-xl overflow-hidden">{children}</table>
        ),
        thead: ({ children }) => {
          // Hide empty header rows (AI overview tables often have | | | as first row)
          const text = String(children);
          const hasContent = text.replace(/\s/g, "").length > 10;
          return hasContent ? <thead className="bg-white/5">{children}</thead> : <thead className="hidden">{children}</thead>;
        },
        tbody: ({ children }) => <tbody>{children}</tbody>,
        tr: ({ children, ...props }) => {
          // Detect overview table rows (key-value with emoji in first cell)
          const cells = Array.isArray(children) ? children : [children];
          const firstCell = cells[0];
          const firstText = firstCell?.props?.children;
          const isKeyValue = typeof firstText === "string" && /^[📅💰🌤🗣💳✈️🏨🍽🚗]/u.test(firstText.trim());
          return <tr className={`border-b border-white/8 last:border-0 ${isKeyValue ? "bg-white/[0.02]" : ""}`} {...props}>{children}</tr>;
        },
        th: ({ children }) => (
          <th className="text-left text-amber-400/90 font-semibold py-2 px-2.5 text-[10px] uppercase tracking-wider">
            {children}
          </th>
        ),
        td: ({ children, ...props }) => {
          const text = typeof children === "string" ? children : "";
          // First column with emoji → label style
          const isLabel = /^[📅💰🌤🗣💳✈️🏨🍽🚗]/u.test(text.trim());
          if (isLabel) {
            return <td className="text-amber-300/80 font-medium py-2 px-2.5 text-xs whitespace-nowrap" {...props}>{children}</td>;
          }
          return <td className="text-white/70 py-2 px-2.5 text-xs leading-relaxed" {...props}>{children}</td>;
        },
        h2: ({ children }) => {
          const text = String(children);
          if (/Day\s*\d/i.test(text)) {
            return (
              <h2 className="text-sm font-bold text-amber-300 mt-3 mb-1.5 flex items-center gap-1.5">
                <span className="w-1 h-4 bg-amber-400 rounded-full flex-shrink-0" />
                {children}
              </h2>
            );
          }
          return <h2 className="text-sm font-bold text-white/90 mt-3 mb-1">{children}</h2>;
        },
        h3: ({ children }) => (
          <h3 className="text-xs font-bold text-white/80 mt-2 mb-1">{children}</h3>
        ),
        ul: ({ children }) => (
          <ul className="space-y-0.5 my-1 list-none pl-0">{children}</ul>
        ),
        ol: ({ children }) => (
          <ol className="space-y-0.5 my-1 list-decimal pl-4">{children}</ol>
        ),
        li: ({ children }) => {
          const text = String(children);
          const isSpecial = /^[🍽🏨🚗💡📍🎫⚠️🛍]/u.test(text);
          return (
            <li className={`text-xs leading-relaxed ${isSpecial ? "text-amber-200/80" : "text-white/60"}`}>
              {children}
            </li>
          );
        },
        p: ({ children }) => (
          <p className="text-xs leading-relaxed text-white/70 my-1">{children}</p>
        ),
        strong: ({ children }) => (
          <strong className="text-white/90 font-semibold">{children}</strong>
        ),
        em: ({ children }) => (
          <em className="text-white/50 italic">{children}</em>
        ),
        hr: () => <hr className="border-white/10 my-2" />,
        blockquote: ({ children }) => (
          <blockquote className="border-l-2 border-amber-400/30 pl-2 my-1 text-white/50 text-xs italic">
            {children}
          </blockquote>
        ),
      }}
    >
      {cleaned}
    </Markdown>
    </MarkdownErrorBoundary>
  );
}

// ── Thinking airplane animation ────────────────────────────────────────────

function ThinkingAirplane() {
  return (
    <motion.div
      className="flex items-center gap-3 px-4 py-3 bg-white/5 border border-white/10 rounded-2xl"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
    >
      {/* Pulsing glow ring + airplane */}
      <motion.div
        className="relative flex items-center justify-center"
        animate={{ scale: [1, 1.08, 1] }}
        transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut" }}
      >
        {/* Breathing glow background */}
        <motion.div
          className="absolute inset-0 w-8 h-8 -m-1 rounded-full"
          style={{ background: "rgba(245,158,11,0.12)" }}
          animate={{ scale: [1, 1.4, 1], opacity: [0.6, 0.15, 0.6] }}
          transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut" }}
        />
        <motion.div
          animate={{ x: [0, 10, 0], y: [0, -3, 0] }}
          transition={{ duration: 2, repeat: Infinity, ease: "easeInOut" }}
          className="relative z-10"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none"
               stroke="#f59e0b" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21.5 4s-2 .5-3.5 2L14.5 9.5
                     6.3 7.7c-.9-.2-1.9.3-2.5 1.1L2.5 11c-.3.6 0 1.2.5 1.5l5.5 2.5-3 3
                     -3-.5c-.5-.1-1 .2-1.2.7l-.8 1.5c-.2.5.2 1 .8 1l4.5 1 1 4.5
                     c.1.6.6.9 1 .8l1.5-.8c.5-.2.8-.7.7-1.2l-.5-3 3-3 2.5 5.5
                     c.3.5.9.8 1.5.5l2.2-1.3c.8-.6 1.3-1.6 1.1-2.5z"/>
          </svg>
        </motion.div>
      </motion.div>
      <div className="flex flex-col">
        <span className="text-xs text-amber-400/80 font-medium">AI 正在思考...</span>
        <motion.span
          className="text-[10px] text-white/30"
          animate={{ opacity: [0.3, 0.7, 0.3] }}
          transition={{ duration: 1.5, repeat: Infinity }}
        >
          正在规划最佳路线
        </motion.span>
      </div>
    </motion.div>
  );
}

// ── Collapsible user message block ──────────────────────────────────────────

function CollapsibleUserText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const threshold = 200;
  const isLong = text.length > threshold;

  return (
    <div>
      <p className="whitespace-pre-wrap">
        {isLong && !expanded ? text.slice(0, threshold) + "..." : text}
      </p>
      {isLong && (
        <button
          onClick={() => setExpanded(e => !e)}
          className="mt-1 text-[10px] text-amber-400/60 hover:text-amber-400/80 transition-colors"
        >
          {expanded ? "收起" : `展开全部 (${text.length} 字)`}
        </button>
      )}
    </div>
  );
}

// ── Collapsible reasoning block ────────────────────────────────────────────

function CollapsibleReasoning({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex justify-start mb-2">
      <div className="max-w-[85%] bg-amber-500/5 border border-amber-500/10 rounded-2xl overflow-hidden">
        <button
          onClick={() => setOpen(o => !o)}
          className="w-full flex items-center gap-2 px-3 py-2 text-[10px] text-amber-400/60 hover:text-amber-400/80 transition-colors"
        >
          <motion.div animate={{ rotate: open ? 90 : 0 }} transition={{ duration: 0.15 }}>
            <ChevronRight className="w-3 h-3" />
          </motion.div>
          <span>AI 推理过程</span>
          <span className="text-white/20">({text.length} chars)</span>
        </button>
        <AnimatePresence>
          {open && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="overflow-hidden"
            >
              <div className="px-3 pb-3 text-[11px] text-white/40 leading-relaxed max-h-48 overflow-y-auto">
                {text}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

// ── Route segment helper ───────────────────────────────────────────────────

async function fetchRouteSegment(
  from: TripWaypoint, to: TripWaypoint
): Promise<[number, number][]> {
  try {
    const url =
      `https://api.mapbox.com/directions/v5/mapbox/driving/` +
      `${from.lng},${from.lat};${to.lng},${to.lat}` +
      `?geometries=geojson&overview=full&access_token=${MAPBOX_TOKEN}`;
    const res  = await fetch(url);
    const data = await res.json();
    if (data.routes?.[0]?.geometry?.coordinates?.length)
      return data.routes[0].geometry.coordinates as [number, number][];
  } catch { /* fall through */ }
  return [[from.lng, from.lat], [to.lng, to.lat]];
}

// ── Settings panel ─────────────────────────────────────────────────────────

function SettingsPanel({ onBack }: { onBack: () => void }) {
  const [cfg, setCfg]         = useState<AIConfig>(loadConfig);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "err" | null>(null);
  const [testMsg, setTestMsg] = useState("");
  const [saved, setSaved]     = useState(false);

  const handleTest = async () => {
    setTesting(true); setTestResult(null); setTestMsg("");
    try {
      const baseUrl = (cfg.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
      const apiKey  = cfg.apiKey;
      if (!apiKey) { setTestResult("err"); setTestMsg("API Key 不能为空"); return; }

      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: cfg.model || "gpt-4o-mini",
          stream: false,
          max_tokens: 5,
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        setTestResult("ok"); setTestMsg("连接成功");
      } else {
        const txt = await res.text().catch(() => `HTTP ${res.status}`);
        setTestResult("err"); setTestMsg(txt.slice(0, 80));
      }
    } catch (e) {
      setTestResult("err"); setTestMsg((e as Error).message.slice(0, 80));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = () => {
    saveConfig(cfg);
    setSaved(true);
    setTimeout(() => setSaved(false), 1800);
  };

  const field = (label: string, key: keyof AIConfig, placeholder: string, type = "text") => (
    <div className="space-y-1.5">
      <label className="text-[10px] font-bold uppercase tracking-widest text-white/40">{label}</label>
      <input
        type={type}
        value={cfg[key]}
        onChange={e => setCfg(p => ({ ...p, [key]: e.target.value }))}
        placeholder={placeholder}
        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-sm text-white placeholder:text-white/25 focus:outline-none focus:border-amber-500/40 transition-colors"
      />
    </div>
  );

  return (
    <motion.div
      key="settings"
      initial={{ x: 32, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      exit={{ x: 32, opacity: 0 }}
      transition={{ type: "tween", duration: 0.18, ease: "easeOut" }}
      className="flex flex-col flex-1 min-h-0"
    >
      {/* Sub-header */}
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-white/5">
        <button onClick={onBack} className="p-1 rounded-lg hover:bg-white/10 transition-colors">
          <ChevronLeft className="w-4 h-4 text-white/50" />
        </button>
        <Settings className="w-3.5 h-3.5 text-white/40" />
        <span className="text-xs font-semibold text-white/60">AI 配置</span>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        <p className="text-[11px] text-white/30 leading-relaxed">
          此处配置优先级高于服务端 .env，仅保存在本地浏览器。
        </p>

        {field("API Key", "apiKey", "sk-... 或留空使用服务端配置", "password")}
        {field("Base URL", "baseUrl", "https://api.openai.com/v1（留空使用默认）")}
        {field("Model", "model", "gpt-4o-mini（留空使用默认）")}

        {/* Test result */}
        <AnimatePresence>
          {testResult && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              className={[
                "flex items-start gap-2 px-3 py-2 rounded-xl text-xs",
                testResult === "ok"
                  ? "bg-emerald-500/10 border border-emerald-500/20 text-emerald-300"
                  : "bg-red-500/10 border border-red-500/20 text-red-300",
              ].join(" ")}
            >
              {testResult === "ok"
                ? <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                : <AlertCircle  className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />}
              <span className="break-all">{testMsg}</span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Actions */}
      <div className="px-4 pb-4 pt-2 border-t border-white/5 flex gap-2">
        <button
          onClick={handleTest}
          disabled={testing}
          className="flex-1 flex items-center justify-center gap-1.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-medium text-white/60 transition-colors disabled:opacity-40"
        >
          {testing
            ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
            : <Wifi className="w-3.5 h-3.5" />}
          连接测试
        </button>
        <button
          onClick={handleSave}
          className={[
            "flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-bold transition-colors",
            saved
              ? "bg-emerald-500/20 border border-emerald-500/30 text-emerald-300"
              : "bg-amber-500 hover:bg-amber-400 text-white",
          ].join(" ")}
        >
          {saved ? <><CheckCircle2 className="w-3.5 h-3.5" />已保存</> : "保存配置"}
        </button>
      </div>
    </motion.div>
  );
}

// ── History panel ──────────────────────────────────────────────────────────

function HistoryPanel({
  sessions, currentId, onSelect, onNew, onDelete, onBack,
}: {
  sessions: TripSession[];
  currentId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onBack: () => void;
}) {
  return (
    <motion.div
      key="history"
      initial={{ x: 32, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      exit={{ x: 32, opacity: 0 }}
      transition={{ type: "tween", duration: 0.18, ease: "easeOut" }}
      className="flex flex-col flex-1 min-h-0"
    >
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-white/5">
        <button onClick={onBack} className="p-1 rounded-lg hover:bg-white/10 transition-colors">
          <ChevronLeft className="w-4 h-4 text-white/50" />
        </button>
        <MessageSquare className="w-3.5 h-3.5 text-white/40" />
        <span className="text-xs font-semibold text-white/60">历史对话</span>
        <button
          onClick={onNew}
          className="ml-auto flex items-center gap-1 px-2 py-1 bg-amber-500/10 border border-amber-500/20 rounded-full text-amber-300 text-[10px] hover:bg-amber-500/20 transition-colors"
        >
          <Plus className="w-3 h-3" />新建
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-1.5">
        {sessions.length === 0 && (
          <p className="text-center text-white/25 text-xs mt-8">暂无历史对话</p>
        )}
        {[...sessions].reverse().map(s => (
          <div
            key={s.id}
            className={[
              "group flex items-center gap-2 px-3 py-2.5 rounded-xl cursor-pointer transition-colors",
              s.id === currentId
                ? "bg-amber-500/10 border border-amber-500/20"
                : "bg-white/3 border border-white/5 hover:bg-white/8",
            ].join(" ")}
            onClick={() => onSelect(s.id)}
          >
            <MessageSquare className={`w-3.5 h-3.5 flex-shrink-0 ${s.id === currentId ? "text-amber-400" : "text-white/30"}`} />
            <div className="flex-1 min-w-0">
              <p className="text-xs font-medium text-white/70 truncate">{s.title}</p>
              <p className="text-[10px] text-white/30 mt-0.5">
                {new Date(s.createdAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                {" · "}{s.messages.length} 条消息
              </p>
            </div>
            <button
              onClick={e => { e.stopPropagation(); onDelete(s.id); }}
              className="opacity-0 group-hover:opacity-100 p-1 rounded-lg hover:bg-red-500/20 hover:text-red-400 text-white/30 transition-all"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        ))}
      </div>
    </motion.div>
  );
}

// ── Main component ─────────────────────────────────────────────────────────

export function TripPlannerChat({ mapRef, onClose }: TripPlannerChatProps) {
  const navigate = useNavigate();
  const [sessions, setSessions]     = useState<TripSession[]>(loadSessions);
  const [currentId, setCurrentId]   = useState<string | null>(() => {
    const s = loadSessions();
    return s.length > 0 ? s[s.length - 1].id : null;
  });
  const [view, setView]             = useState<PanelView>("chat");
  const [input, setInput]           = useState("");
  const [isStreaming, setIsStreaming]= useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [clarifyQuestions, setClarifyQuestions] = useState<ClarifyData["questions"]>([]);
  const [savingMsgIdx, setSavingMsgIdx] = useState<number | null>(null); // which message is being saved
  const [savedIdx, setSavedIdx]       = useState<number | null>(null);   // which message was just saved (for animation)

  const scrollRef   = useRef<HTMLDivElement>(null);
  const abortRef    = useRef<AbortController | null>(null);
  const routeCoords = useRef<[number, number][]>([]);
  const wpRef       = useRef<TripWaypoint[]>([]);

  // Refs for persistence safety (avoid stale closures)
  const sessionsRef     = useRef(sessions);
  const streamingTextRef = useRef(streamingText);
  const currentIdRef    = useRef(currentId);
  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  useEffect(() => { streamingTextRef.current = streamingText; }, [streamingText]);
  useEffect(() => { currentIdRef.current = currentId; }, [currentId]);

  // Sync sessions to localStorage on every change (safety net)
  useEffect(() => { saveSessions(sessions); }, [sessions]);

  // Ensure clean state on mount
  useEffect(() => {
    setIsStreaming(false);
    setStreamingText("");
  }, []);

  const currentSession = sessions.find(s => s.id === currentId) ?? null;
  const messages  = currentSession?.messages  ?? [];
  const waypoints = currentSession?.waypoints ?? [];

  // Restore map markers/routes when switching sessions
  useEffect(() => {
    // Wait one frame so the panel mount + map padding ease have started.
    // Markers and the route geometry render against a stable canvas — no
    // resize is involved (the map stays full-screen behind the panel).
    const restoreTimer = setTimeout(() => {
      const m = mapRef.current;
      if (!m) return;

      m.clearTripMarkers();
      m.clearTripRoute();
      routeCoords.current = [];
      wpRef.current = [];

      if (!currentSession) return;
      const wps = currentSession.waypoints;
      wpRef.current = wps;

      wps.forEach((wp, i) => m.addTripMarker(wp, i));

      if (wps.length > 1) {
        const coords = currentSession.routeCoords && currentSession.routeCoords.length > 0
          ? currentSession.routeCoords
          : wps.map(w => [w.lng, w.lat] as [number, number]);
        routeCoords.current = coords;
        m.addTripRoute(coords);
      }
      if (wps.length > 0) {
        m.fitTripBounds(wps);
      }
    }, 50);
    return () => clearTimeout(restoreTimer);
  }, [currentId]);

  // Auto-scroll
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [streamingText, messages, streamingReasoning]);

  // Cleanup on unmount — save partial streaming text
  useEffect(() => {
    return () => {
      // If streaming in progress, save partial text before unmount
      if (abortRef.current && streamingTextRef.current && currentIdRef.current) {
        const cur = sessionsRef.current.find(s => s.id === currentIdRef.current);
        if (cur) {
          const partialMsg: ChatMessage = {
            role: "assistant",
            content: streamingTextRef.current + "\n\n_[stream interrupted]_",
          };
          const updated = sessionsRef.current.map(s =>
            s.id === currentIdRef.current
              ? { ...s, messages: [...s.messages, partialMsg] }
              : s
          );
          saveSessions(updated);
        }
      }
      abortRef.current?.abort();
      mapRef.current?.clearTripMarkers();
      mapRef.current?.clearTripRoute();
    };
  }, []);

  const createSession = useCallback((): TripSession => {
    const s: TripSession = {
      id: Date.now().toString(),
      title: "新对话",
      createdAt: Date.now(),
      messages: [],
      waypoints: [],
    };
    setSessions(prev => {
      const next = [...prev, s];
      saveSessions(next);
      return next;
    });
    setCurrentId(s.id);
    mapRef.current?.clearTripMarkers();
    mapRef.current?.clearTripRoute();
    routeCoords.current = [];
    wpRef.current = [];
    return s;
  }, [mapRef]);

  const updateSession = useCallback((id: string, patch: Partial<TripSession>) => {
    setSessions(prev => {
      const next = prev.map(s => s.id === id ? { ...s, ...patch } : s);
      saveSessions(next);
      return next;
    });
  }, []);

  const handleSend = useCallback(async () => {
    if (!input.trim() || isStreaming) return;
    const userMessage = input.trim();
    setInput("");
    setIsStreaming(true);
    setStreamingText("");
    setStreamingReasoning("");
    setClarifyQuestions([]);

    // Create session if none
    let sid = currentId;
    let existingSession = sessionsRef.current.find(s => s.id === sid) ?? null;
    if (!sid || !existingSession) {
      const s = createSession();
      sid = s.id;
      existingSession = s;
    }

    // Add user message
    const userMsg: ChatMessage = { role: "user", content: userMessage };
    const prevMessages = existingSession.messages;
    const updatedMessages = [...prevMessages, userMsg];
    updateSession(sid, { messages: updatedMessages });

    // Update title from first message
    if (prevMessages.length === 0) {
      updateSession(sid, { title: userMessage.slice(0, 28) });
    }

    // Clear previous trip visuals for new question
    mapRef.current?.clearTripMarkers();
    mapRef.current?.clearTripRoute();
    routeCoords.current = [];
    wpRef.current = [];

    const abort = new AbortController();
    abortRef.current = abort;

    // 5-minute client-side timeout (long itineraries need more time)
    const streamTimeout = setTimeout(() => abort.abort(), 300_000);

    let fullText = "";
    let fullReasoning = "";
    let currentEvent = "";
    let streamDone = false;
    const collectedWps: TripWaypoint[] = [];
    const collectedClarify: ClarifyData["questions"] = [];

    try {
      // Build conversation history for multi-turn context
      const cfg = loadConfig();
      const historyForAPI = updatedMessages.map(m => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }));

      const body: Record<string, any> = { message: userMessage, history: historyForAPI };
      if (cfg.apiKey)  body.apiKey  = cfg.apiKey;
      if (cfg.baseUrl) body.baseUrl = cfg.baseUrl;
      if (cfg.model)   body.model   = cfg.model;

      const res = await fetch("/api/trip-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: abort.signal,
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err.error || `HTTP ${res.status}`);
      }

      const reader  = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer    = "";

      while (!streamDone) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (line.startsWith("event: ")) {
            currentEvent = line.slice(7).trim();
          } else if (line.startsWith("data: ")) {
            const data = line.slice(6).trim();
            if (!data || data === "{}") {
              if (currentEvent === "done") streamDone = true;
              currentEvent = "";
              continue;
            }

            if (currentEvent === "text") {
              try {
                const parsed = JSON.parse(data);
                fullText += parsed.content;
                setStreamingText(fullText);
              } catch { /* skip */ }
            } else if (currentEvent === "reasoning") {
              try {
                const parsed = JSON.parse(data);
                fullReasoning += parsed.content;
                setStreamingReasoning(fullReasoning);
              } catch { /* skip */ }
            } else if (currentEvent === "waypoint") {
              try {
                const wp: TripWaypoint = JSON.parse(data);
                collectedWps.push(wp);
                wpRef.current = [...collectedWps];

                mapRef.current?.addTripMarker(wp, collectedWps.length - 1);
                // Smart zoom: fit bounds when multiple waypoints
                if (collectedWps.length > 1) {
                  mapRef.current?.fitTripBounds(collectedWps);
                } else {
                  mapRef.current?.tripFlyTo([wp.lng, wp.lat]);
                }

                if (collectedWps.length > 1) {
                  const prev = collectedWps[collectedWps.length - 2];
                  const seg  = await fetchRouteSegment(prev, wp);
                  routeCoords.current = [...routeCoords.current, ...seg];
                  mapRef.current?.addTripRoute(routeCoords.current);
                }
              } catch { /* skip */ }
            } else if (currentEvent === "clarify") {
              try {
                const clarData: ClarifyData = JSON.parse(data);
                if (Array.isArray(clarData.questions)) {
                  // Deduplicate by id then by question text
                  const existingIds = new Set(collectedClarify.map(q => q.id));
                  const existingTexts = new Set(collectedClarify.map(q => q.question));
                  for (const q of clarData.questions) {
                    if (!existingIds.has(q.id) && !existingTexts.has(q.question)) {
                      collectedClarify.push(q);
                      existingIds.add(q.id);
                      existingTexts.add(q.question);
                    }
                  }
                  setClarifyQuestions([...collectedClarify]);
                }
              } catch { /* skip */ }
            } else if (currentEvent === "error") {
              try { throw new Error(JSON.parse(data).error || "Unknown error"); }
              catch (e) { throw e; }
            } else if (currentEvent === "done") {
              streamDone = true;
            }
            currentEvent = "";
          }
        }
      }

      const assistantMsg: ChatMessage = {
        role: "assistant",
        content: fullText,
        waypoints: collectedWps,
        reasoning: fullReasoning || undefined,
        clarifyQuestions: collectedClarify.length > 0 ? collectedClarify : undefined,
      };
      updateSession(sid, {
        messages: [...updatedMessages, assistantMsg],
        waypoints: collectedWps,
        routeCoords: routeCoords.current.length > 0 ? routeCoords.current : undefined,
      });
      setStreamingText("");
      setStreamingReasoning("");
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        const errorMsg = (err as Error).message || "请稍后重试";
        const userFriendly = errorMsg.includes("fetch failed")
          ? "网络连接失败，请检查网络后重试"
          : errorMsg.includes("HTTP 500")
          ? "服务器内部错误，请稍后重试"
          : errorMsg;
        updateSession(sid, {
          messages: [...updatedMessages, {
            role: "assistant",
            content: `规划失败：${userFriendly}`,
          }],
        });
        setStreamingText("");
        setStreamingReasoning("");
      }
    } finally {
      clearTimeout(streamTimeout);
      setIsStreaming(false);
      abortRef.current = null;
    }
  }, [input, isStreaming, currentId, mapRef, createSession, updateSession]);

  const handleStop = () => {
    abortRef.current?.abort();
    setIsStreaming(false);
    if (streamingText && currentId) {
      const cur = sessionsRef.current.find(s => s.id === currentId);
      if (cur) {
        updateSession(currentId, {
          messages: [...cur.messages, {
            role: "assistant",
            content: streamingText,
            waypoints: wpRef.current,
            reasoning: streamingReasoning || undefined,
          }],
          waypoints: wpRef.current,
          routeCoords: routeCoords.current.length > 0 ? routeCoords.current : undefined,
        });
      }
      setStreamingText("");
      setStreamingReasoning("");
    }
  };

  // Retry: put last user message back into input
  const handleSave = useCallback(async (msgIdx: number) => {
    const msg = messages[msgIdx];
    if (!msg || msg.role !== "assistant" || !msg.content) return;

    // Prevent duplicate saves — check persisted flag on the message
    if (msg.saved) return;

    // Check auth before saving
    if (!isAuthenticated()) {
      navigate("/login");
      return;
    }

    // Clean content: strip WAYPOINT markers, CLARIFY blocks, AI preamble, etc.
    const cleaned = stripAIPreamble(cleanContent(msg.content));

    // Extract a proper title from the cleaned itinerary content.
    // Priority: bold itinerary header → non-Day heading → user prompt fallback.
    let title = "";
    const dayHeading = /^Day\s*\d+/i;

    // 1) Try bold itinerary title pattern: **City · N-Day Type** (AI always outputs one)
    const boldMatch = cleaned.match(/(?:^|\n)\s*\*\*([^*\n]+(?:·|\|\s*)[^*\n]+)\*\*/);
    if (boldMatch) {
      title = boldMatch[1]
        .replace(/\*+/g, "")
        .replace(/🌤|🗣|💳|💰|📅|✈️|🏨|🍽|🚗|🎫|⚠️|💡|📍|🛍/gu, "")
        .trim();
    }
    // 2) Try the first H1/H2 heading that ISN'T "Day N · ..." (Day-N is per-day, not the trip name)
    if (!title) {
      const headings = [...cleaned.matchAll(/^#{1,2}\s+(.+)$/gm)];
      const good = headings.find(h => {
        const t = h[1].replace(/\*+/g, "").trim();
        return t.length < 60 && !dayHeading.test(t) && !/[太真]好了|现在|信息已全|先/.test(t);
      });
      if (good) title = good[1].replace(/\*+/g, "").trim();
    }
    // 3) Fall back: scan the CLEANED itinerary for city + day count
    if (!title) {
      const dayCnt = cleaned.match(/(\d+)\s*[天日]/);
      // Look for "City · ..." style bold text in the overview table or first paragraph
      const cityBold = cleaned.match(/\*\*([一-龥]{2,4})\s*[·|\-]\s*(\d+[天日])/);
      if (cityBold) {
        title = `${cityBold[1]} · ${cityBold[2]}`;
      }
    }
    // 4) Last resort: use the FIRST user message (original request with destination),
    //    NOT the last message (which may be a terse answer like "高铁，自然风光，轻松")
    if (!title) {
      const firstUserMsg = messages.find(m => m.role === "user");
      if (firstUserMsg) {
        const m = firstUserMsg.content;
        const dayCount = m.match(/(\d+)\s*[天日]/);
        let city = "";
        // Short Chinese name right before a travel keyword
        const travelKwIdx = m.search(/(?:旅游|旅行|游玩|行程|攻略|穷游|自由行)/);
        if (travelKwIdx > 0) {
          const cm = m.slice(0, travelKwIdx).match(/([一-龥]{2,4})$/);
          if (cm) city = cm[1];
        }
        // "去CITY" / "到CITY" / "往CITY"
        if (!city) {
          const cm = m.match(/(?:去|到|前往)\s*([一-龥]{2,4})(?:\s|$|，|。|！|玩|旅)/);
          if (cm) city = cm[1];
        }
        // "CITY市" / "CITY省"
        if (!city) {
          const cm = m.match(/([一-龥]{2,4})(?:市|省)(?:\s|$|，|。|！|旅游|旅|玩|行)/);
          if (cm) city = cm[1];
        }
        if (city && dayCount) {
          title = `${city} · ${dayCount[1]}日行程`;
        } else {
          title = m.replace(/[#*]/g, "").trim().slice(0, 30);
        }
      } else {
        title = "旅行攻略";
      }
    }

    // If the cleaned body starts with a heading identical to the title we just
    // chose, drop that heading — otherwise the saved markdown shows the same
    // line twice (once as H1 from the server, once as H2 in the body).
    const titleNorm = title.replace(/\s+/g, "").toLowerCase();
    const finalContent = cleaned.replace(
      /^[ \t]*#{1,3}[ \t]+([^\n]+)\n+/,
      (full, h1) => h1.replace(/\s+/g, "").toLowerCase() === titleNorm ? "" : full
    );

    setSavingMsgIdx(msgIdx);
    try {
      const res = await authFetch("/api/trip-itinerary/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          content: finalContent,
          waypoints: msg.waypoints || [],
        }),
      });
      if (res.ok) {
        // Persist saved flag on the message so it survives reload / re-login
        const sid = currentIdRef.current;
        if (sid) {
          const cur = sessionsRef.current.find(s => s.id === sid);
          if (cur) {
            const updatedMessages = cur.messages.map((m, idx) =>
              idx === msgIdx ? { ...m, saved: true } : m
            );
            updateSession(sid, { messages: updatedMessages });
          }
        }
        setSavedIdx(msgIdx);
        setTimeout(() => setSavedIdx(null), 2500);
      }
    } catch {
      // silently fail — user can retry
    } finally {
      setSavingMsgIdx(null);
    }
  }, [messages, navigate, updateSession]);

  const handleRetry = useCallback((msgIndex: number) => {
    const prevUserMsg = messages.slice(0, msgIndex).reverse().find(m => m.role === "user");
    if (prevUserMsg) setInput(prevUserMsg.content);
  }, [messages]);

  // ── Render ───────────────────────────────────────────────────────────────

  return (
    <motion.div
      initial={{ x: "100%" }}
      animate={{ x: 0 }}
      exit={{ x: "100%" }}
      transition={{ type: "tween", duration: 0.3, ease: [0, 0, 0.2, 1] }}
      className="fixed top-0 right-0 bottom-0 z-50 flex flex-col w-full sm:w-[min(480px,40%)] bg-neutral-950/95 backdrop-blur-2xl border-l border-white/10"
    >
      {/* ── Header ── */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 flex-shrink-0">
        <div className="flex items-center gap-2">
          <Route className="w-4 h-4 text-amber-400" />
          <span className="text-sm font-bold text-white">Trip Planner</span>
          {isStreaming && (
            <span className="flex items-center gap-1 text-[10px] text-amber-400/80">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              规划中
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setView(v => v === "history" ? "chat" : "history")}
            className={`p-1.5 rounded-full transition-colors ${view === "history" ? "bg-amber-500/20 text-amber-400" : "hover:bg-white/10 text-white/40"}`}
            title="历史对话"
          >
            <MessageSquare className="w-4 h-4" />
          </button>
          <button
            onClick={() => setView(v => v === "settings" ? "chat" : "settings")}
            className={`p-1.5 rounded-full transition-colors ${view === "settings" ? "bg-amber-500/20 text-amber-400" : "hover:bg-white/10 text-white/40"}`}
            title="AI 配置"
          >
            <Settings className="w-4 h-4" />
          </button>
          <button
            onClick={onClose}
            className="p-1.5 rounded-full hover:bg-white/10 transition-colors"
          >
            <X className="w-4 h-4 text-white/60" />
          </button>
        </div>
      </div>

      {/* ── Panel content with slide animation ── */}
      <AnimatePresence mode="wait" initial={false}>
        {view === "settings" ? (
          <SettingsPanel key="settings" onBack={() => setView("chat")} />
        ) : view === "history" ? (
          <HistoryPanel
            key="history"
            sessions={sessions}
            currentId={currentId}
            onSelect={id => { setCurrentId(id); setView("chat"); }}
            onNew={() => { createSession(); setView("chat"); }}
            onDelete={id => {
              setSessions(prev => { const next = prev.filter(s => s.id !== id); saveSessions(next); return next; });
              if (id === currentId) setCurrentId(sessions.filter(s => s.id !== id).at(-1)?.id ?? null);
            }}
            onBack={() => setView("chat")}
          />
        ) : (
          <motion.div
            key="chat"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            className="flex flex-col flex-1 min-h-0"
          >
            {/* Messages */}
            <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-4 min-h-0">
              {messages.length === 0 && !isStreaming && (
                <div className="flex flex-col items-center justify-center h-full text-center gap-4 py-12">
                  <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center">
                    <Sparkles className="w-6 h-6 text-amber-400" />
                  </div>
                  <div>
                    <p className="text-white/60 text-sm font-medium mb-1">AI 旅行规划</p>
                    <p className="text-white/30 text-xs leading-relaxed max-w-[200px]">
                      描述你的旅行想法，AI 将实时在地图上生成路线预览
                    </p>
                  </div>
                  <div className="flex flex-col gap-2 w-full max-w-[240px]">
                    {["帮我规划一个日本7天旅行", "北京到上海高铁旅行路线", "欧洲10天自由行"].map(s => (
                      <button
                        key={s}
                        onClick={() => setInput(s)}
                        className="px-3 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs text-white/50 hover:text-white/70 transition-colors text-left"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {messages.map((msg, i) => (
                <div key={i} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
                  <div className={[
                    "max-w-[85%] rounded-2xl px-3 py-2.5 text-sm leading-relaxed",
                    msg.role === "user"
                      ? "bg-amber-500/20 border border-amber-500/20 text-white"
                      : "bg-white/5 border border-white/10 text-white/80",
                  ].join(" ")}>
                    {msg.role === "user" ? (
                      <CollapsibleUserText text={msg.content} />
                    ) : (
                      <>
                        {msg.reasoning && (
                          <CollapsibleReasoning text={msg.reasoning} />
                        )}
                        <div className="trip-markdown">
                          <TripMarkdown content={msg.content} />
                        </div>
                      </>
                    )}
                    {msg.waypoints && msg.waypoints.length > 0 && (
                      <div className="mt-2 pt-2 border-t border-white/10 flex flex-wrap gap-1">
                        {msg.waypoints.map((wp, j) => (
                          <button
                            key={j}
                            onClick={() => mapRef.current?.tripFlyTo([wp.lng, wp.lat])}
                            className="flex items-center gap-1 px-2 py-0.5 bg-amber-500/10 border border-amber-500/20 rounded-full text-amber-300 text-[10px] hover:bg-amber-500/20 transition-colors"
                          >
                            <MapPin className="w-2.5 h-2.5" />
                            Day {wp.day}: {wp.name}
                          </button>
                        ))}
                      </div>
                    )}
                    {msg.role === "assistant" && msg.content.startsWith("规划失败") && (
                      <button
                        onClick={() => handleRetry(i)}
                        className="mt-2 flex items-center gap-1 px-2.5 py-1 bg-amber-500/10 border border-amber-500/20 rounded-lg text-amber-300 text-[10px] hover:bg-amber-500/20 transition-colors"
                      >
                        <RotateCcw className="w-3 h-3" /> 重试
                      </button>
                    )}
                    {msg.clarifyQuestions && msg.clarifyQuestions.length > 0 && !isStreaming && (
                      <div className="mt-2 pt-2 border-t border-white/10 space-y-1.5">
                        <p className="text-[10px] font-bold uppercase tracking-widest text-amber-400/60">
                          AI 需要更多信息
                        </p>
                        {msg.clarifyQuestions.map((q, j) => (
                          <div
                            key={j}
                            className="w-full px-2.5 py-1.5 bg-white/[0.02] border border-white/5 rounded-lg text-[11px] text-white/50"
                          >
                            {q.question}
                          </div>
                        ))}
                      </div>
                    )}
                    {/* Record itinerary button — only for completed plans with waypoints */}
                    {msg.role === "assistant" && msg.waypoints && msg.waypoints.length > 0 && !isStreaming && !msg.content.startsWith("规划失败") && (
                      <div className="mt-2 pt-2 border-t border-white/10">
                        {msg.saved || savedIdx === i ? (
                          <div className="flex items-center gap-2 px-3 py-2 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-emerald-300 text-xs">
                            <BookmarkCheck className="w-3.5 h-3.5" />
                            已保存到旅行笔记
                          </div>
                        ) : (
                          <button
                            onClick={() => handleSave(i)}
                            disabled={savingMsgIdx === i}
                            className="flex items-center gap-2 px-3 py-2 bg-white/5 hover:bg-amber-500/10 border border-white/10 hover:border-amber-500/30 rounded-xl text-white/50 hover:text-amber-300 text-xs transition-colors disabled:opacity-50"
                          >
                            {savingMsgIdx === i ? (
                              <><Loader2 className="w-3.5 h-3.5 animate-spin" />保存中...</>
                            ) : isAuthenticated() ? (
                              <><Bookmark className="w-3.5 h-3.5" />记录</>
                            ) : (
                              <><LogIn className="w-3.5 h-3.5" />登录后记录</>
                            )}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ))}

              {isStreaming && streamingReasoning && (
                <CollapsibleReasoning text={streamingReasoning} />
              )}

              {isStreaming && streamingText && (
                <div className="flex justify-start">
                  <div className="max-w-[85%] bg-white/5 border border-white/10 rounded-2xl px-3 py-2.5 text-sm text-white/80 leading-relaxed">
                    <div className="trip-markdown">
                      <TripMarkdown content={streamingText} />
                    </div>
                    <span className="inline-block w-1.5 h-4 bg-amber-400 ml-0.5 animate-pulse align-middle" />
                  </div>
                </div>
              )}

              {isStreaming && !streamingText && !streamingReasoning && (
                <div className="flex justify-start">
                  <ThinkingAirplane />
                </div>
              )}
            </div>

            {/* Waypoint chips */}
            {waypoints.length > 0 && (
              <div className="px-4 py-2 border-t border-white/5 flex gap-2 overflow-x-auto flex-shrink-0">
                {waypoints.map((wp, i) => (
                  <button
                    key={i}
                    onClick={() => mapRef.current?.tripFlyTo([wp.lng, wp.lat])}
                    className="flex-shrink-0 flex items-center gap-1 px-2.5 py-1 bg-amber-500/10 border border-amber-500/20 rounded-full text-amber-300 text-[11px] font-medium hover:bg-amber-500/20 transition-colors"
                  >
                    <MapPin className="w-3 h-3" />
                    Day {wp.day}: {wp.name}
                  </button>
                ))}
              </div>
            )}

            {/* Input */}
            <div
              className="px-4 py-3 border-t border-white/10 flex-shrink-0"
              style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom, 12px))" }}
            >
              <div className="flex items-end gap-2">
                <textarea
                  value={input}
                  onChange={e => {
                    setInput(e.target.value);
                    const el = e.currentTarget;
                    el.style.height = "auto";
                    el.style.height = Math.min(el.scrollHeight, 160) + "px";
                  }}
                  onKeyDown={e => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      if (input.trim()) handleSend();
                    }
                  }}
                  placeholder="描述你的旅行计划..."
                  disabled={isStreaming}
                  rows={1}
                  className="flex-1 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-sm text-white placeholder:text-white/25 focus:outline-none focus:border-amber-500/40 disabled:opacity-50 transition-colors resize-none"
                />
                {isStreaming ? (
                  <button onClick={handleStop} className="p-2 bg-white/10 hover:bg-red-500/20 border border-white/10 rounded-xl transition-colors">
                    <X className="w-4 h-4 text-white/60" />
                  </button>
                ) : (
                  <button
                    onClick={handleSend}
                    disabled={!input.trim()}
                    className="p-2 bg-amber-500 hover:bg-amber-400 disabled:opacity-30 disabled:cursor-not-allowed rounded-xl transition-colors"
                  >
                    <Send className="w-4 h-4 text-white" />
                  </button>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
