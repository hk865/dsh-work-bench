import './kit.css';
import {
  buildBezierRelationPath,
  chunkSquaresToCombs,
  stateToLabel,
  stateToSquareClass,
  type SquareState,
} from './model.js';

interface ModuleItem {
  id: string;
  name: string;
  responsibility: string;
  paths: string[];
  dependsOn: { to: string; reason: string }[];
}

interface EpicNode {
  id: string;
  title: string;
  moduleId?: string;
  dependsOn: string[];
  status: 'pending' | 'ready' | 'active' | 'done' | 'failed' | 'blocked';
  ticketId: string | null;
}

interface EpicRecord {
  id: string;
  title: string;
  status: string;
  mode: string;
  nodes: EpicNode[];
}

interface GateRun {
  id: string;
  ticketId: string;
  attempt: number;
  verdict: string;
  k3Effects: string;
  createdAt: string;
}

interface OverviewPayload {
  workspaceRoot: string;
  architecture: {
    status: string;
    modules: ModuleItem[];
    dependencies: { from: string; to: string; reason: string }[];
    conflicts: { kind: string; reason: string }[];
  } | null;
  knowledge: {
    staleFiles: { path: string; kind: string; verifyReason: string | null }[];
    totalFiles: number;
    noteCount: number;
  };
  epics: EpicRecord[];
  gateRuns: GateRun[];
  presets: { name: string; title: string; order: number; toolCount: number; hideKnowledgeDir: boolean }[];
}

interface FindHit {
  kind: string;
  id: string;
  title: string;
  subtitle: string;
  snippet: string;
}

type ActiveTab = 'overview' | 'epics' | 'notes' | 'gates';
type GraphMode = 'arch_focus' | 'arch_all' | 'tasks';

interface HoveredSquareInfo {
  id: string;
  name: string;
  state: SquareState;
  owner: string;
  detail: string;
  relatedIds: string[];
  x: number;
  y: number;
}

const API_BASE = '/workbench/api';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`GET ${path} failed (${res.status})`);
  return (await res.json()) as T;
}

