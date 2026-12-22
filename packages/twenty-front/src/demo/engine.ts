// A small in-page stand-in for Twenty's workspace API. It holds the records in memory and answers any query or
// mutation by walking its selection set, so the front end can list, filter, sort, group and edit like the real thing.
// The shape of objects and relations comes from the recorded object metadata, not from hand-written tables.

import {
  Kind,
  parse,
  valueFromASTUntyped,
  type FieldNode,
  type FragmentDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
} from 'graphql';

import { checkSeedVersion, debounce, handleResetParam, readSaved, writeSaved } from './persist';

type Row = Record<string, any>;

type FieldMeta = {
  name: string;
  type: string;
  defaultValue?: any;
  relation?: { type: string; targetObjectMetadata: { nameSingular: string }; targetFieldMetadata?: { name: string } };
  settings?: { joinColumnName?: string };
};
type ObjectMeta = { nameSingular: string; namePlural: string; fields: Record<string, FieldMeta>; labelSingular?: string; isSearchable?: boolean; isActive?: boolean; labelIdentifier?: string; searchFields?: string[] };

const COMPOSITE_TYPENAMES: Record<string, string> = {
  FULL_NAME: 'FullName',
  ADDRESS: 'Address',
  LINKS: 'Links',
  CURRENCY: 'Currency',
  EMAILS: 'Emails',
  PHONES: 'Phones',
  ACTOR: 'Actor',
  RICH_TEXT: 'RichText',
};

const objectsBySingular: Record<string, ObjectMeta> = {};
const objectsByPlural: Record<string, ObjectMeta> = {};
const tables: Record<string, Row[]> = {};
let ready: Promise<void> | undefined;

const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const uuid = () => crypto.randomUUID();

// Rows a visitor created, edited or removed, per table. Only these are saved; the base data is shipped as is.
const dirty: Record<string, Set<string>> = {};
const destroyed: Record<string, Set<string>> = {};

const touch = (table: string, id: string) => {
  (dirty[table] ??= new Set()).add(id);
  destroyed[table]?.delete(id);
  saveSoon();
};
const forget = (table: string, id: string) => {
  dirty[table]?.delete(id);
  (destroyed[table] ??= new Set()).add(id);
  saveSoon();
};

const saveNow = async () => {
  const names = new Set([...Object.keys(dirty), ...Object.keys(destroyed)]);
  for (const name of names) {
    const ids = dirty[name] ?? new Set<string>();
    const rows = (tables[name] ?? []).filter((r) => ids.has(r.id));
    await writeSaved(`table:${name}`, { rows, destroyed: [...(destroyed[name] ?? [])] });
  }
};
const saveSoon = debounce(() => void saveNow(), 300);

const applySaved = async (name: string) => {
  const saved = await readSaved<{ rows: Row[]; destroyed: string[] }>(`table:${name}`);
  if (!saved) return;
  const base = tables[name] ?? [];
  const gone = new Set(saved.destroyed);
  const changed = new Map(saved.rows.map((r) => [r.id, r]));
  const baseIds = new Set(base.map((r) => r.id));
  const kept = base.filter((r) => !gone.has(r.id)).map((r) => changed.get(r.id) ?? r);
  const created = saved.rows.filter((r) => !baseIds.has(r.id));
  tables[name] = [...created, ...kept];
  dirty[name] = new Set(saved.rows.map((r) => r.id));
  destroyed[name] = gone;
};

