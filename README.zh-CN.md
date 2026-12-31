# dsh-direct-chat

[English](./README.md) | 简体中文

把 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) 从单个 Agent 客户端，升级为所有编程 Agent 的统一工作台——**原生终端双向活会话**、**DSH 模型源与跨 Agent 协作**、**开放 ACP 插件生态**。

## 三个核心能力

1. **原生终端 ↔ DSH 双向活会话**
   - 在 DSH Web、桌面端与移动端直接连接本机 **Claude Code**、**Codex** 和 **Antigravity CLI (`agy`)**，沿用真实原生会话 ID。
   - 终端里开始的会话可直接进 DSH 继续聊，再回到终端 `--resume` 续写，始终是同一段可写历史，而非静态导入导出。
   - 末轮崩溃前缀自动自愈、冲突分叉可显式「以本机 CLI 历史为准同步」；Codex/AGY 同步原生归档，Claude Code 仅在 DSH 本地隐藏。
2. **共享 DSH 模型源与跨 Agent 协作**
   - 内置 CLI 或经授权的 ACP 插件可直接调用 DSH 模型源（**自动 / 直连 / 兼容**），随时切换模型、账号、推理等级或速度档位，不复制工作区。
   - 支持整段对话交接（可选源模型摘要）、单条回复跨会话发送（目标忙时拒绝而非打断）、持久化跨会话协作条与 CLI 目标可选单次「自动回传」、`@` 引用最多 3 个会话只读查阅，以及流式 `/btw` 独立旁问便签。
   - 原生对齐的会话面板（工作区环境与「编辑工作区」入口、多目录与不可用目录检测、Git 分支/Worktree 与本地改动统计、就地「会话配置」菜单含内置原生默认与支持直接「使用」的管理弹窗、MCP 入口、协作内联回传及可展开后台任务），内置工作区右侧栏（文件树、代码/Markdown/PDF/表格/音视频预览、Git Diff 审查、嵌入式终端）、Git Worktree 隔离、额度监控与跨会话审批小助手（`SessionPet`）。
3. **开放 Agent 平台（`dsh-direct-chat/acp` + UI 插槽）**
   - 内置 `claude`、`codex`、`agy` 通过 Cordis `directChat` 服务以独立可开关子插件方式注册。
   - 基于 `dsh-direct-chat/acp`，只需极简代码即可把任意 **Agent Client Protocol (ACP)** CLI 接入为标准 DSH 插件（支持 `skillsDir` 接入命名会话配置），无需修改 Direct Chat 源码。
   - 公开 4 个前端 UI 插槽（`dsh-direct-chat/ui-slots`）：消息操作栏、工具卡片、输入框按钮与设置扩展区。

## 架构概览

```mermaid
flowchart LR
  UI["DSH Web / 桌面端 / 移动端"] --> Core["Direct Chat 核心 (SQLite / 路由 / 交接 / UI 插槽)"]
  Core --> Builtin["内置子插件 (claude / codex / agy)"]
  Core --> ACP["外部 ACP 插件 (dsh-direct-chat/acp)"]
  Builtin --> Native["本机 CLI 与原生历史"]
  ACP --> Native
  Core --> DSH["DSH 模型源 (需显式授权)"]
```

## 快速开始

**前置条件**
- Direct Chat `0.2.0-rc.2` 适配 **DSH `0.4.0-rc.1` – `0.4.0-rc.2`**（`>=0.4.0-rc.1 <=0.4.0-rc.2`），安装前请用 `dsh --version` 对照[逐版兼容表](docs/compatibility.zh-CN.md)。
- 本机至少已安装一个支持的 CLI（`claude`、`codex` 或 `agy`），或任意外部 ACP 引擎插件。

仓库已包含预编译的 `ui/client.js`，克隆即可使用：

```bash
git clone https://github.com/lizi002/dsh-direct-chat.git direct-chat
```

在 DSH 插件配置中引入或链接 `direct-chat`（或使用 `dsh plugin --profile web add --offline <路径.tgz>` 安装本地包）并重启 `dsh`。

| 平台 | 验证状态 |
| --- | --- |
| Linux（`dsh 0.4.0-rc.1` – `0.4.0-rc.2`） | 服务端/UI 构建、严格 TS 检查、全量单测（1,834 项：1,821 通过 / 13 跳过 / 0 失败）与 Playwright 浏览器测试（36/36 通过）通过 |
| Windows | 已通过隔离试装与本机模拟服务验证（[Windows 试装指南](docs/windows-preview.zh-CN.md)），桌面窗口待验 |
| macOS | 待实机验证 |

## 工程与安全基线

- **全量严格 TypeScript**：服务端、引擎、前端、测试与构建脚本零手写 JS（`npm run check`）。
- **自动化验证**：1,830+ 项单测与契约测试及 Playwright 浏览器测试，服务端与前端 `ui/client.js` 可复现构建。
- **SQLite 事务存储**：旧版 JSON 自动导入并逐条校验后才退役原件，冲突不覆盖（详见[升级说明](docs/upgrading.zh-CN.md)与[会话数据归属](docs/session-data-ownership.zh-CN.md)）。
- **显式安全边界**：仅 owner 可访问（`connection.admit`）、工作区路径包含校验、秘密问答不写入历史、登录终端一次性私密隔离、外部插件默认无权访问 DSH 模型源。

## 使用边界与署名声明

- Direct Chat 编排的是**用户本机自行安装和持有的 CLI**，以 **API Key、DSH 模型源或用户本机已有 CLI 认证**为主链路；不分发上游 CLI，不代他人转售或共享第三方订阅，请遵守各 CLI 提供方的服务条款。
- 内置引擎图标来自 [Lobe Icons](ui/engine-logos/README.md)（MIT 许可，96 px 光栅化）。Claude / Anthropic、Codex / OpenAI、Antigravity / Google 与 DeepSeek 均归各自权利人所有；本项目为独立社区插件，与上述厂商无隶属或背书关系。

## 深度文档索引

- [升级会话存储](docs/upgrading.zh-CN.md) · [高级配置（命名会话配置、终端续聊、DSH 模型路由）](docs/advanced-config.zh-CN.md)
- [逐版兼容表](docs/compatibility.zh-CN.md) · [Windows 试装指南](docs/windows-preview.zh-CN.md)
- [原生终端续聊验收](docs/native-resume.zh-CN.md) · [账号边界](docs/account-boundaries.zh-CN.md) · [会话数据归属](docs/session-data-ownership.zh-CN.md)
- [已知问题与架构权衡](docs/known-issues.md) · [项目审查记录](docs/project-review.zh-CN.md)
- [引擎插件契约](engines/README.md) · [ACP 插件模板](examples/acp-dsh-plugin/README.md) · [AI 适配提示词模板](engines/ADAPTER-PROMPT.zh-CN.md)

## 本地开发

请编辑 TypeScript 源码（`.mts` / `.ts` / `.tsx`），不要手改生成的 `.mjs` 或 `ui/client.js`：

```bash
npm run build:server
npm run build:ui
npm test
```
