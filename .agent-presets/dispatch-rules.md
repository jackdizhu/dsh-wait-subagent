# dsh-wait-subagent 核心 rules（task-scheduler）

本文件是 `dispatch_tasks` / `send_to_subagent` / 三个 wait 工具向模型声明的核心行为规则的最小集合，与工具 description 保持同源。只收核心约束，不复制宿主全局规则。

## 派发（dispatch_tasks）

1. **prompt 必须自包含**：子代理看不到父会话上下文，每个任务的 prompt 必须携带全部所需信息（背景、目标、验收标准、相关路径）。
2. **决策不下派**：分析与设计决策留在调用方会话内完成；`execute` 型子代理运行在零决策 executor 预设、最低推理档，只做执行（文件编辑/创建/写入）；`explore` 型子代理 fork 继承父上下文，用于并行调查与选项分析。宿主缺 executor 预设时（探测确认缺失，而非探测不了），自动以 `subagent-prompt.md` 的零决策执行体约束前置任务简报并省略 agentPreset——可经 `execute.executorFallback: false` 关闭。
3. **write_scope 串行**：声明了相同路径前缀（或前缀嵌套）的任务按 FIFO 串行执行；不相交 scope 并行。
4. **并发满槽即 REJECT**：并发上限由配置决定（默认 3），达到上限的新任务不排队占位，直接以失败状态如实返回，由调用方决定重试时机。

## 投递（send_to_subagent）

5. **运行中 → steer**：消息在子代理最近的 step 边界被消费。
6. **空闲 → followup**：消息开一个新 turn。
7. **已收尾 → 不可复活**：如实返回 `delivered: false` / `already_settled`，需继续工作请重派新子代理。

## 等待（wait_*）

8. **收尾含异常结束**：error / abort / max-tokens / refusal 均触发 `subagent/end` 并计为已收尾；用 `stop_reason` 区分成败，失败子代理不会挂起等待。
9. **单一子代理用 wait_subagent，并行收割用 wait_some_subagent（逐个），屏障汇总用 wait_every_subagent，中途探活用 get_subagent_status**。
10. **timeout 要宽裕**：优先省略 timeout_ms 等到自然收尾；确需设置时用分钟级数值，禁止用短超时轮询。

## 守卫（turn-close）

11. **回合收尾硬规**：有活动 goal 且步数达标的回合，禁止以纯文本收尾——三选一：继续工具调用 / 给出已落盘文件与下一步 / ask_user_question 停机（全文见 `guard-turn-close.md`，运行时加载，文件缺失时回退到内置同文）。
