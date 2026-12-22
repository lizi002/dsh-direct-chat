# 用 AI 快速为 Direct Chat 适配新 Agent 的提示词模板

把下面的提示词复制到任意 AI 编程助手（如 Claude Code、Codex、OpenCode、Antigravity），把开头方括号 `[...]` 里的信息替换成你要接入的 CLI，即可自动生成一个独立的标准 DSH 插件包（**无需修改 `direct-chat` 源码**），用 `dsh plugin --profile web add <路径或 GitHub 地址>` 就能安装。

---

## 复制用提示词

````markdown
请你为一个新的 AI CLI 工具编写一个独立的 DeepSeek Harness (`dsh`) 引擎插件包，用于接入 `dsh-direct-chat`（不需要修改 `dsh-direct-chat` 源码）。

## 目标信息（使用前请填写）
- 目标 CLI 名称与启动命令：[例如：Gemini CLI / `gemini --acp`，或 Goose / `goose acp`，或自定义 CLI]
- 插件输出目录：[例如：`./direct-chat-my-agent`]
- 本机 `direct-chat` 仓库路径（供参考类型）：[例如：`/path/to/direct-chat`]
- 协议类型：[自动探测是否支持 ACP / 已知支持 ACP / 非 ACP 自定义协议]
- 是否希望支持接入 DSH 模型源（可选）：[是 / 否 / 自动确认该 CLI 是否支持自定义 baseURL + apiKey]
- 是否需要附带自定义前端 UI 插槽（可选）：[否 / 是，说明要加在消息栏、工具卡片、输入框还是设置页]

---

## 必须遵守的架构与契约

### 1. 标准 DSH 插件包结构
创建独立目录，包含以下文件：
- `package.json`：
  - `"type": "module"`、`"main": "./dist/index.mjs"`
  - `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`
  - `"peerDependencies": { "dsh-direct-chat": "^0.2.0" }`（不要把 `dsh-direct-chat` 打进打包产物，也不要复制宿主依赖）
- `cordis.patch.yml`：
  ```yaml
  - insert:
      - id: direct-chat-<engine-id>
        name: dsh-direct-chat-<engine-id>
        config:
          args:
            - acp
  ```
- `index.mts`（严格 TypeScript，构建输出 `dist/index.mjs`）：
  ```ts
  export const name = 'direct-chat-<engine-id>'
  export const inject = ['directChat'] as const

  export function apply(ctx: { directChat: DirectChatService; effect(register: () => () => void): void }, config = {}) {
    ctx.effect(() => ctx.directChat.registerEngine(engine))
  }
  ```
- `tsconfig.json` & `README.md`（写明构建命令和 `dsh plugin --profile web add <路径或 GitHub 地址>` 安装方式）。

### 2. 优先走通用 ACP 工厂（`dsh-direct-chat/acp`）
先检查目标 CLI 是否原生支持 Agent Client Protocol（ACP，如 `<cli> acp` 或 `<cli> --acp`）。
- **如果支持 ACP**：直接 `import { createAcpEngine } from 'dsh-direct-chat/acp'`：
  - `createAcpEngine` **默认自动提供**：
    - `initialize` 握手与能力协商（图片/音频、`fork`、`session/close`、MCP 传输过滤）
    - `forkCapability: 'negotiated'`、`replayHistory: true`、`localArchive: true`
    - `acpHistory: true`（握手声明 `sessionCapabilities.list` 时自动通过 `session/list` + `session/load` 发现与回放本机历史，并自动过滤空占位草稿）
    - 新版 `configOptions` 与旧版 `models`/`modes`（`session/set_model`/`session/set_mode`/`current_mode_update`）自动兼容
    - ACP 规范通用的搜索/抓取摘要与预览、结构化错误提取、`tool_call` 执行输出与退出码、diff、elicitation 以及每轮 Token 用量归一化
    - 可选 `skillsDir`（`{ env, subdir? }` 或 `(context) => env`），自动接入命名会话配置（按会话暂存选中 Skills 并在 `session/new`/`session/load` 透传 MCP 服务器，关闭时清理）
    - 自动生成的适配能力矩阵（`features`），在右下角新引擎就绪浮层的「查看适配情况」弹窗、设置页 `✓ X/Y` 胶囊弹窗与输入框引擎菜单中按需展示 2 列 `✓ / —` 清单
    - 会话启用 DSH 模型源（`context.dsh`）时，自动接管 `model` 和 `reasoning_effort`（`category: 'thought_level'`）选择并按 `dshProtocol` 注入标准环境变量默认值（`ANTHROPIC_*` / `OPENAI_*` / `GEMINI_*`）
  - 只需填写 `id`、`label`、`command`、`args`，按需补充 `meta`、`skillsDir`、`terminalResumeArgs`、`dshProtocol`、`env(context)`，或轻量钩子 `transformToolUpdate`、`transformUserText`、`autoApprovePermission`、`transformStartupError`。
  - 若目标 CLI 在标准 ACP 之上还有专有选项、插话交接、段级用量或工具语义，直接基于 `dsh-direct-chat/acp` 导出的 `startAcpSession` / `createReplayAccumulator` / `normalizeAcpTurnUsage` 叠加适配；参考内置实现 [engines/agy/acp-adapter.mts](./agy/acp-adapter.mts)。
