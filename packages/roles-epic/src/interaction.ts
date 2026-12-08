import { randomUUID } from 'node:crypto';

export const READONLY_ASK_TOOLS = [
  'read',
  'glob',
  'grep',
  'code_symbols',
  'graph_look',
  'graph_find',
] as const;

export interface StructuralContextLike {
  get?: (key: string) => unknown;
  on?: (event: string, listener: (payload: { agent?: AgentScopeLike }) => void) => () => void;
}

export interface AgentScopeLike {
  id?: string;
  preset?: string;
  cancel?: (cause: unknown, options?: { keepInbox?: boolean }) => void;
  ctx?: {
    tools?: {
      restrict?: (restriction: { allow?: readonly string[]; deny?: readonly string[] }) => unknown;
    };
    systemPrompt?: {
      context?: (spec: { name: string; order: number; interpolate?: boolean; text: string | (() => string) }) => unknown;
    };
  };
}

export interface SessionsServiceLike {
  fork?: (
    sourceSessionId: string,
    boundary?: number,
    childSessionId?: string,
  ) => { id: string; ctx?: AgentScopeLike['ctx'] } | Promise<{ id: string; ctx?: AgentScopeLike['ctx'] }>;
  close?: (sessionId: string) => unknown;
  delete?: (sessionId: string) => unknown;
}

export interface AgentsRegistryLike {
  get?: (agentId: string) => AgentScopeLike | undefined;
}

export interface DshSessionPromptRequestLike {
  readonly requestId: string;
  readonly sessionId: string;
  readonly mode: 'queue' | 'steer';
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
}

export interface SessionControllerLike {
  resolveAgent?: (sessionId: string) => Promise<{ agent?: AgentScopeLike } | undefined>;
  create?: (request: { cwd?: string; sessionId?: string; agentPreset?: string }) => Promise<{ sessionId: string }>;
  prompt?: {
    (request: DshSessionPromptRequestLike, signal: AbortSignal): Promise<unknown> | unknown;
    (agentId: string, instruction: string, mode?: 'steer' | 'queue' | 'followup'): Promise<unknown> | unknown;
  };
}

export interface AskReadOnlyInput {
  sessionId: string;
  seq?: number;
  question: string;
  workspaceRoot?: string;
}

export interface AskReadOnlyResult {
  status: 'ready' | 'unrestricted' | 'unavailable' | 'error';
  parentSessionId: string;
  childSessionId?: string;
  seq?: number;
  question: string;
  allowedTools: readonly string[];
  restricted: boolean;
  contextInjected: boolean;
  reason?: string;
}

export interface SupervisorInterveneNotice {
  readonly agentId: string;
  readonly supervisorAgentId?: string;
  readonly instruction: string;
  readonly dispatchedAt: string;
}

export interface InterveneSafepointInput {
  agentId: string;
  instruction: string;
  cancelActive?: boolean;
  supervisorAgentId?: string;
  notifySupervisor?: (notice: SupervisorInterveneNotice) => Promise<void> | void;
}

export interface InterveneSafepointResult {
  status: 'dispatched' | 'unavailable';
  agentId: string;
  instruction: string;
  canceled: boolean;
  steered: boolean;
  /** 安全点必须由真实停靠观察/K3 核对确认；异步派发当拍恒为 false。 */
  safepointReached: boolean;
  k3Status: 'pending';
  requiresK3Check: true;
  supervisorNotified: 'sent' | 'failed' | 'not_configured';
  supervisorNotifyError?: string;
  dispatchedAt: string;
}

function applyReadOnlyScope(scope: AgentScopeLike['ctx'] | undefined, input: AskReadOnlyInput): {
  restricted: boolean;
  contextInjected: boolean;
} {
  let restricted = false;
  let contextInjected = false;
  if (typeof scope?.tools?.restrict === 'function') {
    scope.tools.restrict({ allow: [...READONLY_ASK_TOOLS] });
    restricted = true;
  }
  if (restricted && typeof scope?.systemPrompt?.context === 'function') {
    const rootHint = input.workspaceRoot ? `\nWorkspace: ${input.workspaceRoot}` : '';
    scope.systemPrompt.context({
      name: 'dsh-workbench-ask-readonly',
      order: 96,
      interpolate: false,
      text: `[Read-Only Ask Fork]\nAnswer without modifying workspace files or mutating parent session history.${rootHint}\nQuestion: ${input.question}`,
    });
    contextInjected = true;
  }
  return { restricted, contextInjected };
}

/**
 * Fork the active DSH session read-only (`sessions.fork`), bind `tools.restrict({ allow: READONLY_ASK_TOOLS })`,
 * and inject the question context without mutating the worktree or parent KV prefix cache.
 */