export const loadEngine = (metadata: any): Promise<void> => {
  if (ready) return ready;
  const nodes: any[] = metadata.data.objects.edges.map((e: any) => e.node);
  for (const o of nodes) {
    const meta: ObjectMeta = { nameSingular: o.nameSingular, namePlural: o.namePlural, fields: {}, labelSingular: o.labelSingular, isSearchable: o.isSearchable, isActive: o.isActive };
    for (const f of o.fieldsList) meta.fields[f.name] = f;
    const byId = Object.fromEntries(o.fieldsList.map((f: any) => [f.id, f.name]));
    meta.labelIdentifier = byId[o.labelIdentifierFieldMetadataId];
    meta.searchFields = (o.searchFieldMetadataList ?? []).map((f: any) => byId[f.id ?? f]).filter(Boolean);
    objectsBySingular[o.nameSingular] = meta;
    objectsByPlural[o.namePlural] = meta;
  }
  ready = (async () => {
    await handleResetParam();
    await checkSeedVersion();
  })().then(() => Promise.all(
    Object.keys(objectsBySingular).map(async (name) => {
      try {
        const res = await fetch(`/demo-data/${name}.json`);
        tables[name] = res.ok ? await res.json() : [];
      } catch {
        tables[name] = [];
      }
      await applySaved(name);
    }),
  )).then(() => undefined);
  return ready;
};

// ---------- selection walking ----------

type Ctx = { fragments: Record<string, FragmentDefinitionNode>; variables: Record<string, unknown> };

const fieldsOf = (set: SelectionSetNode | undefined, ctx: Ctx): FieldNode[] => {
  const out: FieldNode[] = [];
  const walk = (sels: readonly SelectionNode[]) => {
    for (const s of sels) {
      if (s.kind === Kind.FIELD) out.push(s);
      else if (s.kind === Kind.INLINE_FRAGMENT) walk(s.selectionSet.selections);
      else if (s.kind === Kind.FRAGMENT_SPREAD) {
        const frag = ctx.fragments[s.name.value];
        if (frag) walk(frag.selectionSet.selections);
      }
    }
  };
  if (set) walk(set.selections);
  return out;
};

const argsOf = (field: FieldNode, ctx: Ctx): Record<string, any> => {
  const out: Record<string, any> = {};
  for (const a of field.arguments ?? []) out[a.name.value] = valueFromASTUntyped(a.value, ctx.variables as any);
  return out;
};

const project = (value: any, set: SelectionSetNode | undefined, ctx: Ctx, typeName?: string): any => {
  if (value === null || value === undefined) return null;
  if (!set) return value;
  if (Array.isArray(value)) return value.map((v) => project(v, set, ctx));
  if (typeof value !== 'object') return value;
  const out: Row = {};
  for (const f of fieldsOf(set, ctx)) {
    const key = f.alias?.value ?? f.name.value;
    if (f.name.value === '__typename') out[key] = typeName ?? 'Object';
    else out[key] = project(value[f.name.value], f.selectionSet, ctx);
  }
  return out;
};

// ---------- filtering and ordering ----------

