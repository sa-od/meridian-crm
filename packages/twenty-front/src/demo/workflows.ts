// In-page stand-in for Twenty's workflow API: workflows, versions, steps, activation and test runs.
// Shapes and defaults were recorded from a real Twenty server. Everything is saved in the visitor's browser.

import { addRow, getTable, whenReady } from './engine';
import { debounce, readSaved, writeSaved } from './persist';
import stepTemplates from './stepTemplates.json';

type Json = Record<string, any>;
type Workflow = {
  id: string;
  name: string | null;
  lastPublishedCoreWorkflowVersionId: string | null;
  applicationId: string | null;
  workspaceWorkflowId: string | null;
  isPrivate: boolean;
  canChangeVisibility: boolean;
  isSystem: boolean;
  createdAt: string;
  updatedAt: string;
};
type Version = {
  id: string;
  coreWorkflowId: string;
  label: string;
  status: 'DRAFT' | 'ACTIVE' | 'DEACTIVATED' | 'ARCHIVED';
  trigger: Json | null;
  steps: Json[] | null;
  createdAt: string;
  updatedAt: string;
};
type State = { workflows: Workflow[]; versions: Version[] };

const ME = { source: 'MANUAL', workspaceMemberId: '20202020-0687-4c41-b707-ed1bfca972a7', name: 'Tim Apple', context: {} };
const STATUS_ORDER = ['ACTIVE', 'DRAFT', 'DEACTIVATED', 'ARCHIVED'];

let state: State = { workflows: [], versions: [] };
let ready: Promise<void> | undefined;

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const saveSoon = debounce(() => void writeSaved('workflows', state), 300);

export const loadWorkflows = (): Promise<void> => {
  ready ??= (async () => {
    const saved = await readSaved<State>('workflows');
    if (saved) { state = saved; return; }
    try {
      const res = await fetch('/demo-data/coreWorkflows.json');
      if (res.ok) state = await res.json();
    } catch { /* start empty */ }
  })();
  return ready;
};

// ---------- helpers ----------

const statusesOf = (workflowId: string): string[] => {
  const present = new Set(state.versions.filter((v) => v.coreWorkflowId === workflowId).map((v) => v.status));
  return STATUS_ORDER.filter((s) => present.has(s as Version['status']));
};

const workflowDto = (w: Workflow) => ({ ...w, statuses: statusesOf(w.id), __typename: 'CoreWorkflowDTO' });
const versionDto = (v: Version) => ({ ...v, __typename: 'CoreWorkflowVersionDTO' });
const findWorkflow = (id: string) => state.workflows.find((w) => w.id === id);
const findVersion = (id: string) => state.versions.find((v) => v.id === id);
const fail = (message: string, code = 'BAD_USER_INPUT') => ({ errors: [{ message, extensions: { code, userFriendlyMessage: message } }], data: null });

const touchVersion = (v: Version) => {
  v.updatedAt = now();
  const w = findWorkflow(v.coreWorkflowId);
  if (w) w.updatedAt = v.updatedAt;
  saveSoon();
};

const changes = (before: { trigger: any; steps: any }, v: Version) => ({
  triggerDiff: [{ type: 'CHANGE', path: ['trigger'], value: clone(v.trigger), oldValue: before.trigger }],
  stepsDiff: [{ type: 'CHANGE', path: ['steps'], value: clone(v.steps), oldValue: before.steps }],
  __typename: 'WorkflowVersionStepChanges',
});
// What the page looks for: the first step arrives as a whole-list change, later ones as "create at index".
const createdStepChanges = (before: { trigger: any; steps: any[] | null }, v: Version, step: Json, parentId?: string) => {
  const steps = v.steps ?? [];
  const index = steps.findIndex((s) => s.id === step.id);
  const stepsDiff: Json[] = before.steps && before.steps.length
    ? [{ type: 'CREATE', path: ['steps', index], value: clone(step) }]
    : [{ type: 'CHANGE', path: ['steps'], value: clone(steps), oldValue: null }];
  const triggerDiff: Json[] = [];
  if (parentId === 'trigger' && v.trigger) {
    triggerDiff.push({ type: 'CHANGE', path: ['trigger', 'nextStepIds'], value: clone(v.trigger.nextStepIds ?? []) });
  } else if (parentId) {
    const parentIndex = steps.findIndex((s) => s.id === parentId);
    if (parentIndex >= 0) stepsDiff.push({ type: 'CHANGE', path: ['steps', parentIndex, 'nextStepIds'], value: clone(steps[parentIndex].nextStepIds ?? []) });
  }
  return { triggerDiff, stepsDiff, __typename: 'WorkflowVersionStepChanges' };
};

