/**
 * Frame delta policy shared by the render loop and tests.
 *
 * Simulation time stays clamped to avoid the spiral-of-death after hitches or
 * tab switches. Mission timers instead use the full non-negative, finite
 * wall-clock delta so timed missions track real elapsed time at low frame rates
 * and across long frame gaps.
 *
 * Tab suspension is intentionally NOT treated as a pause: a timed mission can
 * expire while the tab is hidden. This prevents hiding the tab from granting
 * unlimited time. Remaining time is clamped at zero by the mission state
 * machine, so the timer never becomes negative.
 */

export interface FrameTiming {
  /** Clamped delta used to advance the fixed-step physics accumulator. */
  simulationDt: number;
  /** Unclamped real delta used for mission timers, feedback, and marker pulse. */
  missionDt: number;
}

export function computeFrameTiming(
  rawDtSeconds: number,
  maxSimulationDt: number,
): FrameTiming {
  const safeRaw =
    Number.isFinite(rawDtSeconds) && rawDtSeconds > 0 ? rawDtSeconds : 0;
  const safeMax =
    Number.isFinite(maxSimulationDt) && maxSimulationDt > 0 ? maxSimulationDt : 0;

  return {
    simulationDt: Math.min(safeRaw, safeMax),
    missionDt: safeRaw,
  };
}
