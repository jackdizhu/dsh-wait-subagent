/**
 * dsh-wait-subagent — .agent-presets loader.
 *
 * The plugin's model-facing texts (the turn-close guard correction, and the
 * core dispatch rules it enforces) live in the package's `.agent-presets/`
 * directory instead of being hardwired into the code. This module resolves
 * those files relative to the compiled module itself (`import.meta.url`),
 * so the path works on every machine and every install layout — npm package,
 * git clone, or a linked checkout. No absolute local path is ever stored.
 *
 * Failure policy: a missing or unreadable preset file degrades to the
 * built-in fallback text (reported once through the optional logger), so
 * the guard and the tool descriptions never lose their text because a file
 * did not ship.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { LoggerLike } from "./types.js";

/** Resolved preset texts, cached per module instance (first read wins). */
const cache = new Map<string, string>();

/**
 * Load one `.agent-presets/<name>` file, falling back to `fallback`.
 *
 * @param name file name inside `.agent-presets/` (e.g. "guard-turn-close.md")
 * @param fallback built-in text used when the file is missing or empty
 * @param logger optional logger for the one-time degradation warning
 * @returns the preset text (trimmed) or the fallback
 */
function loadPresetText(name: string, fallback: string, logger?: LoggerLike): string {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;

  let text = fallback;
  try {
    // Base is the module FILE: `../` is the package root for both the src/
    // checkout layout and the built lib/ layout.
    const url = new URL(`../.agent-presets/${name}`, import.meta.url);
    const raw = readFileSync(fileURLToPath(url), "utf8").trim();
    if (raw.length > 0) text = raw;
  } catch {
    logger?.warn?.(
      `dsh-wait-subagent: .agent-presets/${name} unavailable — using the built-in fallback text`,
    );
  }

  cache.set(name, text);
  return text;
}

/**
 * Load one `.agent-presets/<name>` file without a fallback: returns
 * `undefined` when the file is missing or empty, so callers can distinguish
 * "preset text available" from "degrade to legacy behavior". A successful
 * read is cached; failures are not, so a file added later is picked up.
 */
function tryLoadPresetText(name: string): string | undefined {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;

  try {
    const url = new URL(`../.agent-presets/${name}`, import.meta.url);
    const raw = readFileSync(fileURLToPath(url), "utf8").trim();
    if (raw.length > 0) {
      cache.set(name, raw);
      return raw;
    }
  } catch {
    // fall through — missing file is a legitimate outcome here
  }
  return undefined;
}

export { loadPresetText, tryLoadPresetText };