const snapshot = (v: Version) => ({ trigger: clone(v.trigger), steps: clone(v.steps) });

const withFreshIds = (value: any): any => {
  if (Array.isArray(value)) return value.map(withFreshIds);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'id' && typeof v === 'string' ? uuid() : withFreshIds(v)]));
  }
  return value;
};

const nextIdsHolder = (v: Version, id: string): Json | undefined => (id === 'trigger' ? v.trigger ?? undefined : v.steps?.find((s) => s.id === id));

const newDraft = (workflowId: string, source?: Version): Version => {
  const count = state.versions.filter((x) => x.coreWorkflowId === workflowId).length;
  const stamp = now();
  const draft: Version = {
    id: uuid(),
    coreWorkflowId: workflowId,
    label: `v${count + 1}`,
    status: 'DRAFT',
    trigger: source ? clone(source.trigger) : null,
    steps: source ? clone(source.steps) : null,
    createdAt: stamp,
    updatedAt: stamp,
  };
  state.versions.push(draft);
  return draft;
};

// ---------- run records, summaries and insights ----------

const runsOf = (workflowId: string) => getTable('workflowRun').filter((r) => r.coreWorkflowId === workflowId && !r.deletedAt);
const byNewest = (a: Json, b: Json) => String(b.createdAt).localeCompare(String(a.createdAt));
const DAY = 86_400_000;

const summaryFor = (workflowId: string) => {
  const runs = runsOf(workflowId).sort(byNewest);
  const since = Date.now() - 14 * DAY;
  return {
    coreWorkflowId: workflowId,
    runCountLast14Days: runs.filter((r) => Date.parse(r.createdAt) >= since).length,
    isRunCountLowerBound: false,
    recentRuns: runs.slice(0, 10).map((r) => ({ id: r.id, status: r.status, createdAt: r.createdAt, __typename: 'CoreWorkflowRecentRun' })),
    __typename: 'CoreWorkflowRunSummary',
  };
};

const insightsFor = (workflowId: string) => {
  const runs = runsOf(workflowId);
  const since = Date.now() - 14 * DAY;
  const recent = runs.filter((r) => Date.parse(r.createdAt) >= since);
  const failed = recent.filter((r) => r.status === 'FAILED');
  const timed = recent.filter((r) => r.startedAt && r.endedAt);
  const days = Array.from({ length: 14 }, (_, i) => new Date(Date.now() - (13 - i) * DAY).toISOString().slice(0, 10));
  return {
    coreWorkflowId: workflowId,
    runCount: recent.length,
    failedRunCount: failed.length,
    isRunCountLowerBound: false,
    averageDurationInMs: timed.length ? Math.round(timed.reduce((a, r) => a + (Date.parse(r.endedAt) - Date.parse(r.startedAt)), 0) / timed.length) : null,
    dailyRunCounts: days.map((day) => {
      const dayRuns = recent.filter((r) => String(r.createdAt).slice(0, 10) === day);
      return {
        day,
        completedRunCount: dayRuns.filter((r) => r.status === 'COMPLETED').length,
        failedRunCount: dayRuns.filter((r) => r.status === 'FAILED').length,
        otherRunCount: dayRuns.filter((r) => r.status !== 'COMPLETED' && r.status !== 'FAILED').length,
        __typename: 'CoreWorkflowDailyRunCount',
      };
    }),
    recentFailedRuns: failed.sort(byNewest).slice(0, 5).map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt, errorMessage: r.state?.workflowRunError ?? 'WorkflowRun failed', __typename: 'CoreWorkflowRecentFailedRun' })),
    __typename: 'CoreWorkflowRunInsights',
  };
};