async function apiPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'x-workbench-request': '1',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST ${path} failed (${res.status})`);
  return (await res.json()) as T;
}

function epicStatusToSquare(status: EpicNode['status']): SquareState {
  switch (status) {
    case 'done':
      return 'done';
    case 'active':
      return 'active';
    case 'ready':
      return 'ready';
    case 'blocked':
      return 'blocked';
    case 'failed':
      return 'failed';
    case 'pending':
    default:
      return 'pending';
  }
}

class WorkbenchApp {
  private readonly rootEl: HTMLElement;
  private theme: 'dark' | 'light' = 'dark';
  private activeTab: ActiveTab = 'overview';
  private graphMode: GraphMode = 'arch_focus';
  private overview: OverviewPayload | null = null;
  private findHits: FindHit[] = [];
  private searchQuery = '';
  private diffSummary = '';
  private sseStatus = 'connecting';
  private statusBanner = '';
  private hovered: HoveredSquareInfo | null = null;
  private hcardEl: HTMLElement | null = null;
  private treeEl: HTMLElement | null = null;
  private svgEl: SVGSVGElement | null = null;
  private squareElements = new Map<string, HTMLElement>();

  constructor(mount: HTMLElement) {
    this.rootEl = mount;
  }

  async start(): Promise<void> {
    this.render();
    await this.refreshOverview();
    this.connectSse();
  }

  private async refreshOverview(): Promise<void> {
    try {
      this.overview = await apiGet<OverviewPayload>('/overview');
      this.render();
    } catch (error) {
      this.statusBanner = error instanceof Error ? error.message : String(error);
      this.render();
    }
  }

  private connectSse(): void {
    const es = new EventSource(`${API_BASE}/events`);
    es.addEventListener('connected', () => {
      this.sseStatus = 'live';
      this.render();
    });
    for (const evt of ['architecture.updated', 'knowledge.reconciled', 'note.recorded', 'epic.updated', 'gate.evaluated']) {
      es.addEventListener(evt, () => {
        void this.refreshOverview();
      });
    }
    es.onerror = () => {
      this.sseStatus = 'reconnecting';
    };
  }

  private showHoverCard(info: HoveredSquareInfo): void {
    this.hovered = info;
    if (!this.treeEl) return;
    if (this.hcardEl) this.hcardEl.remove();
    const card = el('div', 'hcard');
    const clampedLeft = Math.max(0, Math.min(info.x, Math.max(0, this.treeEl.clientWidth - 280)));
    card.style.left = `${clampedLeft}px`;
    card.style.top = `${info.y + 24}px`;

    const head = el('div', 'hc-head');
    head.append(el('span', stateToSquareClass(info.state)), el('span', 'hc-name', info.name));
    const dl = el('dl', 'hc-dl');
    dl.append(el('dt', '', '状态'), el('dd', '', stateToLabel(info.state)));
    dl.append(el('dt', '', '归属'), el('dd', '', info.owner));
    dl.append(el('dt', '', '说明'), el('dd', '', info.detail));
    card.append(head, dl);
    this.treeEl.append(card);
    this.hcardEl = card;

    this.drawRelations(info.id, info.relatedIds);
  }

  private clearHoverCard(): void {
    this.hovered = null;
    if (this.hcardEl) {
      this.hcardEl.remove();
      this.hcardEl = null;
    }
    if (this.svgEl) {
      while (this.svgEl.firstChild) this.svgEl.firstChild.remove();
    }
    for (const elem of this.squareElements.values()) {
      elem.classList.remove('is-rel');
    }
  }

  private drawRelations(fromId: string, relatedIds: string[]): void {
    if (!this.svgEl || !this.treeEl) return;
    while (this.svgEl.firstChild) this.svgEl.firstChild.remove();
    const fromEl = this.squareElements.get(fromId);
    if (!fromEl) return;
    const treeRect = this.treeEl.getBoundingClientRect();
    const fromRect = fromEl.getBoundingClientRect();
    const fromPt = {
      x: fromRect.left - treeRect.left + fromRect.width / 2,
      y: fromRect.top - treeRect.top + fromRect.height / 2,
    };

    for (const relId of relatedIds) {
      const targetEl = this.squareElements.get(relId);
      if (!targetEl) continue;
      targetEl.classList.add('is-rel');
      const toRect = targetEl.getBoundingClientRect();
      const toPt = {
        x: toRect.left - treeRect.left + toRect.width / 2,
        y: toRect.top - treeRect.top + toRect.height / 2,
      };
      const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      pathEl.setAttribute('class', 'dl');
      pathEl.setAttribute('d', buildBezierRelationPath(fromPt, toPt));
      this.svgEl.append(pathEl);
    }
  }

  private renderRail(): HTMLElement {
    const rail = el('nav', 'rail');
    const head = el('div', 'rail-head');
    head.append(el('span', 'strong', 'DSH Workbench'));
    const themeBtn = el('button', 'btn-line', this.theme === 'dark' ? '浅色' : '深色');
    themeBtn.type = 'button';
    themeBtn.onclick = () => {
      this.theme = this.theme === 'dark' ? 'light' : 'dark';
      this.render();
    };
    head.append(themeBtn);
    rail.append(head);

    const tabs: Array<{ id: ActiveTab; label: string }> = [
      { id: 'overview', label: '工作台总览' },
      { id: 'epics', label: 'Epic 任务编排' },
      { id: 'notes', label: '知识图谱与 FTS5' },
      { id: 'gates', label: 'PR 门禁与 Git 差异' },
    ];
    const navList = el('div');
    for (const t of tabs) {
      const btn = el('button', `nav-btn${this.activeTab === t.id ? ' is-active' : ''}`, t.label);
      btn.type = 'button';
      btn.onclick = () => {
        this.activeTab = t.id;
        this.render();
      };
      navList.append(btn);
    }
    rail.append(navList);

    const presetsBox = el('div', 'surface');
    presetsBox.append(el('span', 't3', '角色 Preset (<= 9 工具)'));
    for (const p of this.overview?.presets ?? []) {
      const row = el('div', 'row-item');
      row.append(el('span', '', p.title), el('span', 't3 num', `${p.toolCount}t`));
      presetsBox.append(row);
    }
    rail.append(presetsBox);

    const actionsBox = el('div', 'surface');
    const staleCount = this.overview?.knowledge.staleFiles.length ?? 0;
    actionsBox.append(el('span', staleCount > 0 ? 'st-word stale' : 'st-word clean', `.workbench/ 待核验: ${staleCount}`));

    const reconcileBtn = el('button', 'btn-line', '对账 .workbench/');
    reconcileBtn.type = 'button';
    reconcileBtn.onclick = async () => {
      await apiPost('/reconcile', {});
      await this.refreshOverview();
    };

    const bootstrapBtn = el('button', 'btn-line', '冷启动建图');
    bootstrapBtn.type = 'button';
    bootstrapBtn.onclick = async () => {
      await apiPost('/architecture/bootstrap', {});
      await this.refreshOverview();
    };
    actionsBox.append(reconcileBtn, bootstrapBtn);
    rail.append(actionsBox);
    return rail;
  }

  private renderMain(): HTMLElement {
    const main = el('main', 'main');
    const head = el('div', 'main-head');
    head.append(
      el('span', 'strong', `工作区：${this.overview?.workspaceRoot ?? 'loading...'}`),
      el('span', 't3 mono', `SSE: ${this.sseStatus}`),
    );
    main.append(head);

    if (this.statusBanner) {
      main.append(el('div', 'surface st-word failed', this.statusBanner));
    }

    if (this.activeTab === 'overview') {
      const stats = el('div', 'surface');
      const arch = this.overview?.architecture;
      stats.append(
        el('div', 'strong', 'M1–M4 实时状态'),
        el('div', 't2', `正式模块：${arch?.modules.length ?? 0} 个 · 声明依赖：${arch?.dependencies.length ?? 0} 条 · 冲突：${arch?.conflicts.length ?? 0}`),
        el('div', 't2', `跟踪知识文件：${this.overview?.knowledge.totalFiles ?? 0} 个 · 笔记索引：${this.overview?.knowledge.noteCount ?? 0} 条`),
        el('div', 't2', `Epic 数量：${this.overview?.epics.length ?? 0} · 门禁记录：${this.overview?.gateRuns.length ?? 0}`),
      );
      main.append(stats);
    }

    if (this.activeTab === 'epics') {
      const epicsBox = el('div', 'surface');
      epicsBox.append(el('div', 'strong', 'Epic DAG（默认 plan_only，需人工确认执行）'));
      const epics = this.overview?.epics ?? [];
      if (epics.length === 0) {
        epicsBox.append(el('div', 't3', '暂无 Epic，可通过 API 或 Advisor Preset 创建。'));
      } else {
        for (const ep of epics) {
          const card = el('div', 'surface');
          const row = el('div', 'row-item');
          row.append(
            el('span', 'strong', `${ep.title} (${ep.mode})`),
            el('span', `st-word ${ep.status}`, ep.status),
          );
          if (ep.status === 'awaiting_confirm') {
            const confirmBtn = el('button', 'btn-ink', '确认执行');
            confirmBtn.type = 'button';
            confirmBtn.onclick = async () => {
              await apiPost(`/epics/${encodeURIComponent(ep.id)}/confirm`, {});
              await this.refreshOverview();
            };
            row.append(confirmBtn);
          }
          card.append(row);
          for (const node of ep.nodes) {
            const nRow = el('div', 'row-item');
            nRow.append(
              el('span', 't2', `${node.id}: ${node.title}`),
              el('span', `st-word ${node.status}`, node.status),
            );
            card.append(nRow);
          }
          epicsBox.append(card);
        }
      }
      main.append(epicsBox);
    }

    if (this.activeTab === 'notes') {
      const searchBox = el('div', 'surface');
      searchBox.append(el('label', 'strong', 'FTS5 三元组知识检索（支持中英文）'));
      const formRow = el('div', 'row-item');
      const input = el('input');
      input.type = 'text';
      input.placeholder = '输入模块名、路径或中文关键词...';
      input.value = this.searchQuery;
      const goBtn = el('button', 'btn-ink', '检索');
      goBtn.type = 'button';
      goBtn.onclick = async () => {
        this.searchQuery = input.value;
        const data = await apiGet<{ hits: FindHit[] }>(`/graph/find?q=${encodeURIComponent(this.searchQuery)}`);
        this.findHits = data.hits;
        this.render();
      };
      formRow.append(input, goBtn);
      searchBox.append(formRow);
      for (const hit of this.findHits) {
        const item = el('div', 'row-item');
        item.append(el('span', '', `[${hit.kind}] ${hit.title}`), el('span', 't3', hit.subtitle));
        searchBox.append(item);
      }
      main.append(searchBox);
    }

    if (this.activeTab === 'gates') {
      const gateBox = el('div', 'surface');
      gateBox.append(el('div', 'strong', 'Pre-PR 确定性门禁记录 & Git 工作区差异'));
      const diffBtn = el('button', 'btn-line', '拉取当前 Git Diff 与重复代码检查');
      diffBtn.type = 'button';
      diffBtn.onclick = async () => {
        const res = await apiGet<{ summary: string }>('/diff');
        this.diffSummary = res.summary;
        this.render();
      };
      gateBox.append(diffBtn);
      for (const run of this.overview?.gateRuns ?? []) {
        const rRow = el('div', 'row-item');
        rRow.append(
          el('span', 'mono', `${run.ticketId} #${run.attempt}`),
          el('span', `st-word ${run.verdict}`, `${run.verdict} (K3: ${run.k3Effects})`),
        );
        gateBox.append(rRow);
      }
      if (this.diffSummary) {
        gateBox.append(el('pre', 'mono surface', this.diffSummary));
      }
      main.append(gateBox);
    }

    return main;
  }

  private renderPanel(): HTMLElement {
    const panel = el('aside', 'panel');
    const head = el('div', 'panel-head');
    head.append(el('span', 'strong', '双图工作台'));

    const switcher = el('div', 'mode');
    const modes: Array<{ id: GraphMode; label: string }> = [
      { id: 'arch_focus', label: '架构 · 当前' },
      { id: 'arch_all', label: '架构 · 全部' },
      { id: 'tasks', label: '任务图' },
    ];
    for (const m of modes) {
      const btn = el('button', `mode-btn${this.graphMode === m.id ? ' is-on' : ''}`, m.label);
      btn.type = 'button';
      btn.onclick = () => {
        this.graphMode = m.id;
        this.hovered = null;
        this.render();
      };
      switcher.append(btn);
    }
    head.append(switcher);
    panel.append(head);

    const tree = el('div', 'tree');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'deps');
    tree.append(svg);

    this.treeEl = tree;
    this.svgEl = svg;
    this.squareElements.clear();

    if (this.graphMode === 'tasks') {
      const epics = this.overview?.epics ?? [];
      if (epics.length === 0) {
        tree.append(el('div', 't3', '暂无 Epic DAG 节点'));
      } else {
        for (const epic of epics) {
          const epRow = el('div', 'tr');
          epRow.append(el('span', stateToSquareClass(epic.status === 'done' ? 'done' : 'active')), el('span', 'strong', epic.title));
          tree.append(epRow);
          const branch = el('div', 'tr-branch');
          for (const combItems of chunkSquaresToCombs(epic.nodes, 12)) {
            const combRow = el('div', 'comb-row');
            const comb = el('div', 'comb');
            for (const node of combItems) {
              const btn = el('button', 'cc');
              btn.type = 'button';
              btn.setAttribute('aria-label', node.title);
              btn.append(el('span', stateToSquareClass(epicStatusToSquare(node.status))));
              this.squareElements.set(node.id, btn);
              const show = () => {
                const trRect = tree.getBoundingClientRect();
                const bRect = btn.getBoundingClientRect();
                this.showHoverCard({
                  id: node.id,
                  name: node.title,
                  state: epicStatusToSquare(node.status),
                  owner: node.moduleId ?? 'global',
                  detail: node.dependsOn.length > 0 ? `依赖: ${node.dependsOn.join(', ')}` : '无前置依赖',
                  relatedIds: node.dependsOn,
                  x: bRect.left - trRect.left,
                  y: bRect.top - trRect.top,
                });
              };
              btn.addEventListener('mouseenter', show);
              btn.addEventListener('focus', show);
              btn.addEventListener('mouseleave', () => this.clearHoverCard());
              btn.addEventListener('blur', () => this.clearHoverCard());
              comb.append(btn);
            }
            combRow.append(comb, el('span', 't3 num', `${combItems.length}`));
            branch.append(combRow);
          }
          tree.append(branch);
        }
      }
    } else {
      const modules = this.overview?.architecture?.modules ?? [];
      const stalePaths = new Set((this.overview?.knowledge.staleFiles ?? []).map(s => s.path));
      const shown = this.graphMode === 'arch_focus' ? modules.slice(0, 6) : modules;
      if (shown.length === 0) {
        tree.append(el('div', 't3', '尚未检测到 .workbench/architecture.json，可点击左侧“冷启动建图”。'));
      } else {
        for (const combItems of chunkSquaresToCombs(shown, 12)) {
          const branch = el('div', 'tr-branch');
          const combRow = el('div', 'comb-row');
          const comb = el('div', 'comb');
          for (const mod of combItems) {
            const modStale = stalePaths.has(`.workbench/modules/${mod.id}.json`);
            const state: SquareState = modStale ? 'stale' : 'clean';
            const btn = el('button', 'cc');
            btn.type = 'button';
            btn.setAttribute('aria-label', mod.name);
            btn.append(el('span', stateToSquareClass(state)));
            this.squareElements.set(mod.id, btn);
            const show = () => {
              const trRect = tree.getBoundingClientRect();
              const bRect = btn.getBoundingClientRect();
              this.showHoverCard({
                id: mod.id,
                name: `${mod.id} · ${mod.name}`,
                state,
                owner: mod.paths.join(', ') || '(未映射)',
                detail: mod.responsibility,
                relatedIds: mod.dependsOn.map(d => d.to),
                x: bRect.left - trRect.left,
                y: bRect.top - trRect.top,
              });
            };
            btn.addEventListener('mouseenter', show);
            btn.addEventListener('focus', show);
            btn.addEventListener('mouseleave', () => this.clearHoverCard());
            btn.addEventListener('blur', () => this.clearHoverCard());
            comb.append(btn);
          }
          combRow.append(comb, el('span', 't3', `${shown.length} 模块`));
          branch.append(combRow);
          tree.append(branch);
        }
      }
    }

    panel.append(tree);
    return panel;
  }

  render(): void {
    const shell = el('div', `kit app${this.theme === 'light' ? ' t-light' : ''}`);
    shell.append(this.renderRail(), this.renderMain(), this.renderPanel());
    this.rootEl.replaceChildren(shell);
  }
}

const mount = document.getElementById('root');
if (mount) {
  const app = new WorkbenchApp(mount);
  void app.start();
}
