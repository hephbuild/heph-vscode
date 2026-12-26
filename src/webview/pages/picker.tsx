import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { InfoIcon } from "../components/InfoIcon";
import { Marked } from "../components/Marked";
import type { PageProps, PickerMessage, PickerPage, PickerRow } from "../messages";
import css from "./picker.module.css";

const PAGE = 10;
const INSPECT_KEYS = navigator.platform.startsWith("Mac") ? "⌘↵" : "Ctrl+Enter";

// The target picker. The extension searches; this draws the rows it sends and
// handles the keys.
export default function Picker({ data, send }: PageProps<PickerPage, PickerMessage>) {
  const { rows } = data;
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  // The row moved to, for as long as the search stays the same: the list may
  // come again, with titles.
  const [moved, setMoved] = useState<{ query: string; addr: string }>();

  const last = rows.length - 1;
  const first = Math.min(0, last);
  const kept = moved?.query === data.query ? rows.findIndex((r) => r.addr === moved.addr) : -1;
  const selected = kept < 0 ? first : kept;

  const move = (to: number) => rows[to] && setMoved({ query: data.query, addr: rows[to].addr });
  const pick = (index: number, inspect: boolean) => send({ type: "pick", query, addr: rows[index]?.addr, inspect });

  const onKeyDown = (e: KeyboardEvent) => {
    // Enter and Escape can belong to an input method.
    if (e.isComposing) {
      return;
    }
    switch (e.key) {
      case "Escape":
        send({ type: "close" });
        break;
      case "Enter":
        pick(selected, e.metaKey || e.ctrlKey);
        break;
      case "ArrowDown":
        move(selected >= last ? first : selected + 1);
        break;
      case "ArrowUp":
        move(selected <= 0 ? last : selected - 1);
        break;
      case "PageDown":
        move(Math.min(last, selected + PAGE));
        break;
      case "PageUp":
        move(Math.max(first, selected - PAGE));
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // The window's keys, so that they work wherever a click put the focus.
  useLayoutEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    const focus = () => input.current?.focus();
    focus();
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);

  // A new search starts at the top.
  useLayoutEffect(() => {
    list.current?.children[selected]?.scrollIntoView({ block: "nearest" });
  }, [data.query, selected]);

  return (
    <main class={css.picker}>
      <h1 id="title">{data.title}</h1>
      <input
        ref={input}
        value={query}
        onInput={(e) => {
          setQuery(e.currentTarget.value);
          send({ type: "query", query: e.currentTarget.value });
        }}
        placeholder={data.placeholder}
        type="text"
        role="combobox"
        aria-expanded
        aria-controls="list"
        aria-labelledby="title"
        aria-activedescendant={selected < 0 ? undefined : `row-${selected}`}
        autocomplete="off"
        spellcheck={false}
      />
      <div class={`${css.progress} ${data.busy ? css.busy : ""}`} />
      <div class={css.scroll}>
        <div ref={list} id="list" role="listbox" aria-labelledby="title">
          {rows.map((row, i) => (
            <Row
              key={row.addr}
              id={`row-${i}`}
              row={row}
              query={data.query}
              selected={i === selected}
              onPick={(inspect) => pick(i, inspect)}
            />
          ))}
        </div>
        <p role="status">{note(data)}</p>
      </div>
    </main>
  );
}

interface RowProps {
  id: string;
  row: PickerRow;
  query: string;
  selected: boolean;
  onPick: (inspect: boolean) => void;
}

// The address leads every row, with or without a doc, so that a list of both
// reads as one column of addresses.
function Row({ id, row, query, selected, onPick }: RowProps) {
  // Where the target's name starts, after its package.
  const name = row.addr.indexOf(":") + 1;
  return (
    <div
      id={id}
      class={`${css.row} ${row.internal ? css.internal : ""}`}
      role="option"
      aria-selected={selected}
      onClick={() => onPick(false)}
    >
      <div class={css.text}>
        <div>
          <span class={css.package}>
            <Marked text={row.addr.slice(0, name)} query={query} />
          </span>
          <wbr />
          <Marked text={row.addr.slice(name)} query={query} />
        </div>
        {row.title && (
          <div class={css.title}>
            <Marked text={row.title} query={query} />
          </div>
        )}
      </div>
      {row.source && (
        <span class={css.source} title={row.source.full}>
          {row.source.label}
        </span>
      )}
      <button
        tabIndex={-1}
        title={`Inspect target (${INSPECT_KEYS})`}
        aria-label="Inspect target"
        onClick={(e) => {
          e.stopPropagation();
          onPick(true);
        }}
      >
        <InfoIcon />
      </button>
    </div>
  );
}

// What there is to say below the rows.
function note({ hidden, busy, rows, query, placeholder }: PickerPage): string {
  if (hidden) {
    return `${hidden} more: type to narrow the search`;
  }
  if (busy || rows.length) {
    return "";
  }
  return query.trim() ? "No matching targets" : placeholder;
}
