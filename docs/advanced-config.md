# Advanced Configuration

[简体中文](./advanced-config.zh-CN.md)

## Named Session Configurations

Open **Settings > Direct Chat > Session Configs** to select user skills and MCP servers. Each MCP entry is fixed to its selected service by default. Choose **Follow engine** on an entry to use each engine's own server of that name instead. In a new chat, select a compatible source, then choose **Session configuration** in the composer (under **Session options and account** on a narrow panel). Administrator presets are read-only.

Supported sources are:

- Claude Code using `ANTHROPIC_API_KEY`, native history, and readable native `settings.json`.
- Linux AGY isolated file-based OAuth accounts with compatible native policy files and no authentication overrides.
- Generic ACP engine plugins that declare `skillsDir` (or a custom `sessionConfigAdapter`), staging selected skills per session and forwarding session MCP servers.

Reopening a chat or switching compatible sources retains the configuration. An unavailable fixed service blocks launch; it is never silently replaced by a different server. Project settings and login credentials are not migrated. A separate terminal resumes with its own native configuration. Codex, DSH sources, and Claude subscription logins still use native defaults.

Once the CLI has saved the conversation, use the same menu to switch between **Native default** and named configurations. Wait for work, approvals, and queued messages to finish. Direct Chat restarts that session's CLI with the same account, history, model, and permissions. Your unsent draft and defaults for new chats stay unchanged. If the history or options cannot be restored, the previous configuration stays selected. Restore a disabled or incompatible source or select a compatible account first.

On Linux, AGY named configurations install selected skill packages in a private temporary directory on each launch. Reopen the chat to pick up source edits. Changes to the copy are never written back. Select only trusted packages without secrets. Hidden entries, internal links, and special files block launch. The combined limit is 64 MiB, 4,096 entries, and 16 levels.

Eligible isolated AGY OAuth sessions on Linux can also use user-level MCP executables missing from the account's inventory. Only standalone commands with absolute paths, no arguments, and no custom environment qualify. The plugin does not sync MCP files or sandbox these programs.

## Returning to Native Terminal

For compatible indexed, unarchived, resumable, and released sessions, the sidebar menu provides **Copy resume command**. Run it in the session's working directory and matching native CLI environment. Commands contain no credentials; isolated logins, temporary plugin gateways, environment overrides, and named session configurations do not show this shortcut.

For Claude named-configuration sessions that have already saved native `projects` history, you can manually run `claude --resume <native-session-id>` in the same working directory after releasing the plugin's CLI process. The terminal loads its own native configuration rather than the plugin's named manifest. Never let both sides write to the same session simultaneously.

See [native terminal resume verification](./native-resume.zh-CN.md) for tested platforms and release conditions.

## Using DSH Providers in Direct Chat

External engines need no DSH grant for ordinary chat. External plugins declaring `dshProtocol` can be authorized directly from the new-engine ready overlay, the capabilities modal, or **Settings → Direct Chat → Engines & Accounts** (**Allow DSH providers**), or statically by the administrator via `dshGrants` / `engineModules` ([details](../engines/README.md#可选使用-dsh-连接源)).

**Manual direct URLs must match the scheme, host, and port of each model's source.** Existing overrides are preserved. A mismatched or unverifiable origin blocks the affected model without falling back to conversion. Clear the manual URL or switch to Auto in Manage connection sources. For a second HTTPS origin, clear the manual URL and have the administrator configure `nativeEndpoints` and `credentialOrigin` below.

In a new **Claude Code**, **Codex**, or **Antigravity CLI (AGY)** chat, open the connection source menu and choose a **dsh · provider** account. Use the model menu on the right to select a model from that provider. Models with selectable reasoning effort list their levels in the same menu. You can switch models between turns, and the selection stays with the conversation. The selected CLI runs tools and handles approvals. Models that the provider lists as supporting image input can receive pasted or uploaded images and images returned by CLI tools. If the conversation history contains images, select a vision-capable model to continue.

Use **Manage connection sources** to set a default DSH provider for each engine, disable a source, or configure per-provider routing:

- **Auto**: prefers the CLI's native protocol and falls back to DSH translation.
- **Direct**: native protocol with an optional custom `baseUrl`.
- **Compatibility**: forces the DSH conversion adapter.

For Claude Code, you can also switch between default and Bearer token authentication on non-converted routes. New chats reuse the provider's saved model, reasoning effort, and applicable title model. Translated requests are labeled **Compatibility mode**; open a user message's **Request route** details to see the provider, model, and any HTTP error. Official DeepSeek API key accounts can show their balance in the usage panel.

A pi-ai account uses protocols declared by its configuration or installed model catalog first. Selecting an eligible API-key account and model checks for other protocol endpoints on the same origin. A verified endpoint enables direct routing. Inconclusive checks use the DSH conversion adapter. Multi-protocol gateways such as `opencode` and `opencode-go` automatically derive per-engine native protocol endpoints from the installed catalog, forward `x-opencode-session`, and fall back to DSH conversion if an upstream model rejects the native route (e.g. HTTP 403/404).

For a provider with a special path, set the SDK base in the Direct Chat plugin's `nativeEndpoints`. To share a credential with a specific second HTTPS host, set `credentialOrigin` on that entry to the original account's exact origin, such as `https://gateway.example`. Automatic discovery keeps credentials on the original origin. The gateway appends `/v1/messages` to the Messages base and `/responses` to the Responses base. AGY's `google-generative-ai` route uses the versioned Gemini SDK base, for example `https://generativelanguage.googleapis.com/v1beta`. Omit `models` to apply the endpoint to all compatible models on that route. When several entries match the same model and protocol, the last match wins. Reload the plugin after editing.

```yaml
- id: direct-chat
  name: dsh-direct-chat
  config:
    nativeEndpoints:
      - provider: my-gateway
        protocol: anthropic-messages
        baseURL: https://gateway.example/anthropic
        models: [my-model]
      - provider: my-gateway
        protocol: openai-responses
        baseURL: https://gateway.example/openai/v1
        models: [my-model]
```

The AGY model menu can select a separate title model from the same provider. It defaults to the conversation model. Only recognized title requests use this selection. Titles containing images the candidate model cannot accept continue to use the conversation model.
