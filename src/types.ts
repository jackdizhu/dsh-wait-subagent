/**
 * dsh-wait-subagent — loose host-surface typings.
 *
 * The plugin talks to DeepSeek Harness through a deliberately narrow,
 * feature-detected surface (the same policy the JS implementation used).
 * These interfaces model exactly that surface: every field the host may omit
 * is optional, unknown payload shapes arrive as `unknown`/`any`, and nothing
 * here hard-depends on a host version. Real types from the peer packages
 * (`defineTool`'s schema inference, `createUserMessage`) are used at their
 * call boundaries; everything cordis-shaped stays loose on purpose.
 */

/** Optional logger shape (every method optional, never assumed present). */
export interface LoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}

/** Anything disposable: cordis `on()` returns these, tools.register too. */
export type Disposer = () => void;

/** The slice of an agent object this plugin touches (live children included). */
export interface AgentLike {
  id: string;
  ctx: {
    effect(fn: () => unknown, name?: string): void;
    tools: { register(definition: unknown): Disposer };
  };
  status?: string;
  steer?(message: unknown): void;
  followup?(message: unknown): void;
  session?: unknown;
}

/** The plugin-scoped cordis context, narrowed to the services used here. */
export interface PluginContext {
  /**
   * Subscribe to a lifecycle event. Waterfall events (`agent/pre-step`)
   * invoke the listener as `(payload, next)` — a listener that does not own
   * the decision MUST call and return `next()`. Emit-style events invoke it
   * with the payload only. Returns the disposer.
   */
  on(
    event: string,
    listener: (payload: any, next: () => unknown) => unknown,
  ): Disposer;
  agents: {
    roots(): AgentLike[];
    get(id: string): AgentLike | undefined;
  };
  subagents: {
    listChildren(parentId: string, signal?: AbortSignal): Promise<{ id: string }[]>;
    startActivation(input: Record<string, unknown>): Promise<{ result: Promise<unknown> }>;
  };
  /** Service locator (`agentPresets`, `goals`, `workingDirectory`, ...). */
  get(service: string): any;
  logger?: LoggerLike;
  /** Fiber-managed teardown hook; absent on older hosts. */
  effect?(fn: () => unknown, name?: string): void;
}

/** Stop-reason literals carried by `subagent/end` and the wait results. */
export type StopReason =
  | "completed"
  | "aborted"
  | "error"
  | "max-tokens"
  | "refusal"
  | "unknown";

/** Liveness diagnostics shared by the status probe and timeout payloads. */
export interface DiagnosticsLike {
  observed: boolean;
  lastActivityAgoMs?: number;
  turnCount?: number;
  recentOutputs?: string[];
}