export async function askReadOnly(
  ctx: StructuralContextLike,
  input: AskReadOnlyInput,
): Promise<AskReadOnlyResult> {
  const sessions = ctx.get?.('sessions') as SessionsServiceLike | undefined;
  if (!sessions || typeof sessions.fork !== 'function') {
    return {
      status: 'unavailable',
      parentSessionId: input.sessionId,
      ...(input.seq !== undefined ? { seq: input.seq } : {}),
      question: input.question,
      allowedTools: [...READONLY_ASK_TOOLS],
      restricted: false,
      contextInjected: false,
      reason: 'sessions.fork service unavailable',
    };
  }

  let forked: { id: string; ctx?: AgentScopeLike['ctx'] };
  try {
    forked =
      input.seq !== undefined
        ? await sessions.fork(input.sessionId, input.seq)
        : await sessions.fork(input.sessionId);
  } catch (error) {
    return {
      status: 'error',
      parentSessionId: input.sessionId,
      ...(input.seq !== undefined ? { seq: input.seq } : {}),
      question: input.question,
      allowedTools: [...READONLY_ASK_TOOLS],
      restricted: false,
      contextInjected: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  let restricted = false;
  let contextInjected = false;

  const direct = applyReadOnlyScope(forked.ctx, input);
  restricted = restricted || direct.restricted;
  contextInjected = contextInjected || direct.contextInjected;

  const agents = ctx.get?.('agents') as AgentsRegistryLike | undefined;
  const existingAgent = agents?.get?.(forked.id);
  if (existingAgent?.ctx) {
    const applied = applyReadOnlyScope(existingAgent.ctx, input);
    restricted = restricted || applied.restricted;
    contextInjected = contextInjected || applied.contextInjected;
  }

  // If the child agent is materialized asynchronously via sessionController.resolveAgent or agent/created,
  // bind the read-only restriction immediately on creation as well.
  let unsubscribe: (() => void) | undefined;
  if (!restricted && typeof ctx.on === 'function') {
    unsubscribe = ctx.on('agent/created', payload => {
      if (payload?.agent?.id === forked.id && payload.agent.ctx) {
        const applied = applyReadOnlyScope(payload.agent.ctx, input);
        restricted = restricted || applied.restricted;
        contextInjected = contextInjected || applied.contextInjected;
      }
    });
  }

  const controller = ctx.get?.('sessionController') as SessionControllerLike | undefined;
  if (!restricted && typeof controller?.resolveAgent === 'function') {
    try {
      const resolved = await controller.resolveAgent(forked.id);
      if (resolved?.agent?.ctx) {
        const applied = applyReadOnlyScope(resolved.agent.ctx, input);
        restricted = restricted || applied.restricted;
        contextInjected = contextInjected || applied.contextInjected;
      }
    } catch {
      // Child session may not yet have a live model binding in tests or cold sessions.
    }
  }
  unsubscribe?.();

  // 仅在只读分支确实绑定 `tools.restrict` 后才允许对外返回 childSessionId；
  // 否则 Fail-Closed：尽力回收派生会话并明确返回 unrestricted，绝不泄露可写分叉句柄。
  if (!restricted) {
    try {
      await sessions.close?.(forked.id);
      await sessions.delete?.(forked.id);
    } catch {
      // 派生会话回收失败时仍严禁暴露 childSessionId。
    }
    return {
      status: 'unrestricted',
      parentSessionId: input.sessionId,
      ...(input.seq !== undefined ? { seq: input.seq } : {}),
      question: input.question,
      allowedTools: [...READONLY_ASK_TOOLS],
      restricted: false,
      contextInjected: false,
      reason: 'failed to enforce read-only tool restriction on forked session',
    };
  }

  return {
    status: 'ready',
    parentSessionId: input.sessionId,
    childSessionId: forked.id,
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
    question: input.question,
    allowedTools: [...READONLY_ASK_TOOLS],
    restricted: true,
    contextInjected,
  };
}

/**
 * 向运行中的 Agent 派发安全点中止与引导指令（`cancel + steer`）：
 * 返回诚实派发回执（不虚报已到安全点），并在派发成功后独立通知上级，失败不影响干预状态也不重发干预。
 */
export async function interveneSafepoint(
  ctx: StructuralContextLike,
  input: InterveneSafepointInput,
): Promise<InterveneSafepointResult> {
  const agents = ctx.get?.('agents') as AgentsRegistryLike | undefined;
  const controller = ctx.get?.('sessionController') as SessionControllerLike | undefined;
  const agent = agents?.get?.(input.agentId);

  let canceled = false;
  if (input.cancelActive !== false && typeof agent?.cancel === 'function') {
    agent.cancel('user_intervene', { keepInbox: true });
    canceled = true;
  }

  let steered = false;
  if (typeof controller?.prompt === 'function') {
    // 兼容真实 DSH `SessionController.prompt(request, signal)` 与单测三参桩函数。
    const useDshSignature =
      typeof controller.create === 'function' || controller.prompt.length === 2;
    if (useDshSignature) {
      const abortCtrl = new AbortController();
      await controller.prompt(
        {
          requestId: `req_${randomUUID().slice(0, 12)}`,
          sessionId: input.agentId,
          mode: 'steer',
          content: [{ type: 'text', text: input.instruction }],
        },
        abortCtrl.signal,
      );
    } else {
      await controller.prompt(input.agentId, input.instruction, 'steer');
    }
    steered = true;
  }

  const dispatchedAt = new Date().toISOString();
  const dispatched = canceled || steered;
  let supervisorNotified: InterveneSafepointResult['supervisorNotified'] = 'not_configured';
  let supervisorNotifyError: string | undefined;

  if (dispatched && typeof input.notifySupervisor === 'function') {
    try {
      await input.notifySupervisor({
        agentId: input.agentId,
        ...(input.supervisorAgentId ? { supervisorAgentId: input.supervisorAgentId } : {}),
        instruction: input.instruction,
        dispatchedAt,
      });
      supervisorNotified = 'sent';
    } catch (error) {
      supervisorNotified = 'failed';
      supervisorNotifyError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    status: dispatched ? 'dispatched' : 'unavailable',
    agentId: input.agentId,
    instruction: input.instruction,
    canceled,
    steered,
    safepointReached: false,
    k3Status: 'pending',
    requiresK3Check: true,
    supervisorNotified,
    ...(supervisorNotifyError !== undefined ? { supervisorNotifyError } : {}),
    dispatchedAt,
  };
}
