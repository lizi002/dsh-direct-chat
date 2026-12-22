import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineEmit, EngineEvents, EngineMedia } from '../types.mjs';
import {
  normalizeAcpTurnUsage,
  startAcpSession,
  type AcpMcpServer,
  type AcpRequestFn,
  type AcpTurnReply,
} from '../acp/client.mjs';
import type { AgyStdioServer } from '../../server/agy-default-mcp.mjs';
import { chatToolServerName, chatToolTokenKey, chatToolUrl, type ChatTool } from '../../server/cli-launch.mjs';
import type { AgyPlanEntry } from '../../server/agy-tool-activity.mjs';
import { createAgyOptions, visibleCapabilities, type RawAgyOption, type AgyDsh } from './acp-options.mjs';
import { matchesPromptEcho, newAgyToolUpdates, trackPromptEcho, type AgyUpdate } from './acp-replay.mjs';
import { unwrapAgyUserText } from './user-text.mjs';

type PromptEcho = ReturnType<typeof trackPromptEcho>;
type Events = Pick<EngineEvents, 'permission' | 'elicitation' | 'turn_usage' | 'usage' | 'history' | 'agentIndexChanged'> & { update: { sessionId?: string; update: AgyUpdate } };
type Launch = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  resumeId?: string;
  forkFrom?: string;
  replayHistory?: boolean;
  appDataDirectory?: string;
  geminiDirectory?: string;
  agyMcpServers?: AgyStdioServer[];
  agyDsh?: AgyDsh;
  chatTool?: ChatTool;
  signal?: AbortSignal;
  emit(...event: { [K in keyof Events]: [K, Events[K]] }[keyof Events]): void;
};

type Steering = {
  id: number;
  echo: PromptEcho;
  accepted?: () => void;
  timer?: NodeJS.Timeout;
  rpc: Promise<AcpTurnReply>;
  confirm: (result?: AcpTurnReply) => void;
  reject: (cause: unknown) => void;
  confirmed?: boolean;
  handedOff?: boolean;
  ended?: boolean;
};

const forkUnavailable = () => Object.assign(new Error('Antigravity ACP does not support session forking'), {
  status: 409, code: 'AGY_FORK_UNAVAILABLE',
});

// A closed local pipe and an ACP request deadline do not diagnose network failure.
const connectivityCodes = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN',
]);
const connectivityMessage = /\b(?:enotfound|eai_again|econnrefused|econnreset|etimedout|enetunreach|ehostunreach|enetdown|fetch failed|network (?:error|unreachable)|proxy (?:error|connection failed)|socket hang up|connect(?:ion)? (?:timed out|refused|reset)|getaddrinfo|tls handshake (?:error|failed)|certificate verification failed)\b/i;

const unreachable = (cause: unknown) => Object.assign(
  new Error('Cannot reach Antigravity. Check your network or proxy settings, then reconnect.'),
  { status: 503, code: 'agy_unreachable', cause },
);
const cliMissing = (cause: unknown) => Object.assign(
  new Error('The Antigravity CLI (agy) was not found. Install it or add it to PATH.'),
  { status: 503, code: 'agy_cli_missing', cause },
);

function isConnectivityFailure(error?: { code?: string; message?: string }) {
  if (!error) return false;
  if (error.code && connectivityCodes.has(error.code)) return true;
  return connectivityMessage.test(typeof error.message === 'string' ? error.message : '');
}

function startupFailure(cause: unknown) {
  const error = cause as { code?: string; message?: string; acpTimeout?: boolean; acpExited?: boolean } | undefined;
  if (error?.code === 'agy_unreachable' || error?.code === 'agy_cli_missing') return error;
  if (error?.code === 'ENOENT') return cliMissing(error);
  if (error?.acpExited || error?.acpTimeout || error?.code === 'EPIPE') {
    return Object.assign(new Error(`Antigravity failed to start: ${error.message}`, { cause }), { status: 503, code: 'agy_startup_failed' });
  }
  return isConnectivityFailure(error) ? unreachable(error) : cause;
}

/**
 * Antigravity ACP adapter built on top of the shared `startAcpSession` runtime.
 * Only AGY-specific launch flags, options overlay, deferred steering, segment usage,
 * tool normalization, and error classification live here.
 */
