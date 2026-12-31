# dsh-direct-chat

English | [简体中文](./README.zh-CN.md)

Turn [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) into one workspace for every coding agent — **live bidirectional terminal continuity**, **shared DSH model providers & cross-agent collaboration**, and an **open ACP plugin ecosystem**.

## Why Direct Chat

1. **Live Terminal ↔ DSH Continuity**
   - Connect your local **Claude Code**, **Codex**, and **Antigravity CLI (`agy`)** sessions directly in DSH Web, Desktop, and Mobile using the real native session IDs.
   - Start in the terminal, continue in DSH, and resume back in the terminal (`--resume`) with the exact same writable history — not static exports.
   - Automatic recovery for crash-truncated tails, explicit **Adopt CLI history** conflict resolution, native archive sync for Codex/AGY, and DSH-local hiding for Claude Code.
2. **Shared DSH Models & Cross-Agent Collaboration**
   - Route built-in CLIs or authorized ACP plugins through DSH model providers (**Auto / Direct / Compatibility**), and switch models, accounts, or effort/speed tiers without duplicating workspaces.
   - Hand off full conversations (with optional source-model summary), send specific replies across sessions (busy targets refuse cleanly instead of interrupting), maintain persisted cross-session collaboration bars with opt-in single-shot auto-return for CLI targets, `@` mention up to 3 sessions for read-only context, and run streaming `/btw` Quick Ask drawers.
   - Native-aligned Session Panel (workspace environment & edit shortcut, multi-folder & unavailability detection, Git branch/worktree & local diff summary, inline session config menu with built-in Native default and direct-apply management modal, MCP shortcut, inline collaboration actions, and expandable background jobs), full workspace rightbar (file tree, code/Markdown/PDF/spreadsheet/media previews, Git diff review, embedded PTY terminal), Git worktree isolation, unified quota monitoring, and cross-session approval companion (`SessionPet`).
3. **Open Agent Platform (`dsh-direct-chat/acp` + UI Slots)**
   - Built-in `claude`, `codex`, and `agy` engines register as independently toggleable sub-plugins through the Cordis `directChat` service.
   - Add any **Agent Client Protocol (ACP)** CLI as a minimal external DSH plugin via `dsh-direct-chat/acp` (with optional `skillsDir` for named Session Configs) — no edits to Direct Chat required.
   - Extend the UI through 4 public slots (`dsh-direct-chat/ui-slots`): message actions, tool cards, composer actions, and engine settings.

## Architecture

```mermaid
flowchart LR
  UI["DSH Web / Desktop / Mobile"] --> Core["Direct Chat Core (SQLite / Routing / Handoff / UI Slots)"]
  Core --> Builtin["Built-in Sub-Plugins (claude / codex / agy)"]
  Core --> ACP["External ACP Plugins (dsh-direct-chat/acp)"]
  Builtin --> Native["Local CLI Binaries & Native Histories"]
  ACP --> Native
  Core --> DSH["DSH Model Providers (Optional Grant)"]
```

## Quick Start

**Prerequisites**
- Direct Chat `0.2.0-rc.2` targets **DSH `0.4.0-rc.1` – `0.4.0-rc.2`** (`>=0.4.0-rc.1 <=0.4.0-rc.2`). Verify with `dsh --version` and check the [compatibility matrix](docs/compatibility.zh-CN.md).
- At least one supported local CLI (`claude`, `codex`, or `agy`), or an external ACP engine plugin.

`ui/client.js` is prebuilt and committed, so no build step is needed to install:

```bash
git clone https://github.com/lizi002/dsh-direct-chat.git direct-chat
```

Register or link `direct-chat` (or install a local `.tgz` package via `dsh plugin --profile web add --offline <path-to.tgz>`) in your DSH plugin configuration and restart `dsh`.

| Platform | Verification Status |
| --- | --- |
| Linux (`dsh 0.4.0-rc.1` – `0.4.0-rc.2`) | Server/UI build, strict TS checks, full automated test suite (1,836 tests: 1,823 pass / 13 skipped / 0 fail), and Playwright browser specs (36/36 pass) verified |
| Windows | Isolated preview verified with mock/local providers ([Windows preview](docs/windows-preview.zh-CN.md)); desktop window pending |
| macOS | Pending hardware verification |

## Engineering & Security Highlights

- **Strict TypeScript**: zero handwritten JavaScript runtime files across server, engines, UI, tests, and build scripts (`npm run check`).
- **Automated Verification**: 1,830+ unit and contract tests plus Playwright browser specs, alongside reproducible server and UI builds (`ui/client.js`).
- **Transactional SQLite Storage**: automatic verified migration from legacy JSON with conflict preservation (see [upgrading](docs/upgrading.md) and [session data ownership](docs/session-data-ownership.zh-CN.md)).
- **Explicit Boundaries**: owner-only `connection.admit` enforcement, workspace path checks, no secret answers persisted to history, private one-shot login terminals, and explicit opt-in before external plugins can access DSH providers.

## Usage Boundaries & Attribution

- Direct Chat orchestrates **user-installed, user-owned local CLIs** using **API keys, DSH model providers, or the user's own local CLI authentication**. It does not redistribute upstream CLIs or proxy third-party subscriptions for others; please follow each CLI provider's terms of service.
- Bundled engine logos are 96 px rasters from [Lobe Icons](ui/engine-logos/README.md) under the MIT license. Claude / Anthropic, Codex / OpenAI, Antigravity / Google, and DeepSeek are trademarks of their respective owners. `dsh-direct-chat` is an independent community project with no affiliation or endorsement.

## Documentation

- [Upgrading session storage](docs/upgrading.md) · [Advanced configuration (Session Configs, terminal resume, DSH routing)](docs/advanced-config.md)
- [Compatibility matrix](docs/compatibility.zh-CN.md) · [Windows preview](docs/windows-preview.zh-CN.md)
- [Native terminal resume](docs/native-resume.zh-CN.md) · [Account boundaries](docs/account-boundaries.zh-CN.md) · [Session data ownership](docs/session-data-ownership.zh-CN.md)
- [Known issues & trade-offs](docs/known-issues.md) · [Project review log](docs/project-review.zh-CN.md)
- [External engine contract](engines/README.md) · [ACP plugin template](examples/acp-dsh-plugin/README.md) · [AI adapter prompt](engines/ADAPTER-PROMPT.zh-CN.md)

## Development

Edit TypeScript sources (`.mts` / `.ts` / `.tsx`), never generated `.mjs` or `ui/client.js`:

```bash
npm run build:server
npm run build:ui
npm test
```
