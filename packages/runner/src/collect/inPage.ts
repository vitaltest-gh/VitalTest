import type { BrowserContext, Page } from "playwright";
import {
  computeLcpBreakdown,
  type LcpDiagnostics,
  type LcpElementInfo,
} from "./lcpBreakdown.js";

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
  longTaskTotalMs: number | null;
  lcpDiagnostics: LcpDiagnostics;
  warnings: string[];
}

interface RawInPageMetrics {
  lcpMs: number | null;
  fcpMs: number | null;
  tbtMs: number | null;
  longTaskCount: number;
  longTaskTotalMs: number | null;
  lcpElement: LcpElementInfo | null;
  lcpNavResponseStartMs: number | null;
  lcpResourceTiming: {
    startTime: number;
    requestStart: number;
    responseEnd: number;
  } | null;
  warnings: string[];
}

declare global {
  interface Window {
    __vitaltest?: {
      armClickMeasure: (label: string, timeoutMs: number) => void;
      awaitClickMeasure: (label: string) => Promise<ClickMeasureResult>;
      getMetrics: () => RawInPageMetrics;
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
/**
 * Plain JS string passed to context.addInitScript so tsx/esbuild cannot inject
 * helper calls like `__name(...)` into browser-evaluated functions.
 */
const IN_PAGE_COLLECTOR_SCRIPT = String.raw`
(function () {
  var lcpMs = null;
  var lcpElement = null;
  var fcpMs = null;
  var longTasks = [];
  var warnings = [];

  try {
    var lcpObserver = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      var last = entries[entries.length - 1];
      if (last) {
        lcpMs = last.startTime;
        lcpElement = {
          tag: last.element && last.element.tagName ? last.element.tagName : null,
          id: last.element && last.element.id ? last.element.id : null,
          url: last.url ? last.url : null,
          size: typeof last.size === "number" ? last.size : null,
        };
      }
    });
    lcpObserver.observe({ type: "largest-contentful-paint", buffered: true });
  } catch (e) {
    warnings.push("largest-contentful-paint PerformanceObserver unsupported");
  }

  try {
    var paintObserver = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i += 1) {
        if (entries[i].name === "first-contentful-paint") {
          fcpMs = entries[i].startTime;
        }
      }
    });
    paintObserver.observe({ type: "paint", buffered: true });
  } catch (e) {
    warnings.push("paint PerformanceObserver unsupported");
  }

  try {
    var longTaskObserver = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i += 1) {
        longTasks.push({
          startTime: entries[i].startTime,
          duration: entries[i].duration,
        });
      }
    });
    longTaskObserver.observe({ type: "longtask", buffered: true });
  } catch (e) {
    warnings.push("longtask PerformanceObserver unsupported");
  }

  var pendingClicks = new Map();

  window.__vitaltest = {
    armClickMeasure: function (label, timeoutMs) {
      var promise = new Promise(function (resolve) {
        var clickTime = null;
        var settled = false;
        var timeoutId = null;

        function cleanup() {
          document.removeEventListener("click", onClick, true);
          observer.disconnect();
          if (timeoutId !== null) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
        }

        var observer = new MutationObserver(function () {
          if (settled || clickTime === null) return;
          settled = true;
          var dispatchTs = clickTime;
          cleanup();
          requestAnimationFrame(function () {
            requestAnimationFrame(function () {
              resolve({
                durationMs: performance.now() - dispatchTs,
                warning: null,
              });
            });
          });
        });

        function onClick() {
          if (clickTime !== null) return;
          clickTime = performance.now();
          document.removeEventListener("click", onClick, true);
          timeoutId = setTimeout(function () {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({
              durationMs: null,
              warning:
                'Click "' +
                label +
                '": no DOM mutation occurred within ' +
                timeoutMs +
                "ms after click dispatch",
            });
          }, timeoutMs);
        }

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

    awaitClickMeasure: function (label) {
      var promise = pendingClicks.get(label);
      pendingClicks.delete(label);
      if (!promise) {
        return Promise.resolve({
          durationMs: null,
          warning: 'Click "' + label + '": measurement was not armed before click',
        });
      }
      return promise;
    },

    getMetrics: function () {
      var tbtMs = null;
      var longTaskCount = 0;
      var longTaskTotalMs = null;
      var localWarnings = warnings.slice();

      if (fcpMs === null) {
        localWarnings.push(
          "FCP was not recorded; TBT could not be computed after FCP"
        );
      } else {
        var probeWindows = window.__vitaltestProbeWindows || [];
        var totalBlocking = 0;
        var totalDuration = 0;
        for (var i = 0; i < longTasks.length; i += 1) {
          var task = longTasks[i];
          if (task.startTime < fcpMs) continue;
          var taskEnd = task.startTime + task.duration;
          var overlapsProbe = false;
          for (var j = 0; j < probeWindows.length; j += 1) {
            var pw = probeWindows[j];
            if (taskEnd >= pw.start - 2 && task.startTime <= pw.end + 2) {
              overlapsProbe = true;
              break;
            }
          }
          if (overlapsProbe) continue;
          longTaskCount += 1;
          totalDuration += task.duration;
          totalBlocking += Math.max(0, task.duration - 50);
        }
        tbtMs = totalBlocking;
        longTaskTotalMs = totalDuration;
      }

      var lcpNavResponseStartMs = null;
      var lcpResourceTiming = null;
      try {
        var navEntries = performance.getEntriesByType("navigation");
        if (navEntries && navEntries.length > 0 && typeof navEntries[0].responseStart === "number") {
          lcpNavResponseStartMs = navEntries[0].responseStart;
        }
      } catch (e) {}
      try {
        if (lcpElement && lcpElement.url) {
          var resEntries = performance.getEntriesByType("resource");
          for (var r = resEntries.length - 1; r >= 0; r -= 1) {
            var re = resEntries[r];
            if (
              re.name === lcpElement.url &&
              (lcpMs === null || (re.requestStart || re.startTime) <= lcpMs)
            ) {
              lcpResourceTiming = {
                startTime: re.startTime,
                requestStart: re.requestStart,
                responseEnd: re.responseEnd,
              };
              break;
            }
          }
        }
      } catch (e) {}

      return {
        lcpMs: lcpMs,
        fcpMs: fcpMs,
        tbtMs: tbtMs,
        longTaskCount: longTaskCount,
        longTaskTotalMs: longTaskTotalMs,
        lcpElement: lcpElement,
        lcpNavResponseStartMs: lcpNavResponseStartMs,
        lcpResourceTiming: lcpResourceTiming,
        warnings: localWarnings,
      };
    },
  };
})();
`;

export async function installInPageCollector(
  context: BrowserContext
): Promise<void> {
  await context.addInitScript(IN_PAGE_COLLECTOR_SCRIPT);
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
  const raw = await page.evaluate(() => {
    if (!window.__vitaltest) {
      return {
        lcpMs: null,
        fcpMs: null,
        tbtMs: null,
        longTaskCount: 0,
        longTaskTotalMs: null,
        lcpElement: null,
        lcpNavResponseStartMs: null,
        lcpResourceTiming: null,
        warnings: ["in-page collector missing"],
      };
    }
    return window.__vitaltest.getMetrics();
  });
  return {
    lcpMs: raw.lcpMs,
    fcpMs: raw.fcpMs,
    tbtMs: raw.tbtMs,
    longTaskCount: raw.longTaskCount,
    longTaskTotalMs: raw.longTaskTotalMs,
    lcpDiagnostics: computeLcpBreakdown({
      lcpMs: raw.lcpMs,
      element: raw.lcpElement,
      navResponseStartMs: raw.lcpNavResponseStartMs,
      resourceTiming: raw.lcpResourceTiming,
    }),
    warnings: raw.warnings,
  };
}
