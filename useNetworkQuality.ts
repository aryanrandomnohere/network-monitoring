"use client";
import { useEffect, useRef, useState } from "react";
import { ClientMonitor } from "@observertc/client-monitor-js";

export type NetworkQualityState =
  | "GOOD"
  | "DEGRADING"
  | "SLOW"
  | "OFFLINE_LIKELY";

interface UseNetworkQualityResult {
  state: NetworkQualityState;
  score: number;
  isOnline: boolean;
}

const SCORE_THRESHOLDS = {
  GOOD: 80,
  DEGRADING: 55,
  SLOW: 30,
} as const;

const SMOOTHING_DURATION_MS = 10_000;
const METRICS_WINDOW_MS = 3_000;

function scoreToState(
  score: number,
  offlineLikely: boolean
): NetworkQualityState {
  if (offlineLikely) return "OFFLINE_LIKELY";
  if (score < SCORE_THRESHOLDS.SLOW) return "OFFLINE_LIKELY";
  if (score < SCORE_THRESHOLDS.DEGRADING) return "SLOW";
  if (score < SCORE_THRESHOLDS.GOOD) return "DEGRADING";
  return "GOOD";
}

export function useNetworkQuality(): UseNetworkQualityResult {
  const [state, setState] = useState<NetworkQualityState>("GOOD");
  const [score, setScore] = useState<number>(100);
  const [isOnline, setIsOnline] = useState<boolean>(true);

  const stableStateRef = useRef<NetworkQualityState>("GOOD");
  const pendingStateRef = useRef<NetworkQualityState | null>(null);
  const pendingSinceRef = useRef<number>(0);
  const iceOfflineRef = useRef<boolean>(false);
  const iceDisconnectedSinceRef = useRef<number | null>(null);
  const isOnlineRef = useRef<boolean>(true);

  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let pc1: RTCPeerConnection | null = null;
    let pc2: RTCPeerConnection | null = null;
    let dc: RTCDataChannel | null = null;
    let dc2: RTCDataChannel | null = null;
    let monitor: ClientMonitor | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    // Sliding window echo RTT + loss estimate (keep small for fast recovery)
    let sentPingTimestamps: number[] = [];
    let receivedPongTimestamps: number[] = [];
    const inflight = new Map<number, number>();
    const rttSamplesMs: number[] = [];
    let seq = 0;

    // EMA smoothing so score doesn't flicker
    let rttEmaMs: number | null = null;
    let lossEmaPct: number | null = null;
    let outBpsEma: number | null = null;
    const ema = (prev: number | null, next: number, alpha = 0.35) =>
      prev == null ? next : prev + alpha * (next - prev);

    const WINDOW_MS = METRICS_WINDOW_MS;
    const pruneWindow = () => {
      const now = Date.now();
      sentPingTimestamps = sentPingTimestamps.filter(
        (t) => now - t <= WINDOW_MS
      );
      receivedPongTimestamps = receivedPongTimestamps.filter(
        (t) => now - t <= WINDOW_MS
      );
      while (rttSamplesMs.length > 40) rttSamplesMs.shift();
      for (const [s, t0] of inflight) {
        if (now - t0 > 3000) inflight.delete(s);
      }
    };

    async function startProbe() {
      pc1 = new RTCPeerConnection({ iceServers: [] });
      pc2 = new RTCPeerConnection({ iceServers: [] });

      // Unreliable channel so missing pongs can reflect loss.
      dc = pc1.createDataChannel("probe", {
        ordered: false,
        maxRetransmits: 0,
      });

      pc2.ondatachannel = (ev) => {
        dc2 = ev.channel;
        dc2.onmessage = (msg) => {
          // Echo back to measure RTT on pc1
          if (dc2?.readyState === "open") dc2.send(msg.data);
        };
      };

      // ICE candidate exchange
      pc1.onicecandidate = (e) => {
        if (e.candidate) pc2?.addIceCandidate(e.candidate);
      };
      pc2.onicecandidate = (e) => {
        if (e.candidate) pc1?.addIceCandidate(e.candidate);
      };

      // ICE connection state
      pc1.oniceconnectionstatechange = () => {
        const now = Date.now();
        if (
          pc1 &&
          ["failed", "disconnected", "closed"].includes(pc1.iceConnectionState)
        ) {
          if (pc1.iceConnectionState === "disconnected") {
            iceDisconnectedSinceRef.current ??= now;
          } else {
            iceDisconnectedSinceRef.current = now;
          }
          // Only treat "disconnected" as offline if it lasts; "failed" is immediate.
          const disconnectedLongEnough =
            pc1.iceConnectionState === "disconnected" &&
            iceDisconnectedSinceRef.current != null &&
            now - iceDisconnectedSinceRef.current >= 10_000;
          iceOfflineRef.current =
            pc1.iceConnectionState === "failed" ||
            pc1.iceConnectionState === "closed" ||
            disconnectedLongEnough;
        } else {
          iceOfflineRef.current = false;
          iceDisconnectedSinceRef.current = null;
        }
      };

      // Attach ObserverRTC monitor to pc1 (required)
      monitor = new ClientMonitor({
        collectingPeriodInMs: 1000,
        samplingPeriodInMs: 1000,
        integrateNavigatorMediaDevices: false,
      });
      monitor.addSource(pc1, "RTCPeerConnection");

      dc.onmessage = (ev) => {
        receivedPongTimestamps.push(Date.now());
        try {
          const parsed = JSON.parse(String(ev.data)) as {
            s: number;
            t: number;
          };
          const t0 = inflight.get(parsed.s);
          if (typeof t0 === "number") {
            inflight.delete(parsed.s);
            const rtt = Date.now() - t0;
            rttSamplesMs.push(rtt);
          }
        } catch {
          // ignore
        }
      };

      // Data channel keepalive + RTT sampling
      dc.onopen = () => {
        pingTimer = setInterval(() => {
          if (dc?.readyState !== "open") return;
          const now = Date.now();
          const s = ++seq;
          sentPingTimestamps.push(now);
          inflight.set(s, now);
          // small payload; echoed by the loopback peer
          dc.send(JSON.stringify({ s, t: now }));
          pruneWindow();
        }, 500);
      };

      // Loopback SDP
      const offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);
    }

    startProbe();

    // Online/offline listeners
    function handleOnline() {
      setIsOnline(true);
      isOnlineRef.current = true;
    }
    function handleOffline() {
      setIsOnline(false);
      isOnlineRef.current = false;
    }
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    // Poll stats and update score/state
    pollTimer = setInterval(async () => {
      if (!pc1) return;
      try {
        const stats = await pc1.getStats();

        let selectedPairId: string | null = null;
        let rttMs: number | null = null;
        let availableOutBps: number | null = null;

        stats.forEach((r) => {
          if (r.type === "transport") {
            const transport = r as unknown as RTCTransportStats & {
              selectedCandidatePairId?: string;
            };
            if (typeof transport.selectedCandidatePairId === "string") {
              selectedPairId = transport.selectedCandidatePairId;
            }
          }
        });

        stats.forEach((r) => {
          if (r.type !== "candidate-pair") return;
          const pair = r as unknown as RTCIceCandidatePairStats & {
            selected?: boolean;
          };
          const isSelected =
            (selectedPairId && pair.id === selectedPairId) ||
            pair.selected === true ||
            pair.nominated === true;
          if (!isSelected) return;

          if (
            typeof pair.currentRoundTripTime === "number" &&
            Number.isFinite(pair.currentRoundTripTime)
          ) {
            rttMs = Math.round(pair.currentRoundTripTime * 1000);
          }
          if (
            typeof pair.availableOutgoingBitrate === "number" &&
            Number.isFinite(pair.availableOutgoingBitrate)
          ) {
            availableOutBps = pair.availableOutgoingBitrate;
          }
        });

        // Use ObserverRTC aggregates when available
        if (rttMs == null && monitor && Number.isFinite(monitor.avgRttInSec)) {
          rttMs = Math.round(monitor.avgRttInSec * 1000);
        }
        if (
          availableOutBps == null &&
          monitor &&
          Number.isFinite(monitor.totalAvailableOutgoingBitrate)
        ) {
          availableOutBps = monitor.totalAvailableOutgoingBitrate;
        }

        pruneWindow();

        // RTT: prefer datachannel echo RTT over candidate-pair values
        if (rttSamplesMs.length) {
          const avg =
            rttSamplesMs.reduce((a, b) => a + b, 0) / rttSamplesMs.length;
          rttMs = Math.round(avg);
        }

        // Loss estimate from echo mismatch in the window
        const sent = sentPingTimestamps.length;
        const recv = receivedPongTimestamps.length;
        const lossPct =
          sent > 0 ? Math.max(0, ((sent - recv) / sent) * 100) : null;

        if (typeof rttMs === "number") rttEmaMs = ema(rttEmaMs, rttMs);
        if (typeof lossPct === "number") lossEmaPct = ema(lossEmaPct, lossPct);
        if (typeof availableOutBps === "number") {
          outBpsEma = ema(outBpsEma, availableOutBps);
        }

        // Stats-based score (don't penalize our probe bitrate)
        let s = 100;
        if (typeof rttEmaMs === "number") {
          if (rttEmaMs > 80) s -= Math.min(35, (rttEmaMs - 80) / 6);
          if (rttEmaMs > 200) s -= Math.min(35, (rttEmaMs - 200) / 10);
        } else {
          // Not enough samples yet
          s -= 5;
        }
        if (typeof lossEmaPct === "number") {
          if (lossEmaPct > 0.5) s -= Math.min(65, lossEmaPct * 5);
        }
        if (typeof outBpsEma === "number" && outBpsEma > 0) {
          if (outBpsEma < 150_000) s -= 35;
          else if (outBpsEma < 500_000) s -= 20;
          else if (outBpsEma < 1_500_000) s -= 10;
        }
        let nextScore = Math.max(0, Math.min(100, Math.round(s)));

        const offlineLikely = iceOfflineRef.current || !isOnlineRef.current;
        if (offlineLikely) nextScore = 0;

        setScore(nextScore);

        // Log each successful stats fetch
        console.log("[webrtc-quality]", {
          score: nextScore,
          state: scoreToState(nextScore, offlineLikely),
          rttMs: rttEmaMs != null ? Math.round(rttEmaMs) : rttMs,
          lossPct: lossEmaPct != null ? Number(lossEmaPct.toFixed(2)) : lossPct,
          availableOutBps:
            outBpsEma != null ? Math.round(outBpsEma) : availableOutBps,
          ice: pc1.iceConnectionState,
        });

        const instantState = scoreToState(nextScore, offlineLikely);
        const now = Date.now();
        if (instantState !== stableStateRef.current) {
          if (pendingStateRef.current !== instantState) {
            pendingStateRef.current = instantState;
            pendingSinceRef.current = now;
          } else if (now - pendingSinceRef.current >= SMOOTHING_DURATION_MS) {
            stableStateRef.current = instantState;
            pendingStateRef.current = null;
            setState(instantState);
          }
        } else {
          pendingStateRef.current = null;
        }
      } catch {
        // ignore
      }
    }, 1000);

    cleanupRef.current = () => {
      if (pingTimer) clearInterval(pingTimer);
      if (pollTimer) clearInterval(pollTimer);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      monitor?.close();
      dc?.close?.();
      dc2?.close?.();
      pc1?.close?.();
      pc2?.close?.();
    };

    return () => {
      cleanupRef.current?.();
    };
  }, []);

  return { state, score, isOnline };
}
