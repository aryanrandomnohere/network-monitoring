"use client";
import { NetworkStatusBanner } from "../components/NetworkStatusBanner";

export default function Home() {
  return (
    <main className="min-h-screen flex flex-col items-center justify-center">
      <h1 className="text-2xl font-bold mb-4">Network Quality Demo</h1>
      <p className="mb-8 text-gray-600">
        This page shows your current internet quality using WebRTC probing.
      </p>
      <NetworkStatusBanner />
    </main>
  );
}
