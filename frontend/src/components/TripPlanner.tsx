import { useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Route, ChevronDown, Sparkles, X } from "lucide-react";

interface TripPlannerProps {
  isActive: boolean;
  onToggle: () => void;
}

export function TripPlanner({ isActive, onToggle }: TripPlannerProps) {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <div className="w-full">
      <AnimatePresence mode="wait">
        {collapsed ? (
          <motion.button
            key="tp-pill"
            initial={{ opacity: 1 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ type: "tween", duration: 0.15 }}
            onClick={() => setCollapsed(false)}
            className="flex items-center gap-2 px-3 py-2 bg-white/10 backdrop-blur-xl border border-white/20 rounded-full shadow-lg text-white cursor-pointer hover:bg-white/15 transition-colors ml-auto"
          >
            <Route className={`w-3 h-3 ${isActive ? "text-amber-400" : "text-white/60"}`} />
            <span className="text-xs font-semibold">Trip</span>
            {isActive && <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />}
          </motion.button>
        ) : (
          <motion.div
            key="tp-card"
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ type: "tween", duration: 0.18, ease: "easeOut" }}
            className="w-full p-3 sm:p-4 bg-white/5 backdrop-blur-xl border border-white/10 rounded-2xl shadow-2xl text-white"
            style={{ backdropFilter: "blur(24px)", WebkitBackdropFilter: "blur(24px)" }}
          >
            {/* Header */}
            <div className="flex items-center justify-between mb-2 sm:mb-3">
              <span className="text-[9px] sm:text-[10px] font-bold uppercase tracking-widest text-white/50 flex items-center gap-1.5">
                <Route className="w-3 h-3 text-amber-400" />
                Trip Planner
              </span>
              <button
                onClick={() => setCollapsed(true)}
                className="p-0.5 rounded-full hover:bg-white/10 transition-colors"
                aria-label="Collapse"
              >
                <ChevronDown className="w-3.5 h-3.5 text-white/40" />
              </button>
            </div>

            {/* Status badge when active */}
            {isActive && (
              <div className="flex items-center gap-1.5 mb-2 sm:mb-3 px-2 py-1 bg-amber-500/10 border border-amber-500/20 rounded-xl">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse flex-shrink-0" />
                <span className="text-[11px] sm:text-xs font-semibold text-amber-300">规划中</span>
              </div>
            )}

            {/* Description */}
            {!isActive && (
              <p className="text-[11px] sm:text-xs text-white/40 mb-3 leading-relaxed">
                AI 实时生成旅行路线，地图同步预览
              </p>
            )}

            {/* Toggle button */}
            <button
              onClick={onToggle}
              className={[
                "w-full flex items-center justify-center gap-1.5 py-1.5 sm:py-2 rounded-xl",
                "text-[11px] sm:text-xs font-bold transition-colors",
                isActive
                  ? "bg-white/10 hover:bg-red-500/20 hover:text-red-400 border border-white/10 text-white/70"
                  : "bg-amber-500 hover:bg-amber-400 text-white shadow-lg shadow-amber-500/20 border border-amber-400/20",
              ].join(" ")}
            >
              {isActive ? (
                <><X className="w-3.5 h-3.5" />关闭规划</>
              ) : (
                <><Sparkles className="w-3.5 h-3.5" />开始规划</>
              )}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
