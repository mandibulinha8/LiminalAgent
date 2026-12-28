export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
}

const parseScalar = (value: string): unknown => {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) return trimmed.slice(1, -1);
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
};

/** Minimal frontmatter parser: `key: value` lines with nested maps, comments, and quotes. */
export const parseFrontmatter = (content: string): ParsedFrontmatter => {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { data: {}, body: content };
  const lines = normalized.split('\n');
  let end = -1;
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]?.trim();
    if (line === '---' || line === '...') { end = index; break; }
  }
  if (end === -1) return { data: {}, body: content };
  const data: Record<string, unknown> = {};
  const stack: Array<{ indent: number; target: Record<string, unknown> }> = [{ indent: -1, target: data }];
  for (const line of lines.slice(1, end)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const match = /^([^:]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const parent = stack[stack.length - 1]!.target;
    const key = match[1]!.trim();
    const value = match[2] ?? '';
    if (value === '') {
      const child: Record<string, unknown> = {};
      parent[key] = child;
      stack.push({ indent, target: child });
    } else parent[key] = parseScalar(value);
  }
  return { data, body: lines.slice(end + 1).join('\n') };
};