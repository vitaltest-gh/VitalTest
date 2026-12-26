export interface LongTaskEntry {
  startTime: number;
  duration: number;
}

export interface ProbeWindow {
  start: number;
  end: number;
}

export interface LongTaskSummary {
  tbtMs: number | null;
  longTaskCount: number;
  longTaskTotalMs: number | null;
}

/**
 * Margin (ms) padded around CPU verification probe windows when excluding
 * probe-induced longtask entries from TBT and informational long-task stats.
 */
export const PROBE_WINDOW_MARGIN_MS = 2;

/**
 * Pure mirror of the in-page long-task aggregation in `inPage.ts`.
 * Counts and sums only `longtask` entries with `startTime >= fcpMs` that do
 * not overlap any CPU probe window (with +/- PROBE_WINDOW_MARGIN_MS margin).
 */
export function summarizeLongTasks(
  longTasks: readonly LongTaskEntry[],
  fcpMs: number | null,
  probeWindows: readonly ProbeWindow[] = []
): LongTaskSummary {
  if (fcpMs === null) {
    return {
      tbtMs: null,
      longTaskCount: 0,
      longTaskTotalMs: null,
    };
  }

  let longTaskCount = 0;
  let totalBlocking = 0;
  let totalDuration = 0;

  for (const task of longTasks) {
    if (task.startTime < fcpMs) continue;
    const taskEnd = task.startTime + task.duration;
    const overlapsProbe = probeWindows.some(
      (pw) =>
        taskEnd >= pw.start - PROBE_WINDOW_MARGIN_MS &&
        task.startTime <= pw.end + PROBE_WINDOW_MARGIN_MS
    );
    if (overlapsProbe) continue;
    longTaskCount += 1;
    totalDuration += task.duration;
    totalBlocking += Math.max(0, task.duration - 50);
  }

  return {
    tbtMs: totalBlocking,
    longTaskCount,
    longTaskTotalMs: totalDuration,
  };
}
