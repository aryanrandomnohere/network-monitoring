"use client";
import React from "react";
import { useNetworkQuality } from "../useNetworkQuality";

const STATE_COLORS: Record<string, string> = {
  GOOD: "bg-green-500 text-white",
  DEGRADING: "bg-yellow-400 text-black",
  SLOW: "bg-orange-500 text-white",
  OFFLINE_LIKELY: "bg-red-600 text-white",
};

const STATE_LABELS: Record<string, string> = {
  GOOD: "Good",
  DEGRADING: "Degrading",
  SLOW: "Slow",
  OFFLINE_LIKELY: "Offline / Very Poor",
};

export function NetworkStatusBanner() {
  const { state, score, isOnline } = useNetworkQuality();
  const color = STATE_COLORS[state] || "bg-gray-500 text-white";
  const label = STATE_LABELS[state] || state;

  return (
    <div
      className={`fixed bottom-0 left-0 right-0 z-50 flex items-center justify-center h-10 ${color} transition-colors duration-300`}
      role="status"
    >
      <span className="font-semibold mr-2">Network: {label}</span>
      <span className="font-mono">Score: {score}</span>
      {!isOnline && (
        <span className="ml-3 text-xs italic">(Browser offline)</span>
      )}
    </div>
  );
}
