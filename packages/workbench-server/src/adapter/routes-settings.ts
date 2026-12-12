/**
 * `@dsh-workbench/workbench-server` `settings/*` HTTP 路由处理器。
 */
import type { AdapterRouteContext } from './route-context.js';
import {
  asRec,
  asStr,
  okReady,
  reject,
  type AdapterResponse,
} from './shared.js';

export async function handleSettingsRoute(
  ctx: AdapterRouteContext,
  route: string,
  rawBody: unknown,
): Promise<AdapterResponse> {
  const body = asRec(rawBody);
  const saveSettings = async () => {
    await Promise.all(ctx.listWorkspaces().map(ws => ctx.saveLocalState(ws)));
    return okReady(ctx.buildSettingsSnapshot());
  };
    switch (route) {
      case 'snapshot':
        return okReady(ctx.buildSettingsSnapshot());

      case 'workspaces/access': {
        const scope = asRec(body.scope);
        const ws = ctx.findWorkspace({
          projectId: asStr(scope.projectId),
          workspaceId: asStr(scope.workspaceId),
        });
        if (!ws) return reject(404, 'not_found', '未找到对应工作区');
        if (typeof body.writeAllowed === 'boolean') ws.writeAllowed = body.writeAllowed;
        if (typeof body.commandsAllowed === 'boolean') ws.commandsAllowed = body.commandsAllowed;
        ws.revision += 1;
        await ctx.saveLocalState(ws);
        ctx.emitChange(ws.projectId, ['project']);
        return okReady({ settings: ctx.buildSettingsSnapshot(), bootstrap: ctx.handleBootstrap(false) });
      }

      case 'knowledge-local': {
        const scope = asRec(body.scope);
        const ws = ctx.findWorkspace({
          projectId: asStr(scope.projectId),
          workspaceId: asStr(scope.workspaceId),
        });
        if (!ws) return reject(404, 'not_found', '未找到对应工作区');
        if (typeof body.knowledgeLocalOnly === 'boolean') {
          ws.knowledgeLocalOnly = body.knowledgeLocalOnly;
        } else if (typeof body.localOnly === 'boolean') {
          ws.knowledgeLocalOnly = body.localOnly;
        }
        ws.revision += 1;
        await ctx.saveLocalState(ws);
        ctx.emitChange(ws.projectId, ['project', 'architecture']);
        return okReady({ settings: ctx.buildSettingsSnapshot(), bootstrap: ctx.handleBootstrap(false) });
      }

      case 'structural-approval/save': {
        const val = body.value && typeof body.value === 'object' ? asRec(body.value) : body;
        if (val.proposals === 'auto' || val.proposals === 'ask') {
          ctx.settingsState.structuralApproval.proposals = val.proposals;
        }
        if (val.repairs === 'auto' || val.repairs === 'ask') {
          ctx.settingsState.structuralApproval.repairs = val.repairs;
        }
        return saveSettings();
      }

      case 'command-review/save': {
        const val = body.commandReviewLineMinutes ?? body.lines ?? body.value ?? body.commandReviewLine;
        ctx.settingsState.commandReviewLine =
          typeof val === 'number' && Number.isFinite(val) ? Math.max(1, Math.round(val)) : null;
        return saveSettings();
      }

      case 'automation/save': {
        if (typeof body.autoReworkLimit === 'number' && Number.isFinite(body.autoReworkLimit)) {
          ctx.settingsState.automation.autoReworkLimit = Math.max(0, Math.min(20, Math.round(body.autoReworkLimit)));
          ctx.qualityGate?.setDefaultReworkCap?.(ctx.settingsState.automation.autoReworkLimit);
        }
        if (body.resumeOnStartup === 'auto' || body.resumeOnStartup === 'ask' || body.resumeOnStartup === 'off') {
          ctx.settingsState.automation.resumeOnStartup = body.resumeOnStartup;
        }
        return saveSettings();
      }

      case 'run-budget/save': {
        const budget = body.workRunTokenBudget ?? body.budget ?? body.tokens;
        ctx.settingsState.workRunTokenBudget =
          typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? Math.round(budget) : null;
        return saveSettings();
      }

      case 'resource-caps/save': {
        if (body.memoryMaxMiB === null || typeof body.memoryMaxMiB === 'number') {
          ctx.settingsState.resourceCaps.memoryMaxMiB = body.memoryMaxMiB as number | null;
        }
        if (body.tasksMax === null || typeof body.tasksMax === 'number') {
          ctx.settingsState.resourceCaps.tasksMax = body.tasksMax as number | null;
        }
        return saveSettings();
      }

      case 'checks/withdraw': {
        const scope = asRec(body.scope);
        const checkId = asStr(body.checkId);
        const ws = ctx.findWorkspace({
          projectId: asStr(scope.projectId),
          workspaceId: asStr(scope.workspaceId),
        });
        if (!ws) return reject(404, 'not_found', '未找到工作区');
        const idx = ws.checks.findIndex((c) => c.checkId === checkId);
        if (idx >= 0) {
          ws.checks.splice(idx, 1);
          ws.checkApprovals = ws.checkApprovals.filter(check => check.checkId !== checkId);
          ws.withdrawnChecks.push({ checkId, withdrawnAt: new Date().toISOString() });
          ws.revision += 1;
        }
        await ctx.saveLocalState(ws);
        return okReady(ctx.buildSettingsSnapshot());
      }

      default:
        return reject(404, 'not_found', `未发布设置路由 ${route}`);
    }
}
