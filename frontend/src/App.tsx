import { useRef, useState, useCallback } from "react";
import { BrowserRouter as Router, Routes, Route } from "react-router-dom";
import { AnimatePresence } from "motion/react";
import { Navbar } from "./components/Navbar";
import { MapContainer, MapRef } from "./components/MapContainer";
import { NextDestination } from "./components/NextDestination";
import { NotesSection } from "./components/NotesSection";
import { AboutSection } from "./components/AboutSection";
import { AdminPage } from "./components/AdminPage";
import { LoginPage } from "./components/LoginPage";
import { ProtectedRoute } from "./components/ProtectedRoute";
import { AutoCruise } from "./components/AutoCruise";
import { TripPlanner } from "./components/TripPlanner";
import { TripPlannerChat } from "./components/TripPlannerChat";
import { Location } from "./types";

export default function App() {
  const mapRef = useRef<MapRef>(null);
  const [locations, setLocations] = useState<Location[]>([]);
  const [isCruising, setIsCruising] = useState(false);
  const [planningMode, setPlanningMode] = useState(false);

  const handleFlyTo = useCallback(
    (coords: [number, number], zoom: number, bearing: number, pitch: number, isInitialJump?: boolean) => {
      if (!mapRef.current) return Promise.resolve();
      return mapRef.current.cruiseFlyTo(coords, zoom, bearing, pitch, isInitialJump);
    },
    []
  );

  const handleCruiseStateChange = useCallback((active: boolean) => {
    setIsCruising(active);
  }, []);

  const handlePlanningToggle = useCallback(() => {
    setPlanningMode(prev => {
      const next = !prev;
      // Tell the map to "look around" the side panel using its padding option,
      // so the visible focus pans smoothly without ever resizing the canvas
      // (which is what was causing the black gutter).
      const panelW = Math.min(480, window.innerWidth * 0.4);
      mapRef.current?.setPlannerOffset(next ? panelW : 0);
      return next;
    });
  }, []);

  return (
    <Router>
      <div className="relative min-h-screen bg-neutral-950 font-sans selection:bg-blue-500/30">
        <Navbar />

        <Routes>
          <Route path="/" element={
            <main className="relative w-full h-screen overflow-hidden">
              {/* Map stays full-screen; the planner panel slides over it.
                  The map repositions content via its internal `padding` so
                  there is no canvas resize during the transition. */}
              <div className="absolute inset-0">
                <MapContainer
                  ref={mapRef}
                  onLocationsLoaded={setLocations}
                  isCruising={isCruising}
                />
              </div>

              {/* Right-side control panel — shifts left of chat when planning */}
              <div
                className="fixed top-20 sm:top-24 z-40 flex flex-col gap-2 items-end transition-all duration-300 ease-out"
                style={{
                  right: planningMode
                    ? "calc(min(480px, 40%) + 12px)"
                    : "12px",
                  width: "calc(50vw - 20px)",
                  maxWidth: "256px",
                  maxHeight: "calc(100vh - 7rem)",
                  overflowY: "auto",
                }}
              >
                <NextDestination />
                {!planningMode && (
                  <AutoCruise
                    locations={locations}
                    onFlyTo={handleFlyTo}
                    onCruiseStateChange={handleCruiseStateChange}
                  />
                )}
                <TripPlanner isActive={planningMode} onToggle={handlePlanningToggle} />
              </div>

              {/* Trip planner chat panel */}
              <AnimatePresence>
                {planningMode && (
                  <TripPlannerChat mapRef={mapRef} onClose={handlePlanningToggle} />
                )}
              </AnimatePresence>
            </main>
          } />

          <Route path="/notes" element={<NotesSection />} />
          <Route path="/about" element={<AboutSection />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/admin" element={
            <ProtectedRoute>
              <AdminPage />
            </ProtectedRoute>
          } />
        </Routes>
      </div>
    </Router>
  );
}