const startRun = (v: Version, id?: string) => {
  const workflow = findWorkflow(v.coreWorkflowId);
  const started = new Date();
  const ended = new Date(started.getTime() + 900);
  const n = runsOf(v.coreWorkflowId).length + 1;
  const stepLogs = Object.fromEntries((v.steps ?? []).map((s) => [s.id, { details: { type: s.type, error: null, status: 'SUCCESS', durationMs: 40 }, entries: [], sizeBytes: 100 }]));
  const row = {
    id: id ?? uuid(),
    createdAt: started.toISOString(),
    updatedAt: ended.toISOString(),
    deletedAt: null,
    name: `#${n} - ${workflow?.name ?? 'Untitled'}`,
    enqueuedAt: started.toISOString(),
    startedAt: started.toISOString(),
    endedAt: ended.toISOString(),
    status: 'COMPLETED',
    createdBy: ME,
    updatedBy: ME,
    state: {
      flow: { trigger: clone(v.trigger), steps: clone(v.steps) ?? [] },
      stepInfos: Object.fromEntries([
        ['trigger', { result: { actor: { source: 'MANUAL', context: {} }, userId: ME.workspaceMemberId }, status: 'SUCCESS' }],
        ...(v.steps ?? []).map((s) => [s.id, { result: {}, status: 'SUCCESS' }]),
      ]),
    },
    stepLogs,
    coreWorkflowId: v.coreWorkflowId,
    coreWorkflowVersionId: v.id,
    position: -n,
  };
  addRow('workflowRun', row);
  return row;
};

// ---------- operations ----------

const connection = (nodes: any[], total: number) => ({
  edges: nodes.map((node, i) => ({ node, cursor: btoa(JSON.stringify({ i })), __typename: 'CoreWorkflowEdge' })),
  pageInfo: { endCursor: nodes.length ? btoa(JSON.stringify({ i: nodes.length - 1 })) : null, hasNextPage: false, __typename: 'PageInfo' },
  totalCount: total,
});

const listWorkflows = (v: Json) => {
  let rows = state.workflows.filter((w) => !w.isSystem || !(v.filter?.rules ?? []).some((r: Json) => r.fieldKey === 'IS_SYSTEM' && r.value === 'false'));
  const dir = v.orderByDirection === 'ASC' ? 1 : -1;
  rows = [...rows].sort((a, b) =>
    v.orderBy === 'NAME' ? dir * String(a.name ?? '').localeCompare(String(b.name ?? '')) : dir * a.updatedAt.localeCompare(b.updatedAt),
  );
  const dtos = rows.map((w) => ({ ...workflowDto(w), __typename: 'CoreWorkflowDTO' }));
  return { ...connection(dtos, dtos.length), runSummaries: rows.map((w) => summaryFor(w.id)), __typename: 'CoreWorkflowConnection' };
};

type Handler = (v: Json) => any;

