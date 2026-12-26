type Part = { kind: "keep" | "add" | "remove"; text: string };
const tokens = (text: string) => text.match(/[\p{L}\p{N}\p{M}]+|\s+|./gu) ?? [];

// Trim unchanged runs before computing a word-level LCS. Bound quadratic
// work on large pasted texts by treating the remaining middle as one edit.
export function diffVersions(before: string, after: string) {
  const a = tokens(before);
  const b = tokens(after);
  let start = 0, m = a.length, n = b.length;
  while (start < m && start < n && a[start] === b[start]) start++;
  while (m > start && n > start && a[m - 1] === b[n - 1]) {
    m--;
    n--;
  }
  const parts: Part[] = [];
  const push = (kind: Part["kind"], text: string) => {
    if (!text) return;
    const last = parts.at(-1);
    if (last?.kind === kind) last.text += text;
    else parts.push({ kind, text });
  };
  push("keep", a.slice(0, start).join(""));
  const rows = m - start + 1;
  const width = n - start + 1;
  if (rows * width > 250_000) {
    push("remove", a.slice(start, m).join(""));
    push("add", b.slice(start, n).join(""));
  } else {
    const table = new Uint32Array(rows * width);
    const cell = (i: number, j: number) => (i - start) * width + (j - start);
    for (let i = m - 1; i >= start; i--) {
      for (let j = n - 1; j >= start; j--) {
        table[cell(i, j)] = a[i] === b[j]
          ? 1 + table[cell(i + 1, j + 1)]
          : Math.max(table[cell(i + 1, j)], table[cell(i, j + 1)]);
      }
    }
    let i = start, j = start;
    while (i < m || j < n) {
      if (i < m && j < n && a[i] === b[j]) {
        push("keep", a[i++]);
        j++;
      } else if (j === n || (i < m && table[cell(i + 1, j)] >= table[cell(i, j + 1)])) {
        push("remove", a[i++]);
      } else push("add", b[j++]);
    }
  }
  push("keep", a.slice(m).join(""));
  return parts;
}

export function VersionDiff({ before, after }: { before: string; after: string }) {
  return (
    <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]" dir="auto">
      {diffVersions(before, after).map(({ kind, text }, index) => {
        if (kind === "remove") return <del key={index} className="bg-red-400/25">{text}</del>;
        if (kind === "add") return <ins key={index} className="bg-green-400/25">{text}</ins>;
        return text;
      })}
    </p>
  );
}
