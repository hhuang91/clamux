/**
 * A small, safe markdown renderer for Claude's messages: paragraphs, headings, lists,
 * code (inline + fenced), tables, quotes, bold / italic and links. Everything is rendered
 * as React text nodes, never as HTML.
 */
import { Fragment, type ReactNode } from 'react';

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s)]+)|(\*[^*\s][^*]*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${keyBase}-${i++}`;
    if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{m[2].slice(2, -2)}</strong>);
    else if (m[3]) {
      const label = /^\[([^\]]+)\]/.exec(m[3])![1];
      out.push(
        <a key={k} href={m[4]} target="_blank" rel="noreferrer">
          {label}
        </a>,
      );
    } else if (m[5])
      out.push(
        <a key={k} href={m[5]} target="_blank" rel="noreferrer">
          {m[5]}
        </a>,
      );
    else if (m[6]) out.push(<em key={k}>{m[6].slice(1, -1)}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function isTableSep(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/** "  - text", "3. text", "2)" (an empty item is allowed): indent, marker, text */
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*)$/;

interface ListItem {
  text: string;
  /** lists nested under this item */
  children: List[];
}

interface List {
  ordered: boolean;
  start: number;
  items: ListItem[];
}

function indentOf(s: string): number {
  return s.replace(/\t/g, '    ').length;
}

/**
 * A list starting at lines[i], with the lists nested in it: an item indented at least 2 columns
 * more than its list starts a nested list (Claude writes 2, 3 or 4 spaces). Blank lines inside a
 * list keep it going when the list continues after them.
 */
function parseList(lines: string[], i: number): { list: List; next: number } {
  const first = LIST_ITEM.exec(lines[i]!)!;
  const indent = indentOf(first[1]!);
  const ordered = /\d/.test(first[2]!);
  const list: List = { ordered, start: ordered ? Number.parseInt(first[2]!, 10) : 1, items: [] };
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      // a blank line: the list goes on if what follows still belongs to it
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trim()) j++;
      const after = lines[j];
      const m = after !== undefined ? LIST_ITEM.exec(after) : null;
      const continues = after !== undefined && ((m && indentOf(m[1]!) >= indent && (indentOf(m[1]!) >= indent + 2 || /\d/.test(m[2]!) === ordered)) || (!m && indentOf(/^[ \t]*/.exec(after)![0]) >= indent + 2 && list.items.length > 0));
      if (!continues) break;
      i = j;
      continue;
    }
    const m = LIST_ITEM.exec(line);
    if (m) {
      const at = indentOf(m[1]!);
      if (at < indent) break; // back to the parent list
      if (at >= indent + 2) {
        // deeper: a list nested in the last item
        const nested = parseList(lines, i);
        if (!list.items.length) list.items.push({ text: '', children: [] });
        list.items[list.items.length - 1]!.children.push(nested.list);
        i = nested.next;
        continue;
      }
      if (/\d/.test(m[2]!) !== ordered) break; // numbers turn into bullets (or back): a new list
      list.items.push({ text: m[3] ?? '', children: [] });
      i++;
      continue;
    }
    // an indented line without a marker continues the last item's text
    if (indentOf(/^[ \t]*/.exec(line)![0]) >= indent + 2 && list.items.length) {
      const last = list.items[list.items.length - 1]!;
      last.text = last.text ? `${last.text} ${line.trim()}` : line.trim();
      i++;
      continue;
    }
    break;
  }
  return { list, next: i };
}

function renderList(list: List, keyBase: string): ReactNode {
  const items = list.items.map((it, j) => (
    <li key={j}>
      {inline(it.text, `${keyBase}-${j}`)}
      {it.children.map((c, k) => renderList(c, `${keyBase}-${j}-${k}`))}
    </li>
  ));
  return list.ordered ? (
    <ol key={keyBase} start={list.start !== 1 ? list.start : undefined}>
      {items}
    </ol>
  ) : (
    <ul key={keyBase}>{items}</ul>
  );
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!)) code.push(lines[i++]!);
      i++;
      blocks.push(
        <pre key={key++}>
          <code>{code.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      blocks.push(level <= 2 ? <h4 key={key++}>{inline(h[2]!, `h${key}`)}</h4> : <h5 key={key++}>{inline(h[2]!, `h${key}`)}</h5>);
      i++;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) rows.push(cells(lines[i++]!));
      blocks.push(
        <table key={key++}>
          <thead>
            <tr>
              {head.map((c, j) => (
                <th key={j}>{inline(c, `th${key}-${j}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={ri}>
                {r.map((c, j) => (
                  <td key={j}>{inline(c, `td${key}-${ri}-${j}`)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const { list, next } = parseList(lines, i);
      blocks.push(renderList(list, `l${key++}`));
      i = next;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) q.push(lines[i++]!.replace(/^>\s?/, ''));
      blocks.push(<blockquote key={key++}>{inline(q.join(' '), `q${key}`)}</blockquote>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(```|#{1,6}\s|>\s?)/.test(lines[i]!) && !LIST_ITEM.test(lines[i]!)) para.push(lines[i++]!);
    blocks.push(
      <p key={key++}>
        {para.map((p, j) => (
          <Fragment key={j}>
            {j > 0 && <br />}
            {inline(p, `p${key}-${j}`)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className="md">{blocks}</div>;
}
