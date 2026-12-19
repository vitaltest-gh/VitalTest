import type { BrowserContext, Page } from "playwright";

export const CLICK_MUTATION_TIMEOUT_MS = 5000;

export interface ClickMeasureResult {
  durationMs: number | null;
  warning: string | null;
}

export interface InPageMetrics {
  lcpMs: number | null;
  fcpMs: number | null;
  tbtMs: number | null;
  longTaskCount: number;
  warnings: string[];
}

declare global {
  interface Window {
    __vitaltest?: {
      armClickMeasure: (label: string, timeoutMs: number) => void;
      awaitClickMeasure: (label: string) => Promise<ClickMeasureResult>;
      getMetrics: () => InPageMetrics;
    };
  }
}

/**
 * Installs buffered PerformanceObservers (LCP, FCP, longtask) and click-to-paint
 * helpers via addInitScript so they run before any page script.
 *
 * Click-to-paint definition (scripted lab proxy for INP, not INP):
 *   Time from click dispatch (capture-phase click listener) to the first double
 *   requestAnimationFrame after the first DOM mutation following the click.
 *   If no DOM mutation occurs within 5s, records null and a warning.
 *
 * TBT definition (lab approximation):
 *   Sum of max(0, duration - 50) over longtask entries with startTime >= FCP.
 *   Differs slightly from Lighthouse's FCP-to-TTI window.
 */
export async function installInPageCollector(
  context: BrowserContext
): Promise<void> {
  await context.addInitScript(() => {
    let lcpMs: number | null = null;
    let fcpMs: number | null = null;
    const longTasks: { startTime: number; duration: number }[] = [];
    const warnings: string[] = [];

    try {
      const lcpObserver = new PerformanceObserver((list) => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) {
          lcpMs = last.startTime;
        }
      });
      lcpObserver.observe({ type: "largest-contentful-paint", buffered: true });
    } catch {
      warnings.push("largest-contentful-paint PerformanceObserver unsupported");
    }

    try {
      const paintObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === "first-contentful-paint") {
            fcpMs = entry.startTime;
          }
        }
      });
      paintObserver.observe({ type: "paint", buffered: true });
    } catch {
      warnings.push("paint PerformanceObserver unsupported");
    }

    try {
      const longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push({ startTime: entry.startTime, duration: entry.duration });
        }
      });
      longTaskObserver.observe({ type: "longtask", buffered: true });
    } catch {
      warnings.push("longtask PerformanceObserver unsupported");
    }

    const pendingClicks = new Map<string, Promise<ClickMeasureResult>>();

    window.__vitaltest = {
      armClickMeasure(label: string, timeoutMs: number): void {
        const promise = new Promise<ClickMeasureResult>((resolve) => {
          let clickTime: number | null = null;
          let settled = false;
          let timeoutId: ReturnType<typeof setTimeout> | null = null;

          const cleanup = () => {
            document.removeEventListener("click", onClick, true);
            observer.disconnect();
            if (timeoutId !== null) {
              clearTimeout(timeoutId);
              timeoutId = null;
            }
          };

          const observer = new MutationObserver(() => {
            if (settled || clickTime === null) return;
            settled = true;
            const dispatchTs = clickTime;
            cleanup();
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                resolve({
                  durationMs: performance.now() - dispatchTs,
                  warning: null,
                });
              });
            });
          });

          const onClick = () => {
            if (clickTime !== null) return;
            clickTime = performance.now();
            document.removeEventListener("click", onClick, true);
            timeoutId = setTimeout(() => {
              if (settled) return;
              settled = true;
              cleanup();
              resolve({
                durationMs: null,
                warning: `Click "${label}": no DOM mutation occurred within ${timeoutMs}ms after click dispatch`,
              });
            }, timeoutMs);
          };

          document.addEventListener("click", onClick, true);
          observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
        });

        pendingClicks.set(label, promise);
      },

      async awaitClickMeasure(label: string): Promise<ClickMeasureResult> {
        const promise = pendingClicks.get(label);
        pendingClicks.delete(label);
        if (!promise) {
          return {
            durationMs: null,
            warning: `Click "${label}": measurement was not armed before click`,
          };
        }
        return promise;
      },

      getMetrics(): InPageMetrics {
        let tbtMs: number | null = null;
        let longTaskCount = 0;
        const localWarnings = [...warnings];

        if (fcpMs === null) {
          localWarnings.push(
            "FCP was not recorded; TBT could not be computed after FCP"
          );
        } else {
          let totalBlocking = 0;
          for (const task of longTasks) {
            if (task.startTime >= fcpMs) {
              longTaskCount += 1;
              totalBlocking += Math.max(0, task.duration - 50);
            }
          }
          tbtMs = totalBlocking;
        }

        return {
          lcpMs,
          fcpMs,
          tbtMs,
          longTaskCount,
          warnings: localWarnings,
        };
      },
    };
  });
}

export async function armClickMeasure(page: Page, label: string): Promise<void> {
  await page.evaluate(
    ({ lbl, timeout }) => {
      window.__vitaltest?.armClickMeasure(lbl, timeout);
    },
    { lbl: label, timeout: CLICK_MUTATION_TIMEOUT_MS }
  );
}

export async function awaitClickMeasure(
  page: Page,
  label: string
): Promise<ClickMeasureResult> {
  return page.evaluate(async (lbl) => {
    if (!window.__vitaltest) {
      return {
        durationMs: null,
        warning: `Click "${lbl}": in-page collector missing`,
      };
    }
    return window.__vitaltest.awaitClickMeasure(lbl);
  }, label);
}

export async function collectInPageMetrics(page: Page): Promise<InPageMetrics> {
  return page.evaluate(() => {
    if (!window.__vitaltest) {
      return {
        lcpMs: null,
        fcpMs: null,
        tbtMs: null,
        longTaskCount: 0,
        warnings: ["in-page collector missing"],
      };
    }
    return window.__vitaltest.getMetrics();
  });
}