const isOpsObject = (v: any) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some((k) => OPS.has(k));
const OPS = new Set(['eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'startsWith', 'containsAny', 'isEmptyArray', 'notIn']);

const likeToRegex = (pattern: string, flags: string) =>
  new RegExp('^' + pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', flags);

const matchOps = (value: any, ops: Record<string, any>): boolean => {
  for (const [op, arg] of Object.entries(ops)) {
    switch (op) {
      case 'eq': if (!(value === arg || (value == null && arg == null))) return false; break;
      case 'neq': if (value === arg) return false; break;
      case 'in': if (!Array.isArray(arg) || !arg.includes(value)) return false; break;
      case 'notIn': if (Array.isArray(arg) && arg.includes(value)) return false; break;
      case 'is': {
        const empty = value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
        if (arg === 'NULL' && !empty) return false;
        if (arg === 'NOT_NULL' && empty) return false;
        break;
      }
      case 'gt': if (!(value != null && value > arg)) return false; break;
      case 'gte': if (!(value != null && value >= arg)) return false; break;
      case 'lt': if (!(value != null && value < arg)) return false; break;
      case 'lte': if (!(value != null && value <= arg)) return false; break;
      case 'like': if (typeof value !== 'string' || !likeToRegex(arg, '').test(value)) return false; break;
      case 'ilike': if (typeof value !== 'string' || !likeToRegex(arg, 'i').test(value)) return false; break;
      case 'startsWith': if (typeof value !== 'string' || !value.startsWith(arg)) return false; break;
      case 'containsAny': if (!Array.isArray(value) || !value.some((v: any) => arg.includes(v))) return false; break;
      case 'isEmptyArray': if (!!arg !== (!Array.isArray(value) || value.length === 0)) return false; break;
    }
  }
  return true;
};

const matches = (row: Row, filter: any): boolean => {
  if (!filter || typeof filter !== 'object') return true;
  for (const [key, cond] of Object.entries<any>(filter)) {
    if (key === 'and') { if (!cond.every((c: any) => matches(row, c))) return false; }
    else if (key === 'or') { if (!cond.some((c: any) => matches(row, c))) return false; }
    else if (key === 'not') { if (matches(row, cond)) return false; }
    else if (isOpsObject(cond)) { if (!matchOps(row[key], cond)) return false; }
    else if (cond && typeof cond === 'object') { if (!matches(row[key] ?? {}, cond)) return false; }
  }
  return true;
};

const sortKeys = (orderBy: any[] | undefined): { path: string[]; dir: string }[] => {
  const keys: { path: string[]; dir: string }[] = [];
  const walk = (obj: any, path: string[]) => {
    for (const [k, v] of Object.entries<any>(obj ?? {})) {
      if (typeof v === 'string') keys.push({ path: [...path, k], dir: v });
      else if (v && typeof v === 'object') walk(v, [...path, k]);
    }
  };
  for (const o of orderBy ?? []) walk(o, []);
  return keys;
};

const orderRows = (rows: Row[], orderBy: any[] | undefined): Row[] => {
  const keys = sortKeys(orderBy);
  if (!keys.length) return rows;
  const get = (row: Row, path: string[]): any => path.reduce((v, p) => (v == null ? v : v[p]), row);
  return [...rows].sort((a, b) => {
    for (const { path, dir } of keys) {
      const x = get(a, path), y = get(b, path);
      const asc = dir.startsWith('Asc');
      const nullsFirst = dir.endsWith('NullsFirst');
      if (x == null && y == null) continue;
      if (x == null) return nullsFirst ? -1 : 1;
      if (y == null) return nullsFirst ? 1 : -1;
      const c = typeof x === 'string' ? x.localeCompare(String(y)) : x < y ? -1 : x > y ? 1 : 0;
      if (c) return asc ? c : -c;
    }
    return 0;
  });
};

// ---------- records to responses ----------

const joinColumnFor = (objectName: string, fieldName: string): string | undefined =>
  objectsBySingular[objectName]?.fields[fieldName]?.settings?.joinColumnName;

const aggregate = (name: string, rows: Row[], meta: ObjectMeta): any => {
  const m = name.match(/^(countNotEmpty|countEmpty|countUniqueValues|percentageEmpty|percentageNotEmpty|countTrue|countFalse|min|max|avg|sum)(.+)$/);
  if (!m) return null;
  const op = m[1]!;
  const rest = m[2]![0]!.toLowerCase() + m[2]!.slice(1);
  // "AmountAmountMicros" -> field "amount", sub "amountMicros"
  const fieldName = Object.keys(meta.fields).filter((f) => rest.toLowerCase().startsWith(f.toLowerCase())).sort((a, b) => b.length - a.length)[0];
  if (!fieldName) return null;
  const sub = rest.slice(fieldName.length);
  const subKey = sub ? sub[0]!.toLowerCase() + sub.slice(1) : undefined;
  const values = rows.map((r) => (subKey ? r[fieldName]?.[subKey] : r[fieldName]));
  const empty = (v: any) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
  const nums = values.filter((v) => typeof v === 'number' || (typeof v === 'string' && v !== '' && !isNaN(Number(v)))).map(Number);
  switch (op) {
    case 'countNotEmpty': return values.filter((v) => !empty(v)).length;
    case 'countEmpty': return values.filter(empty).length;
    case 'countUniqueValues': return new Set(values.filter((v) => !empty(v))).size;
    case 'percentageEmpty': return rows.length ? (values.filter(empty).length / rows.length) * 100 : 0;
    case 'percentageNotEmpty': return rows.length ? (values.filter((v) => !empty(v)).length / rows.length) * 100 : 0;
    case 'countTrue': return values.filter((v) => v === true).length;
    case 'countFalse': return values.filter((v) => v === false).length;
    case 'sum': return nums.reduce((a, b) => a + b, 0);
    case 'avg': return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
    case 'min': return values.filter((v) => !empty(v)).sort()[0] ?? null;
    case 'max': return values.filter((v) => !empty(v)).sort().reverse()[0] ?? null;
  }
  return null;
};

const encodeCursor = (index: number) => btoa(JSON.stringify({ i: index }));
const decodeCursor = (cursor: string | null | undefined): number | undefined => {
  if (!cursor) return undefined;
  try { return JSON.parse(atob(cursor)).i; } catch { return undefined; }
};

// "targetCompany" on a note target is the morph field "target" pointing at the company object.
const morphTarget = (meta: ObjectMeta, requested: string): string | undefined => {
  for (const f of Object.values(meta.fields)) {
    if (f.type !== 'MORPH_RELATION') continue;
    for (const m of (f as any).morphRelations ?? []) {
      const object = m.targetObjectMetadata?.nameSingular as string | undefined;
      if (object && `${f.name}${cap(object)}` === requested) return object;
    }
  }
  return undefined;
};

const resolveRecord = (objectName: string, row: Row, set: SelectionSetNode | undefined, ctx: Ctx): Row => {
  const meta = objectsBySingular[objectName]!;
  const out: Row = {};
  for (const f of fieldsOf(set, ctx)) {
    const key = f.alias?.value ?? f.name.value;
    const name = f.name.value;
    if (name === '__typename') { out[key] = cap(objectName); continue; }
    const fm = meta.fields[name];
    if (!fm) {
      const morph = morphTarget(meta, name);
      if (morph) {
        const id = row[`${name}Id`];
        const target = id ? tables[morph]?.find((r) => r.id === id) : undefined;
        out[key] = target ? resolveRecord(morph, target, f.selectionSet, ctx) : null;
      } else out[key] = row[name] ?? null;
      continue;
    }
    if (fm.type === 'RELATION' && fm.relation) {
      const targetName = fm.relation.targetObjectMetadata.nameSingular;
      if (fm.relation.type === 'MANY_TO_ONE') {
        const id = row[fm.settings?.joinColumnName ?? `${name}Id`];
        const target = id ? tables[targetName]?.find((r) => r.id === id) : undefined;
        out[key] = target ? resolveRecord(targetName, target, f.selectionSet, ctx) : null;
      } else {
        const inverse = fm.relation.targetFieldMetadata?.name;
        const fk = inverse ? joinColumnFor(targetName, inverse) ?? `${inverse}${cap(objectName)}Id` : undefined;
        const rows = fk ? (tables[targetName] ?? []).filter((r) => r[fk] === row.id && !r.deletedAt) : [];
        out[key] = connection(targetName, rows, argsOf(f, ctx), f.selectionSet, ctx);
      }
      continue;
    }
    const typename = COMPOSITE_TYPENAMES[fm.type];
    out[key] = project(row[name] ?? null, f.selectionSet, ctx, typename);
  }
  return out;
};

const connection = (objectName: string, all: Row[], args: Record<string, any>, set: SelectionSetNode | undefined, ctx: Ctx): Row => {
  const meta = objectsBySingular[objectName]!;
  let rows = all.filter((r) => matches(r, args.filter));
  if (!JSON.stringify(args.filter ?? {}).includes('deletedAt')) rows = rows.filter((r) => !r.deletedAt);
  rows = orderRows(rows, args.orderBy);
  const total = rows.length;
  let start = decodeCursor(args.after);
  start = start === undefined ? 0 : start + 1;
  if (typeof args.offset === 'number') start += args.offset;
  const limit = typeof args.first === 'number' ? args.first : typeof args.limit === 'number' ? args.limit : 60;
  const page = rows.slice(start, start + limit);
  const out: Row = {};
  for (const f of fieldsOf(set, ctx)) {
    const key = f.alias?.value ?? f.name.value;
    switch (f.name.value) {
      case '__typename': out[key] = `${cap(objectName)}Connection`; break;
      case 'totalCount': out[key] = total; break;
      case 'edges':
        out[key] = page.map((row, i) => {
          const edge: Row = {};
          for (const ef of fieldsOf(f.selectionSet, ctx)) {
            const ek = ef.alias?.value ?? ef.name.value;
            if (ef.name.value === 'node') edge[ek] = resolveRecord(objectName, row, ef.selectionSet, ctx);
            else if (ef.name.value === 'cursor') edge[ek] = encodeCursor(start + i);
            else if (ef.name.value === '__typename') edge[ek] = `${cap(objectName)}Edge`;
          }
          return edge;
        });
        break;
      case 'pageInfo': {
        const info: Row = { hasNextPage: start + limit < total, hasPreviousPage: start > 0, startCursor: page.length ? encodeCursor(start) : null, endCursor: page.length ? encodeCursor(start + page.length - 1) : null, __typename: 'PageInfo' };
        const o: Row = {};
        for (const pf of fieldsOf(f.selectionSet, ctx)) o[pf.alias?.value ?? pf.name.value] = info[pf.name.value] ?? null;
        out[key] = o;
        break;
      }
      default: out[key] = aggregate(f.name.value, rows, meta);
    }
  }
  return out;
};

const groupBy = (objectName: string, args: Record<string, any>, set: SelectionSetNode | undefined, ctx: Ctx): Row[] => {
  const meta = objectsBySingular[objectName]!;
  const dims = (Array.isArray(args.groupBy) ? args.groupBy : [args.groupBy]).flatMap((g: any) => Object.keys(g ?? {}));
  const dim = dims[0];
  let rows = (tables[objectName] ?? []).filter((r) => matches(r, args.filter) && !r.deletedAt);
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const v = dim ? r[dim] ?? null : null;
    const k = JSON.stringify(v);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  let entries = [...groups.entries()].map(([k, list]) => ({ value: JSON.parse(k), list }));
  if (typeof args.limit === 'number') entries = entries.slice(0, args.limit);
  return entries.map(({ value, list }) => {
    const out: Row = {};
    for (const f of fieldsOf(set, ctx)) {
      const key = f.alias?.value ?? f.name.value;
      if (f.name.value === 'groupByDimensionValues') out[key] = [value];
      else if (f.name.value === '__typename') out[key] = `${cap(objectName)}GroupByConnection`;
      else if (f.name.value === 'edges' || f.name.value === 'pageInfo' || f.name.value === 'totalCount') {
        const ordered = orderRows(list, args.orderByForRecords);
        const start = typeof args.offsetForRecords === 'number' ? args.offsetForRecords : 0;
        const size = 10;
        const page = ordered.slice(start, start + size);
        const sub = connection(objectName, page, { first: size }, { kind: Kind.SELECTION_SET, selections: [f] } as SelectionSetNode, ctx);
        const part = sub[key];
        out[key] = f.name.value === 'pageInfo' ? { ...part, hasNextPage: start + size < ordered.length } : f.name.value === 'totalCount' ? ordered.length : part;
      } else out[key] = aggregate(f.name.value, list, meta);
    }
    return out;
  });
};

// ---------- mutations ----------

const applyDefaults = (objectName: string, data: Row): Row => {
  const meta = objectsBySingular[objectName]!;
  const now = new Date().toISOString();
  const row: Row = { id: uuid(), createdAt: now, updatedAt: now, deletedAt: null };
  const parseDefault = (d: any): any => {
    if (typeof d === 'string') return /^'.*'$/.test(d) ? d.slice(1, -1) : d;
    if (d && typeof d === 'object') return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, parseDefault(v)]));
    return d ?? null;
  };
  for (const fm of Object.values(meta.fields)) {
    if (fm.type === 'RELATION' || fm.type === 'TS_VECTOR') continue;
    if (fm.defaultValue !== undefined && fm.defaultValue !== null && !(fm.name in row)) row[fm.name] = parseDefault(fm.defaultValue);
  }
  const positions = (tables[objectName] ?? []).map((r) => r.position).filter((p) => typeof p === 'number');
  if ('position' in meta.fields) row.position = positions.length ? Math.min(...positions) - 1 : 0;
  const me = { source: 'MANUAL', workspaceMemberId: '20202020-0687-4c41-b707-ed1bfca972a7', name: 'Tim Apple', context: {} };
  if ('createdBy' in meta.fields) row.createdBy = me;
  if ('updatedBy' in meta.fields) row.updatedBy = me;
  return { ...row, ...data };
};