export async function startAgy(
  { cwd, env, resumeId, forkFrom, replayHistory, appDataDirectory, geminiDirectory, agyMcpServers, agyDsh, chatTool, emit, signal }: Launch,
  onSpawn?: (exited: Promise<true>, pid: number | undefined) => void,
) {
  signal?.throwIfAborted();
  if (forkFrom !== undefined && (typeof forkFrom !== 'string' || !forkFrom || resumeId !== undefined)) {
    throw new Error('Invalid Antigravity fork request');
  }
  const directory = resolve(cwd);
  const args = ['acp'];
  if (geminiDirectory && !agyDsh) {
    args.push('--gemini-dir', geminiDirectory);
  }
  if (appDataDirectory) {
    // AGY interprets --app-data-dir relative to the selected .gemini directory.
    const gemini = (geminiDirectory && !agyDsh) ? geminiDirectory : join(env?.HOME || homedir(), '.gemini');
    args.push('--app-data-dir', relative(gemini, appDataDirectory));
  }
  let spawnEnv = env ? { ...process.env, ...env } : undefined;
  if (geminiDirectory && !agyDsh && env) {
    // Keep the user's real HOME / XDG / Windows profile dirs so shell tools (git, ssh, npm, etc.)
    // work normally and never pollute the isolated profile directory, while keeping credential
    // isolation variables (DBUS_SESSION_BUS_ADDRESS / SSH_CONNECTION / ANTIGRAVITY_CREDENTIAL_SCOPE).
    spawnEnv = { ...process.env, ...env };
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
      if (process.env[key] === undefined) delete spawnEnv[key];
      else spawnEnv[key] = process.env[key];
    }
  }
  if (agyDsh) {
    if (!appDataDirectory || !env?.GEMINI_API_KEY || !env.GOOGLE_GEMINI_BASE_URL) {
      throw new Error('The Antigravity DSH gateway is unavailable');
    }
    args.push('--disable-telemetry');
    spawnEnv = {
      ...process.env,
      ...env,
      ANTIGRAVITY_APP_DATA_DIR: undefined,
      ANTIGRAVITY_GEMINI_DIR: undefined,
      AGY_ACCOUNT: undefined,
      AGY_ADC_AUTH: undefined,
      GOOGLE_API_KEY: undefined,
      GOOGLE_GENAI_USE_VERTEXAI: undefined,
    };
  }
  const existing = agyMcpServers ?? [];
  const useTool = chatTool && !existing.some(server => server.name === chatToolServerName);
  // AGY persists the entire ACP server definition, including headers and env.
  // Keep the endpoint and capability in the launch environment only.
  if (useTool) {
    spawnEnv = {
      ...(spawnEnv ?? process.env),
      [chatToolTokenKey]: chatTool.token,
      DSH_DIRECT_CHAT_MCP_URL: chatToolUrl(chatTool),
    };
  }
  const mcpServers: readonly AcpMcpServer[] = useTool
    ? [...existing, {
      name: chatToolServerName,
      command: process.execPath,
      args: [fileURLToPath(new URL('../../server/chat-tool-stdio.mjs', import.meta.url))],
      env: process.versions.electron ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : [],
    }]
    : existing;

  let supportsTurnUsage = false;
  let turnEcho: PromptEcho | undefined;
  let agentCalls = new Set<string>();
  let steering: Steering | undefined;
  let sessionId = '';
  let requestRef: AcpRequestFn | undefined;
  let requireOpenRef: (() => void) | undefined;
  let isTurnSentRef: (() => boolean) | undefined;
  let deletePendingRef: ((id: number | string) => boolean) | undefined;
  let hasPendingRef: ((id: number | string) => boolean) | undefined;
  let steerRef: ((text: string, attachments?: readonly EngineMedia[], accepted?: () => void, wait?: AbortSignal) => Promise<void>) | undefined;

  const options = createAgyOptions(agyDsh, {
    requireOpen: () => requireOpenRef?.(),
    getTurn: () => isTurnSentRef?.() ? { sent: true } : undefined,
    setOption: async (configId, value) => {
      if (!requestRef) throw new Error('AGY ACP session is not ready');
      const reply = await requestRef('session/set_config_option', { sessionId, configId, value });
      return { configOptions: reply?.configOptions as RawAgyOption[] | undefined };
    },
  });

  function emitSegmentUsage(raw: AcpTurnReply['usage']) {
    const normalized = normalizeAcpTurnUsage(raw);
    if (normalized) emit('usage', normalized.counts);
  }

  function endSteering(attempt: Steering) {
    if (attempt.handedOff || attempt.confirmed || attempt.ended) return;
    attempt.ended = true;
    if (steering === attempt) steering = undefined;
    deletePendingRef?.(attempt.id);
    attempt.reject(Object.assign(new Error('AGY did not confirm the follow-up. Check the conversation before retrying.'),
      { status: 409, code: 'steering_unconfirmed' }));
  }

  function finishSteeringAfterGrace() {
    // ACP may reply to the second prompt just after the original turn ends.
    if (steering) steering.timer = setTimeout(endSteering, 1500, steering).unref();
  }

  const emitAgy: EngineEmit<keyof EngineEvents> = (type, data) => {
    if (type === 'update') emit('update', data as Events['update']);
    else if (type === 'permission') emit('permission', data as Events['permission']);
    else if (type === 'elicitation') emit('elicitation', data as Events['elicitation']);
    else if (type === 'usage') emit('usage', data as Events['usage']);
    else if (type === 'turn_usage') emit('turn_usage', data as Events['turn_usage']);
    else if (type === 'history') emit('history', data as Events['history']);
    else if (type === 'agentIndexChanged') emit('agentIndexChanged', data as Events['agentIndexChanged']);
  };

  const session = await startAcpSession({
    label: 'AGY',
    processLabel: 'Antigravity',
    command: 'agy',
    args,
    cwd: directory,
    env: spawnEnv,
    resumeId,
    forkFrom,
    replayHistory,
    mcpServers,
    resumeMethod: 'resume',
    closeAlways: true,
    redactTokens: [chatTool?.token],
    signal,
    onSpawn,
    transformUserText: unwrapAgyUserText,
    createToolNormalizer: () => {
      const toolUpdate = newAgyToolUpdates(() => emit('agentIndexChanged', {}));
      return (rawUpdate, state) => toolUpdate(
        rawUpdate as Parameters<typeof toolUpdate>[0],
        state.replaying ? undefined : agentCalls,
        state.onPlan as ((entries: AgyPlanEntry[]) => void) | undefined,
      );
    },
    autoApprovePermission: params => options.fullAccess
      ? params.options?.find(option => option.kind === 'allow_once')?.optionId
      : undefined,
    emit: emitAgy,
    hooks: {
      onInitialize(initialized) {
        if (agyDsh && !initialized.authMethods?.some(method => method.id === 'gemini-api-key')) {
          throw Object.assign(new Error('This Antigravity CLI version does not support the Gemini Developer API'), { status: 409 });
        }
        const meta = initialized.agentCapabilities?._meta?.antigravity;
        supportsTurnUsage = Boolean(meta && typeof meta === 'object' && (meta as Record<string, unknown>).turnUsage === true);
      },
      async onSessionReady(session, ctx) {
        sessionId = ctx.sessionId;
        requestRef = ctx.request;
        isTurnSentRef = ctx.isTurnActive;
        if (Array.isArray(session?.configOptions)) options.replace(session.configOptions as RawAgyOption[]);
        ctx.replayForkUpdates();
        if (agyDsh) {
          await options.selectDshGeminiModel();
        } else {
          await options.selectAvailable('model', resumeId || forkFrom ? undefined : 'gemini-3.8-flash');
          await options.selectAvailable('thought_level', resumeId || forkFrom ? undefined : 'low');
        }
      },
      onUpdate({ update }, { turnActive }) {
        if (update.sessionUpdate === 'config_option_update') {
          if (!Array.isArray(update.configOptions)) return { handled: true };
          options.replace(update.configOptions as RawAgyOption[]);
          return { update: { ...update, configOptions: options.visibleOptions() } };
        }
        if (turnActive) {
          if (update.sessionUpdate === 'user_message_chunk') {
            // ACP user input updates omit the prompt request ID.
            if (turnEcho && matchesPromptEcho(turnEcho, update.content)) {
              turnEcho = undefined;
            } else if (!supportsTurnUsage && steering && !steering.confirmed && !steering.ended && matchesPromptEcho(steering.echo, update.content)) {
              const current = steering;
              if (!hasPendingRef?.(current.id)) return { handled: true };
              current.confirmed = true;
              deletePendingRef?.(current.id);
              try {
                current.accepted?.();
                current.confirm(undefined);
              } catch (error) {
                current.reject(error);
              }
            }
          } else if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(String(update.sessionUpdate))) {
            turnEcho = undefined;
          }
          if (update.sessionUpdate === 'usage_update') {
            const meta = (update as { _meta?: { antigravity?: { turnUsage?: AcpTurnReply['usage'] } } })._meta;
            if (meta?.antigravity?.turnUsage) emitSegmentUsage(meta.antigravity.turnUsage);
          }
        }
        return undefined;
      },
      getOptions: () => options.visibleOptions(),
      configure: options.configure,
      getCapabilities: base => visibleCapabilities(base, agyDsh),
      isBusy: () => Boolean(steering),
      async beforePrompt(content, { isCancelled, requireOpen }) {
        turnEcho = trackPromptEcho(content);
        agentCalls = new Set();
        await options.wait();
        if (isCancelled()) return;
        requireOpen();
        let dshModel;
        if (agyDsh) {
          dshModel = await options.selectDshGeminiModel();
          if (isCancelled()) return;
          requireOpen();
        }
        if (!options.currentModelAvailable(dshModel)) {
          throw Object.assign(new Error('Select an AGY model available to this account before sending a message'), { status: 409 });
        }
      },
      onPromptResult(result, { isCancelled }) {
        // AGY 1.6+ hands off turn ownership on follow-up session/prompt: the previous
        // prompt RPC resolves immediately with stopReason: "end_turn" (with or without
        // accumulated usage), while the follow-up RPC owns the remaining cascade.
        const next = steering;
        if (supportsTurnUsage && next && !next.ended && hasPendingRef?.(next.id) && !isCancelled() && result?.stopReason === 'end_turn') {
          if (result.usage) emitSegmentUsage(result.usage);
          steering = undefined;
          next.handedOff = true;
          clearTimeout(next.timer);
          turnEcho = next.echo;
          if (!next.confirmed) {
            next.confirmed = true;
            try {
              next.accepted?.();
              next.confirm(undefined);
            } catch (error) {
              next.reject(error);
            }
          }
          return { handoffRpc: next.rpc };
        }
        return undefined;
      },
      onTurnEnd() {
        turnEcho = undefined;
        agentCalls.clear();
        finishSteeringAfterGrace();
      },
      onCancel() {
        if (steering) endSteering(steering);
      },
      onForkError(error) {
        if (error && typeof error === 'object') {
          if (('rpcCode' in error && error.rpcCode === -32601) || ('status' in error && error.status === 409)) {
            return forkUnavailable();
          }
        }
        return error;
      },
      onStartupError: startupFailure,
      buildSession(ctx) {
        requireOpenRef = ctx.requireOpen;
        isTurnSentRef = ctx.isTurnSent;
        hasPendingRef = ctx.hasPending;
        deletePendingRef = ctx.deletePending;
        async function steer(text: string, attachments: readonly EngineMedia[] = [], accepted?: () => void, wait?: AbortSignal) {
          ctx.requireOpen();
          wait?.throwIfAborted();
          if (!ctx.isTurnSent() || ctx.isTurnCancelled()) {
            throw Object.assign(new Error('The AGY turn is no longer accepting messages'), { status: 409 });
          }
          if (steering) throw Object.assign(new Error('AGY steering is in progress'), { status: 409 });
          const prompt = ctx.promptContent(text, attachments);
          const id = ctx.nextRequestId();
          const settled = Promise.withResolvers<AcpTurnReply | undefined>();
          const rpc = ctx.request('session/prompt', { sessionId: ctx.sessionId, prompt }, 0, id);
          const attempt: Steering = {
            id,
            echo: trackPromptEcho(prompt),
            accepted,
            rpc,
            confirm: settled.resolve,
            reject: settled.reject,
          };
          rpc.then(
            result => {
              if (attempt.handedOff) return;
              attempt.ended = true;
              if (steering === attempt) steering = undefined;
              settled.resolve(result);
            },
            error => {
              if (attempt.handedOff) return;
              attempt.ended = true;
              if (steering === attempt) steering = undefined;
              settled.reject(error);
            },
          );
          steering = attempt;
          const abortWait = () => endSteering(attempt);
          wait?.addEventListener('abort', abortWait, { once: true });
          // Either the input echo, a turn-ownership handoff, or the RPC reply settles the same request.
          try {
            const result = await settled.promise;
            if (result?.stopReason === 'cancelled') throw Object.assign(new Error('AGY cancelled the follow-up'), { status: 409 });
          } finally {
            wait?.removeEventListener('abort', abortWait);
            clearTimeout(attempt.timer);
            if (!attempt.handedOff) {
              attempt.ended = true;
              ctx.deletePending(attempt.id);
            }
            if (steering === attempt) steering = undefined;
          }
        }
        steerRef = steer;
        return { steer, steeringConfirmation: 'deferred' as const };
      },
    },
  });
  return {
    id: session.id,
    get options() { return options.visibleOptions(); },
    get capabilities() { return session.capabilities; },
    prompt: session.prompt,
    steer: steerRef!,
    steeringConfirmation: 'deferred' as const,
    configure: options.configure,
    approve: session.approve,
    elicit: session.elicit,
    cancel: session.cancel,
    close: session.close,
    disconnected: session.disconnected,
  };
}
