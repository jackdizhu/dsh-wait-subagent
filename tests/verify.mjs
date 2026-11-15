#!/usr/bin/env node
/**
 * dsh-wait-subagent v1.5 acceptance checks (no test framework, node >= 22).
 *
 * Run: node tests/verify.mjs   (exit code 0 = all checks pass)
 *
 * Sources live in src/ (TypeScript) and build to lib/ via `npm run build`;
 * these checks scan BOTH layers:
 *
 *   1. Static assertions across every .ts file under src/ (recursive), every
 *      .js file under lib/ (recursive), plus package.json, README.md,
 *      README.zh-CN.md:
 *        - no legacy tool names (get_subagent_status's pre-rename spelling,
 *          wait_any_subagent) anywhere;
 *        - all five tool names present somewhere in src/ AND in lib/ as a
 *          whole (directory-level existence, files may divide the mentions)
 *          and, per file, in package.json / README.md / README.zh-CN.md;
 *        - NO machine-local absolute paths (drive letters, user dirs) in
 *          src/, lib/, .agent-presets/, cordis.patch.yml, package.json —
 *          the package must install and run identically on other machines.
 *   1b. Line budget: every src/ .ts file and lib/ .js file is <= 400 lines.
 *   2. package.json: version "1.5.0", typescript + @types/node are dev-only,
 *      `files` ships .agent-presets, and the DEFECT-02 peer-deps guard.
 *   2b. .agent-presets: guard-turn-close.md and dispatch-rules.md exist and
 *      are non-empty; the guard file carries the 【回合收尾守卫】 text; the
 *      rules file carries the core dispatch constraints.
 *   2c. presets loader: lib/presets.js reads .agent-presets/ relative to the
 *      compiled module and falls back cleanly on a missing file.
 *   3. Dynamic import of lib/index.js: name / inject / apply exports.
 *   4. Mock functional tests through the real defineTool pipeline
 *      (wait_every_subagent settled / timeout / pre-settled,
 *       wait_some_subagent first-of-N, unknown-id rejection,
 *       get_subagent_status running/settled,
 *       send_to_subagent steer/followup/foreign-id/already-settled/
 *       feature-detection/empty-message) — these assert behavior, so the
 *      TS migration must keep them passing unchanged.
 *   5. Source-level module contract: the task-scheduler modules exist under
 *      src/ with their expected exports, and their built counterparts exist
 *      under lib/.
 *   6. Functional: write-scope arbitration + config resolution (built lib/).
 *
 * If @deepseek-ai/dsh-tools fails to resolve, runs `npm install` in the
 * project root once, then retries the import.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { execSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Tiny check harness
// ---------------------------------------------------------------------------

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, pass: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    checks.push({ name, pass: false });
    console.log(`FAIL  ${name}`);
    console.log(`      ${err && err.stack ? err.stack.split("\n").slice(0, 4).join("\n      ") : String(err)}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function assertDeepEqual(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${msg} — expected ${e}, got ${a}`);
}

// ---------------------------------------------------------------------------
// Mock DSH host (see brief: ctx.on returns disposer + sync emit; effect runs
// fn synchronously; tools.register captures definitions; listChildren and
// agents.get are controllable).
// ---------------------------------------------------------------------------

function makeMock({ children = [], live = [] } = {}) {
  const listeners = new Map();
  const registeredTools = [];
  const liveSet = new Set(live);
  const startActivationCalls = [];

  // One stable live child object per live id: status + steer/followup spies
  // (spy arrays record each call's argument) for the send_to_subagent tests.
  const liveAgents = new Map(
    live.map((id) => {
      const child = {
        id,
        status: "running",
        steer: (msg) => child.steerCalls.push(msg),
        followup: (msg) => child.followupCalls.push(msg),
        steerCalls: [],
        followupCalls: [],
      };
      return [id, child];
    }),
  );

  const agent = {
    id: "root-agent-0",
    ctx: {
      effect(fn) {
        fn();
      },
      tools: {
        register(def) {
          registeredTools.push(def);
          return () => {};
        },
      },
    },
  };

  const ctx = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return () => {
        const arr = listeners.get(event);
        const i = arr.indexOf(handler);
        if (i >= 0) arr.splice(i, 1);
      };
    },
    emit(event, info) {
      for (const h of [...(listeners.get(event) ?? [])]) h(info);
    },
    agents: {
      roots: () => [agent],
      // Live registry: one stable child object per live id, carrying a
      // status plus steer/followup spies so send_to_subagent tests can
      // assert exactly which delivery API was invoked. Removing an id from
      // liveSet simulates settlement (get starts returning undefined).
      get: (id) => (liveSet.has(id) ? liveAgents.get(id) : undefined),
    },
    subagents: {
      listChildren: async () => children.map((id) => ({ id })),
      // startActivation spy: records each request so the executor-fallback
      // tests can assert the exact agentPreset / prompt payload sent.
      startActivation: async (request) => {
        startActivationCalls.push(request);
        return { result: Promise.resolve() };
      },
    },
    // Default ctx.get: callable but serving nothing (the tools/dispatch tool
    // reads ctx.get("workingDirectory") on every execute). The executor-
    // fallback tests treat "service missing" as the fallback trigger; tests
    // that need a preset service overwrite ctx.get.
    get: () => undefined,
    startActivationCalls,
  };

  return { ctx, agent, registeredTools, liveSet, liveAgents, startActivationCalls };
}

/** Let the awaited listChildren continuation (listener attach) finish. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function toolByName(registeredTools, name) {
  const def = registeredTools.find((t) => t.name === name);
  assert(def !== undefined, `tool "${name}" was not registered`);
  return def;
}

function renderText(def, args, value) {
  const blocks = def.output.render(args, value);
  return blocks.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\n");
}

/** Editor-style line count: physical lines, trailing newline not a line. */
function lineCount(text) {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

/** Every .ts file under src/, recursive, as slash-separated repo-relative paths. */
function collectSrcTsFiles() {
  const srcDir = path.join(root, "src");
  return readdirSync(srcDir, { recursive: true })
    .filter((rel) => rel.endsWith(".ts") && statSync(path.join(srcDir, rel)).isFile())
    .map((rel) => `src/${rel.split(path.sep).join("/")}`)
    .sort();
}

/** Every .js file under lib/, recursive, as slash-separated repo-relative paths. */
function collectLibJsFiles() {
  const libDir = path.join(root, "lib");
  return readdirSync(libDir, { recursive: true })
    .filter((rel) => rel.endsWith(".js") && statSync(path.join(libDir, rel)).isFile())
    .map((rel) => `lib/${rel.split(path.sep).join("/")}`)
    .sort();
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function main() {
  // -- 1. Static assertions -------------------------------------------------
  // Scan scope: every .ts file under src/ + every .js file under lib/
  // (both recursive) + package.json + README.md + README.zh-CN.md. Legacy
  // names must appear nowhere; the five tool names must exist somewhere in
  // src/ and somewhere in lib/ as a whole, and per-file in package.json and
  // the two READMEs.
  const srcTsFiles = collectSrcTsFiles();
  const libJsFiles = collectLibJsFiles();
  const scannedFiles = [...srcTsFiles, ...libJsFiles, "package.json", "README.md", "README.zh-CN.md"];
  const texts = new Map(
    scannedFiles.map((f) => [f, readFileSync(path.join(root, ...f.split("/")), "utf8")]),
  );
  const legacyPatterns = [/(?<!get_)subagent_status/, /wait_any_subagent/];
  const newTools = [
    "wait_subagent",
    "get_subagent_status",
    "wait_some_subagent",
    "wait_every_subagent",
    "send_to_subagent",
  ];

  for (const [file, text] of texts) {
    for (const pattern of legacyPatterns) {
      await check(`static: ${file} has no legacy name matching ${pattern}`, () => {
        const m = text.match(pattern);
        assert(m === null, `legacy tool name ${m?.[0]} found in ${file}`);
      });
    }
  }

  const srcCombined = srcTsFiles.map((f) => texts.get(f)).join("\n");
  for (const tool of newTools) {
    await check(`static: src/ (whole directory) mentions "${tool}"`, () => {
      assert(srcCombined.includes(tool), `"${tool}" missing from the entire src/ directory`);
    });
  }

  const libCombined = libJsFiles.map((f) => texts.get(f)).join("\n");
  for (const tool of newTools) {
    await check(`static: lib/ (whole directory) mentions "${tool}"`, () => {
      assert(libCombined.includes(tool), `"${tool}" missing from the entire lib/ directory`);
    });
  }

  const nonSourceFiles = scannedFiles.filter((f) => !f.startsWith("src/") && !f.startsWith("lib/"));
  for (const file of nonSourceFiles) {
    for (const tool of newTools) {
      await check(`static: ${file} mentions "${tool}"`, () => {
        assert(texts.get(file).includes(tool), `"${tool}" missing from ${file}`);
      });
    }
  }

  // -- 1a. No machine-local absolute paths -----------------------------------
  // The package must be machine-independent: a checkout, an npm install, or
  // a linked profile on ANY computer must behave identically. Drive-letter
  // paths, this repo's parent dirs, and usernames are all forbidden in the
  // shipped sources, presets, and packaging metadata.
  const pathScanFiles = [
    ...srcTsFiles,
    ...libJsFiles,
    ".agent-presets/guard-turn-close.md",
    ".agent-presets/dispatch-rules.md",
    ".agent-presets/main-agent-prompt.md",
    ".agent-presets/subagent-prompt.md",
    "cordis.patch.yml",
    "package.json",
    "tsconfig.json",
  ];
  const pathPatterns = [
    // Drive-letter paths only when not part of a URL scheme ("https://").
    [/(?<![A-Za-z0-9])[A-Za-z]:[\\/]/, "drive-letter absolute path"],
    [/global-user-data/i, "this machine's global-user-data directory"],
    [/jackdizhu/i, "this machine's username"],
  ];
  for (const file of pathScanFiles) {
    const text = readFileSync(path.join(root, ...file.split("/")), "utf8");
    for (const [pattern, label] of pathPatterns) {
      await check(`portable paths: ${file} has no ${label}`, () => {
        const m = text.match(pattern);
        assert(m === null, `${label} (${m?.[0]}) found in ${file}`);
      });
    }
  }

  // -- 1b. Line budget (per-file) --------------------------------------------
  for (const file of [...srcTsFiles, ...libJsFiles]) {
    await check(`line count: ${file} <= 400 lines`, () => {
      const n = lineCount(texts.get(file));
      console.log(`      ${file}: ${n} lines`);
      assert(n <= 400, `${file} has ${n} lines — exceeds the 400-line cap`);
    });
  }

  // -- 2. package.json -------------------------------------------------------
  let pkg;
  await check('package.json parses; version is "1.5.0"', () => {
    pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    assert(pkg.version === "1.5.0", `version is ${JSON.stringify(pkg.version)}, expected "1.5.0"`);
  });

  await check("package.json ships .agent-presets in files", () => {
    assert(
      Array.isArray(pkg.files) && pkg.files.includes(".agent-presets"),
      "files must include .agent-presets (the model-facing preset texts)",
    );
  });

  await check("package.json devDependencies carry typescript + @types/node", () => {
    assert(
      pkg.devDependencies && typeof pkg.devDependencies.typescript === "string",
      "typescript must be a devDependency (the build toolchain)",
    );
    assert(
      pkg.devDependencies && typeof pkg.devDependencies["@types/node"] === "string",
      "@types/node must be a devDependency (node built-ins used by src/)",
    );
  });

  // DEFECT-02 guard, generalized: every peer-provided @deepseek-ai package
  // (dsh-tools since v1.2.1, dsh-llm since v1.3.0) must be peer+dev only and
  // must never leak into runtime `dependencies`.
  const PEER_PACKAGES = ["@deepseek-ai/dsh-tools", "@deepseek-ai/dsh-llm"];
  await check("DEFECT-02 guard: dsh-tools and dsh-llm are peer+dev only, never runtime deps", () => {
    for (const pkgName of PEER_PACKAGES) {
      const short = pkgName.replace("@deepseek-ai/", "");
      assert(
        !pkg.dependencies || !pkg.dependencies[pkgName],
        `${short} must not appear in dependencies (DEFECT-02)`,
      );
      const peer = pkg.peerDependencies && pkg.peerDependencies[pkgName];
      assert(
        typeof peer === "string" && peer.includes("0.1.2-rc.1") && peer.includes("0.2.0-rc.2"),
        `peerDependencies missing/invalid ${short} range`,
      );
      assert(
        pkg.peerDependenciesMeta &&
          pkg.peerDependenciesMeta[pkgName] &&
          pkg.peerDependenciesMeta[pkgName].optional === true,
        `peerDependenciesMeta ${short} optional:true required`,
      );
      assert(
        pkg.devDependencies && pkg.devDependencies[pkgName] === "0.1.2-rc.1",
        `devDependencies ${short} must pin 0.1.2-rc.1`,
      );
    }
  });

  // -- 2b. .agent-presets ------------------------------------------------------
  const PRESET_FILES = [
    ".agent-presets/guard-turn-close.md",
    ".agent-presets/dispatch-rules.md",
    ".agent-presets/main-agent-prompt.md",
    ".agent-presets/subagent-prompt.md",
  ];
  for (const file of PRESET_FILES) {
    await check(`preset exists and is non-empty: ${file}`, () => {
      const p = path.join(root, ...file.split("/"));
      assert(existsSync(p), `${file} is missing on disk`);
      const text = readFileSync(p, "utf8").trim();
      assert(text.length > 0, `${file} is empty`);
    });
  }

  await check("preset guard-turn-close.md carries the 【回合收尾守卫】 correction text", () => {
    const text = readFileSync(path.join(root, ".agent-presets", "guard-turn-close.md"), "utf8");
    assert(text.includes("【回合收尾守卫】"), "the guard preset must carry the correction text header");
    assert(text.includes("ask_user_question"), "the guard preset must restate the three-way close choice");
  });

  await check("preset dispatch-rules.md carries the core dispatch constraints", () => {
    const text = readFileSync(path.join(root, ".agent-presets", "dispatch-rules.md"), "utf8");
    for (const needle of ["dispatch_tasks", "write_scope", "send_to_subagent", "wait_"]) {
      assert(text.includes(needle), `dispatch-rules.md must mention ${needle}`);
    }
  });

  await check("preset main-agent-prompt.md is the self-contained orchestrator prompt", () => {
    const text = readFileSync(path.join(root, ".agent-presets", "main-agent-prompt.md"), "utf8");
    for (const needle of ["编排代理", "TURN-CLOSE TRIAD", "dispatch_tasks", "wait_subagent", "send_to_subagent", "get_subagent_status"]) {
      assert(text.includes(needle), `main-agent-prompt.md must mention ${needle}`);
    }
    // Core-prompt policy: no rule-file references, no host-home placeholders,
    // no template variables — the preset must be self-contained.
    for (const banned of ["goal-rule.md", "security-rule.md", "<dsh_home>", "{{", ".agent-rules/"]) {
      assert(!text.includes(banned), `main-agent-prompt.md must stay self-contained (found "${banned}")`);
    }
  });

  await check("preset subagent-prompt.md is the zero-decision executor prompt", () => {
    const text = readFileSync(path.join(root, ".agent-presets", "subagent-prompt.md"), "utf8");
    for (const needle of ["执行体", "STALL", "DECISION_GAP", "SPEC_CONFLICT", "UNACHIEVABLE", "磁盘绝对路径"]) {
      assert(text.includes(needle), `subagent-prompt.md must mention ${needle}`);
    }
    for (const banned of ["<dsh_home>", "{{", ".agent-rules/"]) {
      assert(!text.includes(banned), `subagent-prompt.md must stay self-contained (found "${banned}")`);
    }
  });

  // -- 2c. presets loader (built lib/) -----------------------------------------
  let presetsModule;
  await check("import lib/presets.js: loadPresetText is a function", async () => {
    presetsModule = await import(pathToFileURL(path.join(root, "lib", "presets.js")).href);
    assert(
      typeof presetsModule.loadPresetText === "function",
      "presets.js must export loadPresetText as a function",
    );
  });

  if (presetsModule) {
    await check("loader: .agent-presets/guard-turn-close.md is read relative to lib/", () => {
      const text = presetsModule.loadPresetText("guard-turn-close.md", "FALLBACK");
      assert(
        text.includes("【回合收尾守卫】"),
        "loadPresetText must resolve the shipped preset file (got the fallback instead)",
      );
    });

    await check("loader: a missing preset file falls back cleanly", () => {
      const text = presetsModule.loadPresetText("definitely-not-shipped.md", "FALLBACK_TEXT");
      assert(
        text === "FALLBACK_TEXT",
        "a missing preset file must degrade to the fallback text",
      );
    });
  }

  // -- 3. Import the plugin ----------------------------------------------------
  let plugin;
  await check("import lib/index.js: name / inject / apply exports", async () => {
    const entry = pathToFileURL(path.join(root, "lib", "index.js")).href;
    try {
      plugin = await import(entry);
    } catch (err) {
      console.log("      initial import failed — running `npm install` and retrying once");
      execSync("npm install", { cwd: root, stdio: "inherit" });
      plugin = await import(entry);
    }
    assert(plugin.name === "dsh-wait-subagent", `name is ${plugin.name}`);
    assert(Array.isArray(plugin.inject), "inject is not an array");
    assert(typeof plugin.apply === "function", "apply is not a function");
  });

  if (!plugin) {
    console.log("\nplugin import failed — skipping mock functional checks");
    finish();
    return;
  }

  // -- 4. Mock functional tests ------------------------------------------------

  await check("wait_every_subagent: both end -> settled, ordered results + failed", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "wait_every_subagent");
    const args = { subagent_ids: ["id-a", "id-b"] };
    const signal = new AbortController().signal;
    const p = def.execute(args, { agent: m.agent, signal });
    await flush();
    m.ctx.emit("subagent/end", { id: "id-a", stopReason: "completed", lastAssistantMessage: "part A done" });
    m.ctx.emit("subagent/end", { id: "id-b", stopReason: "error", lastAssistantMessage: "boom: build failed" });
    const value = await p;
    assert(value.status === "settled", `status is ${value.status}`);
    assert(Array.isArray(value.results) && value.results.length === 2, "results must hold both ids");
    assertDeepEqual(value.results[0], { subagent_id: "id-a", stop_reason: "completed", closing_message: "part A done" }, "results[0]");
    assert(value.results[1].subagent_id === "id-b" && value.results[1].stop_reason === "error", "results[1] must be id-b/error");
    assertDeepEqual(value.failed, ["id-b"], "failed");
    const text = renderText(def, args, value);
    assert(text.includes("error"), "render text must mention the error stop_reason");
  });

  await check("wait_every_subagent: timeout -> pending carries id-b with observed field", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "wait_every_subagent");
    const args = { subagent_ids: ["id-a", "id-b"], timeout_ms: 300 };
    const signal = new AbortController().signal;
    const p = def.execute(args, { agent: m.agent, signal });
    await flush();
    m.ctx.emit("subagent/end", { id: "id-a", stopReason: "completed", lastAssistantMessage: "only A finished" });
    const value = await p;
    assert(value.status === "timeout", `status is ${value.status}`);
    assert(Array.isArray(value.pending) && value.pending.length === 1, "pending must list exactly the still-running id");
    assert(value.pending[0].subagent_id === "id-b", "pending must be id-b");
    assert(typeof value.pending[0].observed === "boolean", "pending entry must carry an observed field");
  });

  await check("wait_every_subagent: pre-settled children -> immediate settled with stop_reason unknown", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: [] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "wait_every_subagent");
    const args = { subagent_ids: ["id-a", "id-b"] };
    const signal = new AbortController().signal;
    const value = await def.execute(args, { agent: m.agent, signal });
    assert(value.status === "settled", `status is ${value.status}`);
    assert(value.results.length === 2, "both children must be reported");
    assert(value.results[0].subagent_id === "id-a" && value.results[0].stop_reason === "unknown", "id-a must be unknown/pre-settled");
    assert(value.results[1].subagent_id === "id-b" && value.results[1].stop_reason === "unknown", "id-b must be unknown/pre-settled");
    assertDeepEqual(value.failed, ["id-a", "id-b"], "failed");
  });

  await check("wait_some_subagent: first-of-N kept — emits id-b first -> resolves id-b", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "wait_some_subagent");
    const args = { subagent_ids: ["id-a", "id-b"] };
    const signal = new AbortController().signal;
    const p = def.execute(args, { agent: m.agent, signal });
    await flush();
    m.ctx.emit("subagent/end", { id: "id-b", stopReason: "completed", lastAssistantMessage: "B finished first" });
    const value = await p;
    assert(value.status === "settled", `status is ${value.status}`);
    assert(value.subagent_id === "id-b", `"any" semantics broken: resolved ${value.subagent_id}`);
  });

  await check("unknown ids: wait_some_subagent and wait_every_subagent both reject", async () => {
    for (const toolName of ["wait_some_subagent", "wait_every_subagent"]) {
      const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
      plugin.apply(m.ctx);
      const def = toolByName(m.registeredTools, toolName);
      const args = { subagent_ids: ["id-a", "id-not-mine"] };
      let rejected = false;
      try {
        await def.execute(args, { agent: m.agent, signal: new AbortController().signal });
      } catch {
        rejected = true;
      }
      assert(rejected, `${toolName} did not reject an unknown id`);
    }
  });

  await check("get_subagent_status: running+unobserved and settled paths", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "get_subagent_status");
    const signal = new AbortController().signal;
    const running = await def.execute({ subagent_id: "id-a" }, { agent: m.agent, signal });
    assertDeepEqual(running, { status: "running", subagent_id: "id-a", observed: false }, "live child");
    m.liveSet.delete("id-a"); // child settled -> removed from the live registry
    const settled = await def.execute({ subagent_id: "id-a" }, { agent: m.agent, signal });
    assertDeepEqual(settled, { status: "settled", subagent_id: "id-a", observed: false }, "settled child");
  });

  await check("send_to_subagent: running child -> steer called with plugin/relay user message", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "send_to_subagent");
    const child = m.liveAgents.get("id-a");
    child.status = "running";
    const value = await def.execute(
      { subagent_id: "id-a", message: "skip the docs step, go straight to tests" },
      { agent: m.agent, signal: new AbortController().signal },
    );
    assertDeepEqual(value, { delivered: true, subagent_id: "id-a", mode: "steer" }, "steer result");
    assert(child.steerCalls.length === 1, `steer must be called exactly once, got ${child.steerCalls.length}`);
    assert(child.followupCalls.length === 0, "followup must not be called for a running child");
    const msg = child.steerCalls[0];
    assert(msg && msg.role === "user", "delivered message must be a user-role message");
    assert(msg.id && typeof msg.id === "string" && msg.id.length > 0, "delivered message must carry a fresh id");
    assertDeepEqual(msg.content, [{ type: "text", text: "skip the docs step, go straight to tests" }], "steer message content");
    assert(
      msg.source && msg.source.kind === "plugin" && msg.source.plugin === "dsh-wait-subagent" && msg.source.form === "relay",
      "message source must be plugin/relay provenance identifying this plugin",
    );
    const text = renderText(def, { subagent_id: "id-a" }, value);
    assert(text.includes("id-a") && text.includes("steer"), "render text must mention the child id and steer mode");
  });

  await check("send_to_subagent: idle child -> followup called", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "send_to_subagent");
    const child = m.liveAgents.get("id-b");
    child.status = "idle";
    const value = await def.execute(
      { subagent_id: "id-b", message: "also update the changelog when done" },
      { agent: m.agent, signal: new AbortController().signal },
    );
    assertDeepEqual(value, { delivered: true, subagent_id: "id-b", mode: "followup" }, "followup result");
    assert(child.followupCalls.length === 1, `followup must be called exactly once, got ${child.followupCalls.length}`);
    assert(child.steerCalls.length === 0, "steer must not be called for an idle child");
    const msg = child.followupCalls[0];
    assert(msg && msg.role === "user", "delivered message must be a user-role message");
    assertDeepEqual(msg.content, [{ type: "text", text: "also update the changelog when done" }], "followup message content");
  });

  await check("send_to_subagent: foreign id (not your child) -> rejected", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "send_to_subagent");
    let rejected = false;
    try {
      await def.execute(
        { subagent_id: "id-not-mine", message: "hello" },
        { agent: m.agent, signal: new AbortController().signal },
      );
    } catch (err) {
      rejected = true;
      assert(
        String(err.message).includes("not one of your subagents"),
        `rejection message should mirror the wait tools' wording, got: ${err.message}`,
      );
    }
    assert(rejected, "send_to_subagent must reject a foreign subagent id");
  });

  await check("send_to_subagent: own id but settled -> delivered:false + already_settled, no delivery calls", async () => {
    const m = makeMock({ children: ["id-a", "id-b"], live: ["id-a", "id-b"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "send_to_subagent");
    m.liveSet.delete("id-a"); // settled: gone from the live registry
    const value = await def.execute(
      { subagent_id: "id-a", message: "anyone there?" },
      { agent: m.agent, signal: new AbortController().signal },
    );
    assertDeepEqual(value, { delivered: false, subagent_id: "id-a", reason: "already_settled" }, "settled result");
    const text = renderText(def, { subagent_id: "id-a" }, value);
    assert(
      text.includes("already settled") && text.includes("NOT delivered"),
      "render text must honestly report non-delivery and non-revival",
    );
  });

  await check("send_to_subagent: legacy host object without steer/followup -> feature-detection error", async () => {
    const m = makeMock({ children: ["id-a"], live: ["id-a"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "send_to_subagent");
    // Simulate an older DSH host: live registry returns a bare object.
    m.liveAgents.set("id-a", { id: "id-a", status: "running" });
    let rejected = false;
    try {
      await def.execute(
        { subagent_id: "id-a", message: "ping" },
        { agent: m.agent, signal: new AbortController().signal },
      );
    } catch (err) {
      rejected = true;
      assert(
        String(err.message).includes("does not expose the agent delivery API"),
        `feature-detection message mismatch, got: ${err.message}`,
      );
    }
    assert(rejected, "send_to_subagent must throw on hosts without the delivery API");
  });

  await check("send_to_subagent: empty message -> rejected", async () => {
    const m = makeMock({ children: ["id-a"], live: ["id-a"] });
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "send_to_subagent");
    for (const bad of ["", "   ", undefined]) {
      let rejected = false;
      try {
        await def.execute({ subagent_id: "id-a", message: bad }, { agent: m.agent, signal: new AbortController().signal });
      } catch {
        rejected = true;
      }
      assert(rejected, `empty/blank message (${JSON.stringify(bad)}) must be rejected`);
    }
  });

  // -- 4b. Executor prompt fallback (dispatch_tasks) ----------------------------
  // When the host cannot honor the configured executor preset, the execute
  // route drops agentPreset and prefixes each task prompt with the packaged
  // zero-decision persona (.agent-presets/subagent-prompt.md).

  await check("dispatch_tasks: no preset service -> agentPreset dropped, persona prefix injected", async () => {
    const m = makeMock({ children: ["id-a"], live: ["id-a"] }); // ctx.get absent => no preset service
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "dispatch_tasks");
    const value = await def.execute(
      { tasks: [{ kind: "execute", label: "edit readme", prompt: "rewrite the README intro", write_scope: ["docs/"] }] },
      { agent: m.agent, signal: new AbortController().signal },
    );
    assert(value.tasks[0].state === "started", `task state is ${value.tasks[0].state}`);
    await flush();
    assert(m.startActivationCalls.length === 1, "exactly one startActivation expected");
    const req = m.startActivationCalls[0];
    assert(req.request.agentPreset === undefined, `agentPreset must be dropped on fallback, got ${JSON.stringify(req.request.agentPreset)}`);
    const text = req.request.prompt[0].text;
    assert(text.includes("零决策执行体"), "the prompt must be prefixed with the packaged executor persona");
    assert(text.includes("rewrite the README intro"), "the original task prompt must be preserved after the persona");
    assert(text.indexOf("零决策执行体") < text.indexOf("rewrite the README intro"), "persona must come BEFORE the task prompt");
  });

  await check("dispatch_tasks: preset service confirms executor exists -> legacy payload (agentPreset kept, no prefix)", async () => {
    const m = makeMock({ children: ["id-a"], live: ["id-a"] });
    m.ctx.get = (service) =>
      service === "agentPresets" ? { get: (name) => ({ id: name }) } : undefined;
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "dispatch_tasks");
    await def.execute(
      { tasks: [{ kind: "execute", label: "edit files", prompt: "plain task", write_scope: ["src/"] }] },
      { agent: m.agent, signal: new AbortController().signal },
    );
    await flush();
    assert(m.startActivationCalls.length === 1, "exactly one startActivation expected");
    const req = m.startActivationCalls[0];
    assert(req.request.agentPreset === "executor", `agentPreset must stay "executor", got ${JSON.stringify(req.request.agentPreset)}`);
    assert(req.request.prompt[0].text === "plain task", "the prompt must be untouched when the preset exists");
  });

  await check("dispatch_tasks: execute.executorFallback=false -> legacy payload even without a preset service", async () => {
    const m = makeMock({ children: ["id-a"], live: ["id-a"] });
    plugin.apply(m.ctx, { execute: { executorFallback: false } });
    const def = toolByName(m.registeredTools, "dispatch_tasks");
    await def.execute(
      { tasks: [{ kind: "execute", label: "edit files", prompt: "untouched task", write_scope: ["src/"] }] },
      { agent: m.agent, signal: new AbortController().signal },
    );
    await flush();
    assert(m.startActivationCalls.length === 1, "exactly one startActivation expected");
    const req = m.startActivationCalls[0];
    assert(req.request.agentPreset === "executor", "agentPreset must stay when the fallback is disabled");
    assert(req.request.prompt[0].text === "untouched task", "the prompt must be untouched when the fallback is disabled");
  });

  await check("dispatch_tasks: explore route never gets the persona prefix", async () => {
    const m = makeMock({ children: ["id-a"], live: ["id-a"] }); // no preset service
    plugin.apply(m.ctx);
    const def = toolByName(m.registeredTools, "dispatch_tasks");
    await def.execute(
      { tasks: [{ kind: "explore", label: "explore code", prompt: "survey the modules" }] },
      { agent: m.agent, signal: new AbortController().signal },
    );
    await flush();
    assert(m.startActivationCalls.length === 1, "exactly one startActivation expected");
    const req = m.startActivationCalls[0];
    assert(req.request.prompt[0].text === "survey the modules", "explore prompts must never be prefixed");
    assert(req.agentPreset === undefined, "explore routes carry no agentPreset anyway");
  });

  // -- 5. Task-scheduler dispatch surface: presence, budgets, exports ----------
  // Modules added by the dispatch/guard work. Presence first (src/ sources
  // AND their built lib/ counterparts), then the per-file 400-line budget
  // (mirrors §1b), then the literal exports each module must carry so a
  // refactor cannot silently drop one.
  const NEW_MODULES = [
    "config",
    "delegate/write-scope",
    "delegate/dispatch",
    "delegate/executor-fallback",
    "tools/dispatch",
    "guard/turn-close",
    "presets",
  ];

  for (const mod of NEW_MODULES) {
    await check(`new module exists: src/${mod}.ts`, () => {
      assert(existsSync(path.join(root, "src", ...mod.split("/")) + ".ts"), `src/${mod}.ts is missing on disk`);
    });
    await check(`built module exists: lib/${mod}.js`, () => {
      assert(existsSync(path.join(root, "lib", ...mod.split("/")) + ".js"), `lib/${mod}.js is missing — run \`npm run build\``);
    });
  }

  // src/config.ts — the resolved-config surface and its defaults.
  await check('config.ts exports: composedPresetId + resolveConfig', () => {
    const text = texts.get("src/config.ts");
    assert(
      text.includes("composedPresetId") && text.includes("resolveConfig"),
      "config.ts must export composedPresetId and resolveConfig",
    );
  });

  await check('config.ts defaults: execute.agentPreset "executor"', () => {
    assert(texts.get("src/config.ts").includes('"executor"'), 'config.ts defaults must name the "executor" preset');
  });

  await check('config.ts defaults: execute.reasoningEffort "minimal"', () => {
    assert(texts.get("src/config.ts").includes('"minimal"'), 'config.ts defaults must set reasoningEffort "minimal"');
  });

  await check("config.ts defaults: dispatch.concurrency 3", () => {
    assert(texts.get("src/config.ts").includes("concurrency: 3"), "config.ts defaults must set concurrency: 3");
  });

  await check("config.ts validation messages carry the dsh-wait-subagent config: prefix", () => {
    assert(
      texts.get("src/config.ts").includes("dsh-wait-subagent config:"),
      "config.ts validation errors must be prefixed with `dsh-wait-subagent config:`",
    );
  });

  // src/delegate/write-scope.ts — normalization + prefix arbitration exports.
  await check("write-scope.ts exports: normalizeScope / scopesConflict / createScopeQueue", () => {
    const text = texts.get("src/delegate/write-scope.ts");
    for (const [name, needle] of [
      ["normalizeScope", "export function normalizeScope"],
      ["scopesConflict", "export function scopesConflict"],
      ["createScopeQueue", "export function createScopeQueue"],
    ]) {
      assert(text.includes(needle), `write-scope.ts must export ${name} (looked for \`${needle}\`)`);
    }
  });

  // src/delegate/dispatch.ts — routing + dispatcher factory.
  await check("dispatch.ts exports: planRoute + createDispatcher", () => {
    const text = texts.get("src/delegate/dispatch.ts");
    assert(text.includes("export function planRoute"), "dispatch.ts must export planRoute");
    assert(text.includes("export function createDispatcher"), "dispatch.ts must export createDispatcher");
  });

  await check('dispatch.ts routes: agentPreset + reasoningEffort + delivery: "caller"', () => {
    const text = texts.get("src/delegate/dispatch.ts");
    assert(text.includes("agentPreset"), "dispatch.ts must carry agentPreset through the execute route");
    assert(text.includes("reasoningEffort"), "dispatch.ts must carry reasoningEffort through the execute route");
    assert(/delivery\s*:\s*"caller"/.test(text), 'dispatch.ts must start children with delivery: "caller"');
  });

  await check("executor-fallback.ts carries the conservative executor prompt fallback", () => {
    const text = texts.get("src/delegate/executor-fallback.ts");
    assert(text.includes("executorFallback"), "executor-fallback.ts must read the execute.executorFallback switch");
    assert(text.includes("hostHasExecutorPreset"), "executor-fallback.ts must feature-detect the host preset service");
    assert(text.includes("subagent-prompt.md"), "the fallback persona must come from .agent-presets/subagent-prompt.md");
    // Conservative-detection policy: an unanswerable probe must keep the
    // legacy behavior instead of degrading hosts that have the preset.
    assert(text.includes("keep legacy behavior"), "the probe must document/apply the conservative fallback policy");
  });

  await check("dispatch.ts wires the executor fallback helper", () => {
    const text = texts.get("src/delegate/dispatch.ts");
    assert(text.includes("createExecutorFallback"), "dispatch.ts must wire the executor fallback helper");
    assert(text.includes("executorFallback.apply"), "dispatch.ts must apply the fallback per task");
  });

  await check("config.ts defaults: execute.executorFallback true", () => {
    assert(
      texts.get("src/config.ts").includes("executorFallback: true"),
      'config.ts defaults must set execute.executorFallback: true',
    );
  });

  // src/tools/dispatch.ts — the tool definition itself.
  await check('tools/dispatch.ts defines name: "dispatch_tasks"', () => {
    assert(texts.get("src/tools/dispatch.ts").includes('name: "dispatch_tasks"'), "dispatch tool must be named dispatch_tasks");
  });

  await check("tools/dispatch.ts schema mentions write_scope", () => {
    assert(texts.get("src/tools/dispatch.ts").includes("write_scope"), "dispatch tool args must expose write_scope");
  });

  // src/guard/turn-close.ts — the guard's event + env + correction text.
  await check("guard/turn-close.ts listens on agent/turn-stopping", () => {
    assert(texts.get("src/guard/turn-close.ts").includes("agent/turn-stopping"), "guard must subscribe to agent/turn-stopping");
  });

  await check("guard/turn-close.ts listens on agent/pre-step", () => {
    assert(texts.get("src/guard/turn-close.ts").includes("agent/pre-step"), "guard must subscribe to agent/pre-step");
  });

  await check("guard/turn-close.ts returns next() from the agent/pre-step waterfall", () => {
    const text = texts.get("src/guard/turn-close.ts");
    assert(/\(payload,\s*next\)\s*=>/.test(text), "pre-step listener must accept the next callback");
    assert(text.includes("return next();"), "a waterfall listener that does not own the decision must return next(), or decision.kind throws");
  });

  await check("guard/turn-close.ts honours DSH_TURN_CLOSE_GUARD", () => {
    assert(texts.get("src/guard/turn-close.ts").includes("DSH_TURN_CLOSE_GUARD"), "guard must read DSH_TURN_CLOSE_GUARD");
  });

  await check("guard/turn-close.ts carries the 【回合收尾守卫】 fallback correction text", () => {
    assert(texts.get("src/guard/turn-close.ts").includes("【回合收尾守卫】"), "guard must fall back to the built-in correction text");
  });

  // src/presets.ts — relative-path resolution, never a machine-local path.
  await check("presets.ts resolves .agent-presets via import.meta.url (no absolute paths)", () => {
    const text = texts.get("src/presets.ts");
    assert(text.includes("import.meta.url"), "the preset loader must resolve relative to the compiled module");
    assert(text.includes(".agent-presets"), "the preset loader must name the .agent-presets directory");
    assert(text.includes("fallback"), "the preset loader must degrade to a built-in fallback");
  });

  // src/index.ts — wiring of every new module.
  for (const needle of ["resolveConfig", "createDispatcher", "defineDispatchTool", "registerTurnCloseGuard", "composedPresetId"]) {
    await check(`index.ts wires ${needle}`, () => {
      assert(texts.get("src/index.ts").includes(needle), `src/index.ts must reference ${needle}`);
    });
  }

  // Legacy wording must be gone: these two phrasings described the old
  // "effort is fixed by the host" behaviour and would contradict the new
  // route table.
  for (const file of ["src/guard/turn-close.ts", "src/index.ts"]) {
    await check(`static: ${file} has no legacy effort wording`, () => {
      const text = texts.get(file);
      assert(!text.includes("default effort"), `${file} still contains "default effort"`);
      assert(!text.includes("no effort parameter"), `${file} still contains "no effort parameter"`);
    });
  }

  // -- 6. Functional: write-scope arbitration + config resolution -----------
  let writeScope;
  await check("import lib/delegate/write-scope.js: three exports are functions", async () => {
    writeScope = await import(pathToFileURL(path.join(root, "lib", "delegate", "write-scope.js")).href);
    for (const name of ["normalizeScope", "scopesConflict", "createScopeQueue"]) {
      assert(typeof writeScope[name] === "function", `write-scope.js must export ${name} as a function`);
    }
  });

  if (writeScope) {
    await check("write-scope: nested prefix conflicts (c:/r/src vs c:/r/src/app.js)", () => {
      assertDeepEqual(
        writeScope.scopesConflict(["c:/r/src"], ["c:/r/src/app.js"]),
        true,
        "ancestor/descendant scopes must conflict",
      );
    });

    await check("write-scope: sibling prefixes do not conflict (c:/r/src vs c:/r/src2)", () => {
      assertDeepEqual(
        writeScope.scopesConflict(["c:/r/src"], ["c:/r/src2"]),
        false,
        "sibling-prefix scopes must not conflict",
      );
    });

    await check("write-scope: normalizeScope canonicalizes and dedupes case/backslash/trailing slash", () => {
      const normalized = writeScope.normalizeScope(["C:\\R\\Src\\", "c:/r/src"]);
      assert(Array.isArray(normalized), "normalizeScope must return an array");
      assert(normalized.length === 1, `duplicate spellings must collapse to one entry, got ${JSON.stringify(normalized)}`);
    });
  }

  let configModule;
  await check("import lib/config.js: resolveConfig is a function", async () => {
    configModule = await import(pathToFileURL(path.join(root, "lib", "config.js")).href);
    assert(typeof configModule.resolveConfig === "function", "config.js must export resolveConfig as a function");
  });

  if (configModule) {
    await check("resolveConfig(undefined) falls back to the documented defaults", () => {
      const resolved = configModule.resolveConfig(undefined);
      assert(resolved && typeof resolved === "object", "resolveConfig(undefined) must return an object");
      assert(resolved.dispatch.concurrency === 3, `dispatch.concurrency is ${resolved.dispatch.concurrency}, expected 3`);
      assert(resolved.execute.reasoningEffort === "minimal", `execute.reasoningEffort is ${resolved.execute.reasoningEffort}, expected "minimal"`);
      assert(resolved.guard.minSteps === 2, `guard.minSteps is ${resolved.guard.minSteps}, expected 2`);
    });

    await check("resolveConfig rejects concurrency 0 with the config: prefix", () => {
      let rejected = false;
      try {
        configModule.resolveConfig({ dispatch: { concurrency: 0 } });
      } catch (err) {
        rejected = true;
        assert(
          String(err.message).includes("dsh-wait-subagent config:"),
          `validation error must be prefixed, got: ${err.message}`,
        );
      }
      assert(rejected, "resolveConfig must reject dispatch.concurrency 0");
    });
  }

  finish();
}

function finish() {
  const failed = checks.filter((c) => !c.pass);
  console.log("\n----------------------------------------------------------");
  console.log(`${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((c) => c.name).join(" | ")}`);
    process.exit(1);
  }
  console.log("ALL CHECKS PASSED");
  process.exit(0);
}

main().catch((err) => {
  console.error(`verify script crashed: ${err?.stack ?? err}`);
  process.exit(1);
});