const mutationRoot = (
  name: string,
  args: Record<string, any>,
  set: SelectionSetNode | undefined,
  ctx: Ctx,
): { handled: boolean; value?: any } => {
  const m = name.match(/^(create|update|delete|destroy|restore)(.+)$/);
  if (!m) return { handled: false };
  const verb = m[1]!;
  const target = m[2]!;
  const lower = target[0]!.toLowerCase() + target.slice(1);
  const single = objectsBySingular[lower];
  const plural = objectsByPlural[lower];
  const meta = single ?? plural;
  if (!meta) return { handled: false };
  const rows = (tables[meta.nameSingular] ??= []);
  const many = !single;
  const apply = (row: Row) => resolveRecord(meta.nameSingular, row, set, ctx);

  if (verb === 'create') {
    const inputs: Row[] = many ? args.data ?? [] : [args.data ?? {}];
    const created = inputs.map((d) => {
      const row = applyDefaults(meta.nameSingular, d);
      rows.unshift(row);
      touch(meta.nameSingular, row.id);
      return row;
    });
    return { handled: true, value: many ? created.map(apply) : apply(created[0]!) };
  }
  const targets = many
    ? rows.filter((r) => matches(r, args.filter))
    : rows.filter((r) => r.id === (args.id ?? args.filter?.id?.eq));
  if (verb === 'update') {
    targets.forEach((r) => { Object.assign(r, args.data, { updatedAt: new Date().toISOString() }); touch(meta.nameSingular, r.id); });
  } else if (verb === 'delete') {
    targets.forEach((r) => { r.deletedAt = new Date().toISOString(); touch(meta.nameSingular, r.id); });
  } else if (verb === 'restore') {
    targets.forEach((r) => { r.deletedAt = null; touch(meta.nameSingular, r.id); });
  } else if (verb === 'destroy') {
    targets.forEach((r) => { rows.splice(rows.indexOf(r), 1); forget(meta.nameSingular, r.id); });
  }
  return { handled: true, value: many ? targets.map(apply) : targets[0] ? apply(targets[0]) : null };
};

