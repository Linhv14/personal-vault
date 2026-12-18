import { isSecretName } from "#core/projects.js";
import { AgentError, type StoredSecret } from "../agent/session.js";

export interface EnvEntry {
  name: string;
  value: string;
  line: number;
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index++) {
    if (text[index] === "\n") {
      line++;
    }
  }
  return line;
}

function quoted(text: string, start: number): { value: string; end: number } | null {
  const quote = text[start];
  let value = "";
  for (let index = start + 1; index < text.length; index++) {
    const char = text[index]!;
    if (char === quote) {
      return { value, end: index + 1 };
    }
    if (quote === '"' && char === "\\" && index + 1 < text.length) {
      const next = text[++index]!;
      value += ESCAPES[next] ?? `\\${next}`;
    } else {
      value += char;
    }
  }
  return null;
}

export function parseEnvFile(source: string): EnvEntry[] {
  const text = source.replace(/\r\n?/g, "\n");
  const entries: EnvEntry[] = [];
  const seen = new Map<string, number>();
  let offset = 0;
  while (offset < text.length) {
    const lineEnd = text.indexOf("\n", offset) === -1 ? text.length : text.indexOf("\n", offset);
    const line = lineAt(text, offset);
    const raw = text.slice(offset, lineEnd).trim();
    if (!raw || raw.startsWith("#")) {
      offset = lineEnd + 1;
      continue;
    }
    const equals = text.indexOf("=", offset);
    if (equals === -1 || equals > lineEnd) {
      throw new AgentError(`Line ${line}: expected NAME=VALUE`);
    }
    const name = text
      .slice(offset, equals)
      .trim()
      .replace(/^export\s+/, "");
    if (!isSecretName(name)) {
      throw new AgentError(
        `Line ${line}: not a valid name (letters, digits, _ . -; starting with a letter or _)`,
      );
    }
    const previous = seen.get(name);
    if (previous !== undefined) {
      throw new AgentError(`Line ${line}: ${name} is already set on line ${previous}`);
    }
    let start = equals + 1;
    while (text[start] === " " || text[start] === "\t") {
      start++;
    }
    let value: string;
    if (text[start] === '"' || text[start] === "'") {
      const read = quoted(text, start);
      if (!read) {
        throw new AgentError(`Line ${line}: ${name} has a quote that is never closed`);
      }
      const restEnd =
        text.indexOf("\n", read.end) === -1 ? text.length : text.indexOf("\n", read.end);
      const rest = text.slice(read.end, restEnd).trim();
      if (rest && !rest.startsWith("#")) {
        throw new AgentError(`Line ${line}: ${name} has text after its closing quote`);
      }
      value = read.value;
      offset = restEnd + 1;
    } else {
      value = text
        .slice(start, lineEnd)
        .replace(/(^|\s+)#.*$/, "")
        .trimEnd();
      offset = lineEnd + 1;
    }
    seen.set(name, line);
    entries.push({ name, value, line });
  }
  return entries;
}

export interface ImportPlan {
  added: string[];
  changed: string[];
  unchanged: string[];
  writes: StoredSecret[];
}

export function planImport(
  existing: StoredSecret[],
  entries: { name: string; value: string }[],
  newId: () => string = () => crypto.randomUUID(),
): ImportPlan {
  const byName = new Map<string, StoredSecret>();
  for (const secret of existing) {
    if (!byName.has(secret.name)) {
      byName.set(secret.name, secret);
    }
  }
  const plan: ImportPlan = { added: [], changed: [], unchanged: [], writes: [] };
  for (const { name, value } of entries) {
    const current = byName.get(name);
    if (!current) {
      plan.added.push(name);
      plan.writes.push({ id: newId(), name, value });
    } else if (current.value === value) {
      plan.unchanged.push(name);
    } else {
      plan.changed.push(name);
      plan.writes.push({ ...current, value });
    }
  }
  return plan;
}

export function describePlan(plan: ImportPlan): string[] {
  const groups = [
    ["added", plan.added],
    ["changed", plan.changed],
    ["unchanged", plan.unchanged],
  ] as const;
  return [
    groups.map(([label, names]) => `${label} ${names.length}`).join(", "),
    ...groups
      .filter(([, names]) => names.length > 0)
      .map(([label, names]) => `  ${label}: ${names.join(", ")}`),
  ];
}