- **如果不支持 ACP**：仅使用 `import type` 引入 `dsh-direct-chat/engine-types`，直接实现 `EngineDefinition` / `PermissionEngineDefinition`（必须实现 `id`、`label`、`start(context)`，返回 `EngineSession`：`id`、`options`、`prompt`、`configure`、`cancel`、`close`，若会发权限审批则实现 `approve`）。

### 3. 容易踩坑的强约束（务必遵守）
1. **引擎 ID 与保留值**：`id` 必须小写字母开头（仅 `a-z0-9-_`），不能用保留 ID `native`；不要伪造内置引擎 ID（`claude`/`codex`/`agy`），不要用 `dsh:` 前缀注册 `configProfiles`。
2. **图标安全限制**：`meta.icon` 只能是 `<= 64 KiB` 的内联 `data:image/(png|jpeg|webp|gif|svg+xml);base64,...`，严禁远程 `http(s)://` URL。
3. **配置项 `category` 约定**：
   - 模型选项：`category: 'model'`
   - 推理强度选项：**必须是 `category: 'thought_level'`**（不要写成 `'reasoning'`，否则前端模型菜单不会显示）
   - 速度档位选项：`category: 'speed'` 或 `id: 'service_tier'`（自动集成到统一模型菜单）
   - 模式/权限选项：`category: 'mode'`
4. **DSH 模型源与安全边界**：
   - 若目标 CLI 支持自定义 `baseURL + apiKey`，在引擎定义中声明 `dshProtocol`（`'openai-responses'`、`'anthropic-messages'` 或 `'google-generative-ai'`）。
   - **绝对不要**尝试自授权访问 DSH；用户在右下角新引擎就绪浮层、适配能力弹窗或「Direct Chat 设置 → 引擎与账号」里点击「允许使用 DSH 模型源」后，Direct Chat 才会传入 `context.dsh = { protocol, baseUrl, token, controls }`。
   - **绝对不要**把 `context.dsh.token` 写入磁盘文件、日志或持久化配置（需内存级环境变量注入；如目标 CLI 需要 JSON 环境变量声明自定义模型，务必同时声明工具调用、推理、附件支持和上下文 `limit`）。
   - `openai-responses` 的本地桥路径为 `${baseUrl}/v1/responses`（Bearer token），`anthropic-messages` 为 `${baseUrl}/v1/messages`（`x-api-key`），`google-generative-ai` 为 `${baseUrl}/v1beta/models/<model>:streamGenerateContent`（`x-goog-api-key`）。
5. **可选前端 UI 插槽（`dsh-direct-chat/ui-slots`）**：
   - 如需扩展 UI，只能在 `dsh.client` 里向以下 4 个公开插槽注册，**不要重复声明插槽定义**：
     - `direct-chat.message.actions`
     - `direct-chat.tool.card`
     - `direct-chat.composer.actions`
     - `direct-chat.settings.engine`
6. **二进制定位**：如果目标 CLI 通过 npm 平台可选包分发（可能被包管理器跳过 `postinstall`），优先解析平台二进制包再回退到 `$PATH`。

---

## 执行与验收步骤
1. 先探测目标 CLI 的真实命令、参数、ACP 支持情况（若本机已安装则实测 `initialize`、`session/new`、`session/list`、`session/set_config_option` 的真实返回结构）。
2. 生成完整插件代码并编译出 `dist/index.mjs`（严格 TypeScript，零编译错误）。
3. 编写并运行端到端验证脚本（验证：动态注册到 `directChat`、`/api/direct-chat/engines` 正常展示含图标、创建会话 + `prepare` + `configure`、若声明了 `dshProtocol` 则验证 `setDshAccess` 授权后接入本地 DSH Bridge、动态卸载清理干净）。
4. 最后输出：改动文件清单、实测结果、局限说明，以及可直接执行的 `dsh plugin --profile web add <插件路径>` 安装命令。
````

---

## 参考现成示例

- 最小 ACP 插件模板：[examples/acp-dsh-plugin/](../examples/acp-dsh-plugin/README.md)
- 完整引擎契约与 DSH 授权说明：[engines/README.md](./README.md)
- 公共 TypeScript 类型定义：[engines/types.d.mts](./types.d.mts) / [engines/acp/index.d.mts](./acp/index.d.mts) / [engines/ui-slots.d.mts](./ui-slots.d.mts)