// ---------- record search ----------

const labelOf = (meta: ObjectMeta, row: Row): string => {
  const field = meta.labelIdentifier ? meta.fields[meta.labelIdentifier] : undefined;
  const value = field ? row[field.name] : undefined;
  if (value && typeof value === 'object') return [value.firstName, value.lastName].filter(Boolean).join(' ');
  return typeof value === 'string' ? value : '';
};

const flatText = (value: any): string =>
  value == null ? '' : typeof value === 'object' ? Object.values(value).map(flatText).join(' ') : String(value);

const runSearch = (args: Record<string, any>, set: SelectionSetNode | undefined, ctx: Ctx): Row => {
  const term = String(args.searchInput ?? '').trim().toLowerCase();
  const included: string[] | undefined = args.includedObjectNameSingulars ?? undefined;
  const excluded: string[] = args.excludedObjectNameSingulars ?? [];
  const limit = typeof args.limit === 'number' ? args.limit : 30;
  const hits: Row[] = [];
  for (const meta of Object.values(objectsBySingular)) {
    if (!meta.isSearchable || meta.isActive === false) continue;
    if (included?.length ? !included.includes(meta.nameSingular) : excluded.includes(meta.nameSingular)) continue;
    for (const row of tables[meta.nameSingular] ?? []) {
      if (row.deletedAt) continue;
      const label = labelOf(meta, row);
      const haystack = [label, ...(meta.searchFields ?? []).map((f) => flatText(row[f]))].join(' ').toLowerCase();
      if (term && !haystack.includes(term)) continue;
      const starts = label.toLowerCase().startsWith(term) ? 1 : 0;
      hits.push({ recordId: row.id, objectNameSingular: meta.nameSingular, objectLabelSingular: meta.labelSingular ?? meta.nameSingular, label, imageUrl: null, tsRankCD: starts, tsRank: starts, __typename: 'SearchRecordDTO' });
    }
  }
  hits.sort((a, b) => b.tsRank - a.tsRank || a.label.localeCompare(b.label));
  const page = hits.slice(0, limit);
  const out: Row = {};
  for (const f of fieldsOf(set, ctx)) {
    const key = f.alias?.value ?? f.name.value;
    if (f.name.value === 'edges') out[key] = page.map((node, i) => project({ node, cursor: encodeCursor(i), __typename: 'SearchRecordEdge' }, f.selectionSet, ctx));
    else if (f.name.value === 'pageInfo') out[key] = project({ hasNextPage: hits.length > limit, endCursor: page.length ? encodeCursor(page.length - 1) : null, __typename: 'PageInfo' }, f.selectionSet, ctx);
    else if (f.name.value === '__typename') out[key] = 'SearchConnection';
  }
  return out;
};

