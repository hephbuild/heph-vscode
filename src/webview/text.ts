export interface Part {
  text: string;
  marked: boolean;
  // Whether a line may end after it.
  breaks: boolean;
}

// `text` in parts: what the terms of `query` match, and after which
// punctuation a long address may go on in the next line.
export function parts(text: string, query: string): Part[] {
  const marked: boolean[] = new Array(text.length).fill(false);
  const lower = text.toLowerCase();
  // Lowercasing can change a text's length (`İ`): then no marks, rather than
  // misplaced ones.
  if (lower.length === text.length) {
    for (const term of query.toLowerCase().split(/[\s/:]+/).filter(Boolean)) {
      for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + 1)) {
        marked.fill(true, at, at + term.length);
      }
    }
  }
  const breaksAfter = (i: number) => /^[/:_@,=-][^/:_@,=-]$/.test(text.slice(i, i + 2));
  const out: Part[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (i + 1 === text.length || marked[i] !== marked[i + 1] || breaksAfter(i)) {
      out.push({ text: text.slice(from, i + 1), marked: marked[i], breaks: breaksAfter(i) });
      from = i + 1;
    }
  }
  return out;
}