const handlers: Record<string, Handler> = {
  GetCoreWorkflows: (v) => ({ data: { coreWorkflows: listWorkflows(v) } }),

  GetCoreWorkflow: (v) => {
    const w = findWorkflow(v.coreWorkflowId);
    return w ? { data: { coreWorkflow: workflowDto(w) } } : fail('Workflow not found', 'NOT_FOUND');
  },

  GetCoreWorkflowVersions: (v) => ({
    data: { coreWorkflowVersions: state.versions.filter((x) => x.coreWorkflowId === v.coreWorkflowId).map((x) => ({ id: x.id, label: x.label, status: x.status, coreWorkflowId: x.coreWorkflowId, createdAt: x.createdAt, __typename: 'CoreWorkflowVersionDTO' })) },
  }),

  GetCoreWorkflowVersion: (v) => {
    const x = findVersion(v.coreWorkflowVersionId);
    return x ? { data: { coreWorkflowVersion: versionDto(x) } } : fail('Workflow version not found', 'NOT_FOUND');
  },

  GetCoreWorkflowsWithCurrentVersions: (v) => ({
    data: {
      coreWorkflowsWithCurrentVersions: (v.input?.coreWorkflowIds ?? []).flatMap((id: string) => {
        const w = findWorkflow(id);
        if (!w) return [];
        const versions = state.versions.filter((x) => x.coreWorkflowId === id);
        const current = versions.find((x) => x.status === 'ACTIVE') ?? versions.find((x) => x.status === 'DRAFT') ?? versions[versions.length - 1];
        return [{ workflow: { id: w.id, name: w.name, applicationId: w.applicationId, statuses: statusesOf(id), lastPublishedCoreWorkflowVersionId: w.lastPublishedCoreWorkflowVersionId, __typename: 'CoreWorkflowDTO' }, versions: versions.map(versionDto), currentVersion: current ? versionDto(current) : null, __typename: 'CoreWorkflowWithCurrentVersion' }];
      }),
    },
  }),

  GetCoreWorkflowRunInsights: (v) => ({ data: { coreWorkflowRunInsights: insightsFor(v.coreWorkflowId) } }),

  CreateCoreWorkflow: () => {
    const stamp = now();
    const w: Workflow = { id: uuid(), name: null, lastPublishedCoreWorkflowVersionId: null, applicationId: state.workflows[0]?.applicationId ?? null, workspaceWorkflowId: null, isPrivate: false, canChangeVisibility: true, isSystem: false, createdAt: stamp, updatedAt: stamp };
    state.workflows.push(w);
    newDraft(w.id);
    saveSoon();
    return { data: { createCoreWorkflow: workflowDto(w) } };
  },

  UpdateCoreWorkflow: (v) => {
    const w = findWorkflow(v.input.coreWorkflowId);
    if (!w) return fail('Workflow not found', 'NOT_FOUND');
    if ('name' in v.input) w.name = v.input.name;
    if ('isPrivate' in v.input) w.isPrivate = v.input.isPrivate;
    w.updatedAt = now();
    saveSoon();
    return { data: { updateCoreWorkflow: workflowDto(w) } };
  },

  DeleteCoreWorkflows: (v) => {
    const ids: string[] = v.input.coreWorkflowIds;
    state.workflows = state.workflows.filter((w) => !ids.includes(w.id));
    state.versions = state.versions.filter((x) => !ids.includes(x.coreWorkflowId));
    saveSoon();
    return { data: { deleteCoreWorkflows: ids.map((id) => ({ id, workspaceWorkflowId: null, __typename: 'CoreWorkflowDTO' })) } };
  },

  DuplicateCoreWorkflow: (v) => {
    const source = findWorkflow(v.input.coreWorkflowIdToDuplicate);
    const version = findVersion(v.input.coreWorkflowVersionIdToCopy);
    if (!source) return fail('Workflow not found', 'NOT_FOUND');
    const stamp = now();
    const copy: Workflow = { ...source, id: uuid(), name: source.name ? `${source.name} (Copy)` : null, lastPublishedCoreWorkflowVersionId: null, createdAt: stamp, updatedAt: stamp };
    state.workflows.push(copy);
    const draft = newDraft(copy.id, version);
    if (draft.steps) {
      const ids = new Map(draft.steps.map((s) => [s.id, uuid()]));
      const remap = (list: any) => (Array.isArray(list) ? list.map((id) => ids.get(id) ?? id) : list);
      draft.steps = draft.steps.map((s) => ({ ...s, id: ids.get(s.id), nextStepIds: remap(s.nextStepIds) }));
      if (draft.trigger) draft.trigger = { ...draft.trigger, nextStepIds: remap(draft.trigger.nextStepIds) };
    }
    saveSoon();
    return { data: { duplicateWorkflow: { id: copy.id, __typename: 'CoreWorkflowDTO' } } };
  },

  UpdateCoreWorkflowVersionTrigger: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    const keep = x.trigger?.nextStepIds;
    x.trigger = { ...v.input.trigger, ...(keep && !v.input.trigger.nextStepIds ? { nextStepIds: keep } : {}) };
    touchVersion(x);
    return { data: { updateWorkflowVersionTrigger: { trigger: clone(x.trigger), __typename: 'WorkflowVersionTrigger' } } };
  },

  CreateCoreWorkflowVersionStep: (v) => {
    const { coreWorkflowVersionId, stepType, parentStepId, nextStepId, id, defaultSettings } = v.input;
    const x = findVersion(coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    const template = (stepTemplates as Record<string, Json>)[stepType];
    if (!template) return fail(`Step type ${stepType} is not supported in the demo`);
    const before = snapshot(x);
    const step: Json = { ...withFreshIds(clone(template)), id: id ?? uuid() };
    if (defaultSettings) step.settings = { ...step.settings, ...defaultSettings };
    if (nextStepId) step.nextStepIds = [nextStepId];
    x.steps = [...(x.steps ?? []), step];
    const parent = parentStepId ? nextIdsHolder(x, parentStepId) : undefined;
    if (parent) {
      const list: string[] = parent.nextStepIds ?? [];
      parent.nextStepIds = nextStepId && list.includes(nextStepId) ? list.map((s) => (s === nextStepId ? step.id : s)) : [...list, step.id];
    }
    touchVersion(x);
    return { data: { createWorkflowVersionStep: createdStepChanges(before, x, step, parentStepId) } };
  },

  UpdateCoreWorkflowVersionStep: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    x.steps = (x.steps ?? []).map((s) => (s.id === v.input.step.id ? clone(v.input.step) : s));
    touchVersion(x);
    return { data: { updateWorkflowVersionStep: { step: clone(v.input.step), __typename: 'WorkflowAction' } } };
  },

  DeleteCoreWorkflowVersionStep: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    const before = snapshot(x);
    const gone = x.steps?.find((s) => s.id === v.input.stepId);
    const children: string[] = gone?.nextStepIds ?? [];
    const reconnect = (holder: Json) => {
      if (!Array.isArray(holder.nextStepIds) || !holder.nextStepIds.includes(v.input.stepId)) return;
      holder.nextStepIds = holder.nextStepIds.flatMap((id: string) => (id === v.input.stepId ? children : [id]));
    };
    x.steps = (x.steps ?? []).filter((s) => s.id !== v.input.stepId);
    x.steps.forEach(reconnect);
    if (x.trigger) reconnect(x.trigger);
    touchVersion(x);
    return { data: { deleteWorkflowVersionStep: changes(before, x) } };
  },

  DuplicateCoreWorkflowVersionStep: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    const source = x?.steps?.find((s) => s.id === v.input.stepId);
    if (!x || !source) return fail('Step not found', 'NOT_FOUND');
    const before = snapshot(x);
    const copy = { ...withFreshIds(clone(source)), id: uuid(), name: `${source.name} (Duplicate)`, nextStepIds: undefined, position: source.position ? { x: source.position.x + 50, y: source.position.y + 50 } : undefined };
    x.steps = [...(x.steps ?? []), copy];
    touchVersion(x);
    return { data: { duplicateWorkflowVersionStep: createdStepChanges(before, x, copy) } };
  },

  CreateCoreWorkflowVersionEdge: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    const before = snapshot(x);
    const source = nextIdsHolder(x, v.input.source);
    if (source) {
      const list: string[] = source.nextStepIds ?? [];
      if (!list.includes(v.input.target)) source.nextStepIds = [...list, v.input.target];
    }
    touchVersion(x);
    return { data: { createWorkflowVersionEdge: changes(before, x) } };
  },

  DeleteCoreWorkflowVersionEdge: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    const before = snapshot(x);
    const source = nextIdsHolder(x, v.input.source);
    if (source?.nextStepIds) source.nextStepIds = source.nextStepIds.filter((id: string) => id !== v.input.target);
    touchVersion(x);
    return { data: { deleteWorkflowVersionEdge: changes(before, x) } };
  },

  UpdateCoreWorkflowVersionPositions: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    for (const { id, position } of v.input.positions as { id: string; position: Json }[]) {
      const holder = nextIdsHolder(x, id);
      if (holder) holder.position = position;
    }
    touchVersion(x);
    return { data: { updateWorkflowVersionPositions: true } };
  },

  ActivateCoreWorkflowVersion: (v) => {
    const x = findVersion(v.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    if (!x.trigger) return fail('Workflow version cannot be activated: it has no trigger.');
    state.versions.filter((o) => o.coreWorkflowId === x.coreWorkflowId && o.status === 'ACTIVE').forEach((o) => (o.status = 'DEACTIVATED'));
    x.status = 'ACTIVE';
    const w = findWorkflow(x.coreWorkflowId);
    if (w) w.lastPublishedCoreWorkflowVersionId = x.id;
    touchVersion(x);
    return { data: { activateWorkflowVersion: true } };
  },

  DeactivateCoreWorkflowVersion: (v) => {
    const x = findVersion(v.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    x.status = 'DEACTIVATED';
    touchVersion(x);
    return { data: { deactivateWorkflowVersion: true } };
  },

  CreateDraftFromCoreWorkflowVersion: (v) => {
    const existing = state.versions.find((x) => x.coreWorkflowId === v.input.coreWorkflowId && x.status === 'DRAFT');
    if (existing) return { data: { createDraftFromWorkflowVersion: versionDto(existing) } };
    const source = findVersion(v.input.coreWorkflowVersionIdToCopy);
    if (!source) return fail('Workflow version not found', 'NOT_FOUND');
    const draft = newDraft(v.input.coreWorkflowId, source);
    touchVersion(draft);
    return { data: { createDraftFromWorkflowVersion: versionDto(draft) } };
  },

  DiscardCoreWorkflowDraft: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    if (state.versions.filter((o) => o.coreWorkflowId === x.coreWorkflowId).length <= 1) return fail('The initial version of a workflow can not be deleted');
    state.versions = state.versions.filter((o) => o.id !== x.id);
    const w = findWorkflow(x.coreWorkflowId);
    saveSoon();
    return { data: { discardCoreWorkflowDraft: w ? workflowDto(w) : null } };
  },

  RunCoreWorkflowVersion: (v) => {
    const x = findVersion(v.input.coreWorkflowVersionId);
    if (!x) return fail('Workflow version not found', 'NOT_FOUND');
    if (!x.trigger) return fail('Core workflow version is missing its execution definition');
    const run = startRun(x, v.input.workflowRunId ?? undefined);
    return { data: { runWorkflowVersion: { workflowRunId: run.id, __typename: 'RunWorkflowVersionOutput' } } };
  },
};

export const WORKFLOW_OPERATIONS = new Set(Object.keys(handlers));

export const runWorkflowOperation = async (name: string, variables: Json): Promise<any | undefined> => {
  const handler = handlers[name];
  if (!handler) return undefined;
  await whenReady();
  await loadWorkflows();
  return handler(variables ?? {});
};
