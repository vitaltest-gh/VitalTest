import type http from "node:http";

export interface FixtureServerOptions {
  delayMs?: number;
  defaultWeight?: "light" | "medium" | "heavy";
}

export function createFixtureServer(
  options?: FixtureServerOptions
): http.Server;
