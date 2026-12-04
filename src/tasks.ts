export interface TaskLink {
  type?: string;
  description?: string;
  link?: string;
}

export interface Task {
  id: string;
  title?: string;
  notes?: string;
  status?: "needsAction" | "completed" | string;
  due?: string;
  completed?: string;
  deleted?: boolean;
  parent?: string;
  position?: string;
  links?: TaskLink[];
  [key: string]: unknown;
}

export interface TaskList {
  id: string;
  title?: string;
  [key: string]: unknown;
}

export interface TaskFilters {
  status?: "needsAction" | "completed";
  search?: string;
  token?: string[];
}

export interface TasksApi {
  list(listId?: string): Promise<Task[]>;
  move(listId: string, taskId: string, options: { parent?: string | null; previous?: string | null }): Promise<Task>;
}

export interface ListResult {
  listId: string;
  parent: Task | null;
  tasks: Task[];
}

export function siblingTasks(tasks: Task[], parent: string | null | undefined): Task[] {
  return tasks
    .filter(task => !task.deleted && (task.parent ?? null) === (parent ?? null))
    .sort((a, b) => (a.position ?? "").localeCompare(b.position ?? ""));
}

export function subtreeIds(tasks: Task[], roots: string[]): Set<string> {
  const ids = new Set(roots);
  let size: number;
  do {
    size = ids.size;
    for (const task of tasks) if (task.parent && ids.has(task.parent)) ids.add(task.id);
  } while (size !== ids.size);
  return ids;
}

export function visibleTasks(
  tasks: Task[],
  parent: string | null = null,
  search = "",
  showCompleted = false,
  maxDepth = Infinity,
): Array<Task & { depth: number }> {
  const byId = new Map<string, Task>();
  const children = new Map<string | null, Task[]>();
  for (const task of tasks) {
    if (task.deleted) continue;
    byId.set(task.id, task);
    const pid = task.parent ?? null;
    if (!children.has(pid)) children.set(pid, []);
    children.get(pid)!.push(task);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => (a.position ?? "").localeCompare(b.position ?? ""));
  }

  const visible: Array<Task & { depth: number }> = [];
  const seen = new Set<string>(parent ? [parent] : []);
  const walk = (task: Task, depth: number) => {
    if (seen.has(task.id)) return;
    seen.add(task.id);
    const shown = showCompleted || task.status !== "completed";
    if (shown) visible.push({ ...task, depth });
    for (const child of children.get(task.id) ?? []) walk(child, shown ? depth + 1 : depth);
  };
  for (const root of children.get(parent) ?? []) walk(root, 0);

  const query = search.trim().toLocaleLowerCase();
  if (!query) return maxDepth === Infinity ? visible : visible.filter(task => task.depth <= maxDepth);

  const included = new Set<string>();
  for (const row of visible) {
    const text = `${row.title ?? ""}\n${row.notes ?? ""}\n${row.due ?? ""}\n${row.id}`.toLocaleLowerCase();
    if (!text.includes(query)) continue;
    let task: Task | undefined = row;
    while (task && !included.has(task.id)) {
      included.add(task.id);
      task = task.parent ? byId.get(task.parent) : undefined;
    }
  }
  return visible.filter(task => included.has(task.id));
}

export function filterListTasks(tasks: Task[], { status, search, token = [] }: TaskFilters): Task[] {
  const query = search?.toLowerCase();
  return tasks.filter(task => {
    const text = `${task.title ?? ""}\n${task.notes ?? ""}`;
    const tokens = new Set(text.match(/(?<![\p{L}\p{N}_#@-])[#@][\p{L}\p{N}_-]+/gu) ?? []);
    return (
      (status === undefined || task.status === status) &&
      (query === undefined || text.toLowerCase().includes(query)) &&
      token.every(value => tokens.has(value))
    );
  });
}

export function matchTask(tasks: Task[], name: string): Task {
  const idMatch = tasks.find(task => task.id === name);
  if (idMatch) return idMatch;
  const query = name.trim().toLowerCase();
  const exact = tasks.filter(task => (task.title ?? "").toLowerCase() === query);
  const matches = exact.length ? exact : tasks.filter(task => (task.title ?? "").toLowerCase().includes(query));
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Error(`No task matches ${JSON.stringify(name)}.`);
  throw new Error(
    `Multiple tasks match ${JSON.stringify(name)}. Use a task ID: ${matches
      .map(task => `${JSON.stringify(task.title)} (${task.id})`)
      .join(", ")}`,
  );
}

export async function listTasks(
  api: Pick<TasksApi, "list">,
  listId: string,
  options: { cd?: string } & TaskFilters = {},
): Promise<ListResult> {
  const items = await api.list(listId);
  const parent = options.cd === undefined ? null : matchTask(items, options.cd);
  const scoped = parent
    ? visibleTasks(items, parent.id, "", true).map(({ depth: _depth, ...task }) => task)
    : items;
  return {
    listId,
    parent,
    tasks: filterListTasks(scoped, options),
  };
}

export async function moveTask(
  api: Pick<TasksApi, "list" | "move">,
  listId: string,
  taskId: string,
  destination: { parent?: string; root?: boolean; previous?: string },
): Promise<Task> {
  if ((destination.parent !== undefined) === (destination.root === true)) {
    throw new Error("move requires exactly one of parent or root.");
  }
  const parent = destination.root ? null : destination.parent ?? null;
  const tasks = await api.list(listId);
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (!byId.has(taskId)) throw new Error(`No task with ID ${JSON.stringify(taskId)} in this list.`);
  if (parent !== null && !byId.has(parent)) {
    throw new Error(`No parent with ID ${JSON.stringify(parent)} in this list.`);
  }
  if (parent !== null && subtreeIds(tasks, [taskId]).has(parent)) {
    throw new Error("Cannot move a task under itself or its descendants.");
  }
  const previous = destination.previous ?? null;
  if (previous !== null) {
    const sibling = byId.get(previous);
    if (previous === taskId || !sibling || (sibling.parent ?? null) !== parent) {
      throw new Error("previous must be another task in the destination's siblings.");
    }
  }
  return api.move(listId, taskId, { parent, previous });
}

export function resolveTimeZone(value?: string | null): string {
  const input = value?.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input }).format();
    return input;
  } catch {
    return "UTC";
  }
}

function localDay(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function dueTimestamp(day: string, input: string): string {
  const [year, month, date] = day.split("-").map(Number);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10) !== day
  ) {
    throw new Error(`Invalid due date ${JSON.stringify(input)}. Use YYYY-MM-DD, today, or tomorrow.`);
  }
  return `${day}T00:00:00.000Z`;
}

export function parseDue(
  input: string | null | undefined,
  timeZone = "UTC",
  now: Date = new Date(),
): string | null | undefined {
  if (input == null) return undefined;
  const text = String(input).trim().replace(/^\[\[|\]\]$/g, "").trim();
  if (!text) return null;
  const zone = resolveTimeZone(timeZone);

  if (/^today$/i.test(text)) return dueTimestamp(localDay(now, zone), text);
  if (/^tomorrow$/i.test(text)) {
    const [year, month, date] = localDay(now, zone).split("-").map(Number);
    const next = new Date(Date.UTC(year, month - 1, date + 1));
    return dueTimestamp(localDay(next, "UTC"), text);
  }

  const day = text.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/)?.[1];
  if (day) return dueTimestamp(day, text);
  throw new Error(`Invalid due date ${JSON.stringify(input)}. Use YYYY-MM-DD, today, or tomorrow.`);
}

export function isValidTaskToken(value: string): boolean {
  return /^[#@][\p{L}\p{N}_-]+$/u.test(value);
}