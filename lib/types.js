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
export {};