// ---------- helpers for other demo modules ----------

export const whenReady = () => ready ?? Promise.resolve();
export const getTable = (name: string): Row[] => tables[name] ?? [];
export const addRow = (name: string, row: Row) => {
  (tables[name] ??= []).unshift(row);
  touch(name, row.id);
};

// ---------- entry point ----------

/** Returns the result for an operation, or undefined when the engine does not own it. */
export const runOperation = async (query: string, variables: Record<string, unknown>): Promise<Row | undefined> => {
  if (!ready) return undefined;
  await ready;
  let doc;
  try { doc = parse(query); } catch { return undefined; }
  const fragments: Record<string, FragmentDefinitionNode> = {};
  for (const d of doc.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) fragments[d.name.value] = d;
  const op = doc.definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (!op || op.kind !== Kind.OPERATION_DEFINITION) return undefined;
  const ctx: Ctx = { fragments, variables };
  const data: Row = {};
  let handledAny = false;
  for (const f of fieldsOf(op.selectionSet, ctx)) {
    const key = f.alias?.value ?? f.name.value;
    const name = f.name.value;
    const args = argsOf(f, ctx);
    if (name === '__typename') { data[key] = op.operation === 'mutation' ? 'Mutation' : 'Query'; continue; }
    if (op.operation === 'mutation') {
      const r = mutationRoot(name, args, f.selectionSet, ctx);
      if (!r.handled) return undefined;
      data[key] = r.value; handledAny = true; continue;
    }
    if (name === 'search') { data[key] = runSearch(args, f.selectionSet, ctx); handledAny = true; continue; }
    if (name.endsWith('GroupBy') && objectsByPlural[name.slice(0, -7)]) {
      data[key] = groupBy(objectsByPlural[name.slice(0, -7)]!.nameSingular, args, f.selectionSet, ctx); handledAny = true; continue;
    }
    const plural = objectsByPlural[name];
    if (plural) {
      data[key] = connection(plural.nameSingular, tables[plural.nameSingular] ?? [], args, f.selectionSet, ctx); handledAny = true; continue;
    }
    const single = objectsBySingular[name];
    if (single) {
      const row = (tables[name] ?? []).find((r) => matches(r, args.filter) && !r.deletedAt);
      data[key] = row ? resolveRecord(name, row, f.selectionSet, ctx) : null; handledAny = true; continue;
    }
    return undefined;
  }
  return handledAny ? { data } : undefined;
};
