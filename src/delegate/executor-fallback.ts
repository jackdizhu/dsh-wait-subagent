/**
 * dsh-wait-subagent — executor prompt fallback (task-scheduler v3).
 *
 * The execute route normally spawns children under the host's `executor`
 * preset (`config.execute.agentPreset`). On hosts that cannot honor that
 * preset, `createExecutorFallback(ctx, config)` keeps children zero-decision
 * anyway: each execute task's prompt is prefixed with the packaged
 * zero-decision persona (`.agent-presets/subagent-prompt.md`) and the
 * `agentPreset` is dropped from the activation request.
 *
 * Detection is conservative by design: only a *confirmed* absence (no preset
 * service at all, or a service that answers and reports the preset missing)
 * triggers the fallback. An unanswerable probe keeps the legacy behavior
 * (send agentPreset) rather than silently degrading hosts that do have the
 * preset. A missing preset file disables the fallback for the process
 * lifetime, again keeping the legacy behavior (warned once).
 *
 * Gated by `config.execute.executorFallback` (default true).
 */

import { tryLoadPresetText } from "../presets.js";
import type { ResolvedConfig } from "../config.js";
import type { PluginContext } from "../types.js";

/** Route decision: which activation backend carries the task. */
export interface DispatchPlan {
  provider: string;
  agentPreset: string | undefined;
  agentOptions: Record<string, string> | undefined;
}

/**
 * Build the executor-fallback helper shared by every dispatch_tasks call of
 * one plugin instance. The persona text and the probe outcome are cached, so
 * the file is read at most once and the probe runs per dispatch (cheap,
 * in-memory service lookups).
 */
export function createExecutorFallback(ctx: PluginContext, config: ResolvedConfig) {
  /** Cached executor persona text; null = not yet attempted, undefined = unavailable. */
  let personaCache: string | undefined | null = null;

  /**
   * Feature-detect whether the host can honor the configured executor preset.
   * Returns true ("keep legacy behavior") whenever the probe cannot answer
   * definitively.
   */
  function hostHasExecutorPreset(name: string): boolean {
    try {
      const get = typeof ctx.get === "function" ? ctx.get.bind(ctx) : undefined;
      const presets = get ? get("agentPresets") : undefined;
      if (presets === undefined || presets === null) return false;
      if (typeof presets.has === "function") return presets.has(name) === true;
      if (typeof presets.get === "function") {
        return presets.get(name) !== undefined && presets.get(name) !== null;
      }
      return true; // service exists, probe unknown → keep legacy behavior
    } catch {
      return true; // probe failure → keep legacy behavior
    }
  }

  /**
   * Load .agent-presets/subagent-prompt.md once. `undefined` (missing or
   * empty file) disables the fallback for the process lifetime — the legacy
   * behavior stays intact, with a warning.
   */
  function loadExecutorPrompt(): string | undefined {
    if (personaCache === null) {
      personaCache = tryLoadPresetText("subagent-prompt.md");
      if (personaCache === undefined) {
        try {
          ctx?.logger?.warn?.(
            "dsh-wait-subagent: .agent-presets/subagent-prompt.md unavailable — executor prompt fallback disabled",
          );
        } catch {
          // A throwing logger must not break dispatch.
        }
      }
    }
    return personaCache;
  }

  /**
   * Apply the fallback to one task: returns the (possibly) adjusted plan and
   * the final prompt text. Explore tasks and every "keep legacy" case pass
   * through untouched.
   */
  function apply(
    kind: "explore" | "execute",
    plan: DispatchPlan,
    prompt: string,
  ): { plan: DispatchPlan; promptText: string } {
    if (
      kind !== "execute" ||
      config.execute.executorFallback !== true ||
      config.execute.agentPreset === undefined ||
      hostHasExecutorPreset(config.execute.agentPreset)
    ) {
      return { plan, promptText: prompt };
    }

    const persona = loadExecutorPrompt();
    if (persona === undefined) return { plan, promptText: prompt };

    return {
      plan: { ...plan, agentPreset: undefined },
      promptText: persona + "\n\n---\n\n" + prompt,
    };
  }

  return { apply };
}
