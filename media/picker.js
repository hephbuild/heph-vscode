// @ts-check
// The page of the target picker (src/v1/pickerview.ts): sends what is typed
// and chosen, draws the rows it is sent.
(() => {
  // @ts-expect-error: a global of VS Code's webviews.
  const vscode = acquireVsCodeApi();
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const input = /** @type {HTMLInputElement} */ ($("query"));
  const template = /** @type {HTMLTemplateElement} */ ($("row"));
  const list = $("list");
  const inspectKeys = navigator.platform.startsWith("Mac") ? "⌘↵" : "Ctrl+Enter";

  /** @type {{ addr: string }[]} */
  let rows = [];
  let selected = -1;
  // The query `rows` answers.
  let query = "";

  // `text` with the terms of the query marked, and places to break a line
  // after punctuation.
  function fill(/** @type {Element} */ el, /** @type {string} */ text, /** @type {string[]} */ terms) {
    const lower = text.toLowerCase();
    // Lowercasing can change a text's length (`İ`): no marks rather than
    // misplaced ones.
    const marked = new Array(text.length).fill(false);
    for (const term of lower.length === text.length ? terms : []) {
      for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + 1)) {
        marked.fill(true, at, at + term.length);
      }
    }
    for (let from = 0, to; from < text.length; from = to) {
      for (to = from + 1; to < text.length && marked[to] === marked[from]; ) {
        to++;
      }
      const run = marked[from] ? document.createElement("mark") : document.createElement("span");
      for (const piece of text.slice(from, to).split(/(?<=[/:_@,=-])(?![/:_@,=-])/)) {
        run.append(piece, document.createElement("wbr"));
      }
      // A word goes on after a mark that ends inside it.
      if (/[^/:_@,=-]$/.test(text.slice(from, to))) {
        run.lastChild?.remove();
      }
      el.append(run);
    }
  }

  function select(/** @type {number} */ index) {
    list.children[selected]?.setAttribute("aria-selected", "false");
    selected = index;
    const row = list.children[selected];
    if (!row) {
      input.removeAttribute("aria-activedescendant");
      return;
    }
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", row.id);
    // Not under the header, which stays at the top.
    const { top, bottom } = row.getBoundingClientRect();
    const header = /** @type {HTMLElement} */ (document.querySelector("header")).offsetHeight;
    if (top < header) {
      window.scrollBy(0, top - header);
    } else if (bottom > window.innerHeight) {
      window.scrollBy(0, bottom - window.innerHeight);
    }
  }

  function pick(/** @type {number} */ index, /** @type {boolean} */ inspect) {
    vscode.postMessage({ type: "pick", query: input.value, addr: rows[index]?.addr, inspect });
  }

  window.addEventListener("message", ({ data }) => {
    $("title").textContent = data.title;
    input.placeholder = data.placeholder;
    $("busy").hidden = !data.busy;
    const terms = data.query.toLowerCase().split(/[\s/:]+/).filter(Boolean);
    const elements = data.rows.map((/** @type {any} */ row, /** @type {number} */ i) => {
      const el = /** @type {HTMLElement} */ (
        /** @type {DocumentFragment} */ (template.content.cloneNode(true)).firstElementChild
      );
      const part = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (el.querySelector(selector));
      el.id = `row-${i}`;
      el.classList.toggle("internal", row.internal);
      el.setAttribute("aria-selected", "false");
      fill(part(".title"), row.title ?? "", terms);
      fill(part(".addr"), row.addr, terms);
      part(".source").textContent = row.source?.label ?? "";
      part(".source").title = row.source?.full ?? "";
      part("button").title = `Inspect target (${inspectKeys})`;
      el.addEventListener("click", (e) => pick(i, part("button").contains(/** @type {Node} */ (e.target))));
      return el;
    });
    // The same search again is a list that got its titles: the selection stays.
    const kept = data.query === query ? rows[selected]?.addr : undefined;
    const again = kept === undefined ? -1 : data.rows.findIndex((/** @type {any} */ r) => r.addr === kept);
    query = data.query;
    rows = data.rows;
    list.replaceChildren(...elements);
    if (again < 0) {
      window.scrollTo(0, 0);
    }
    select(again < 0 ? (rows.length ? 0 : -1) : again);
    $("note").textContent = data.hidden
      ? `${data.hidden} more: type to narrow the search`
      : !data.busy && !rows.length
        ? query.trim()
          ? "No matching targets"
          : data.placeholder
        : "";
  });

  input.addEventListener("input", () => vscode.postMessage({ type: "query", query: input.value }));

  window.addEventListener("keydown", (e) => {
    // Enter and Escape can belong to an input method.
    if (e.isComposing) {
      return;
    }
    const last = rows.length - 1;
    const page = 10;
    if (e.key === "Escape") {
      vscode.postMessage({ type: "close" });
    } else if (e.key === "Enter") {
      pick(selected, e.metaKey || e.ctrlKey);
    } else if (e.key === "ArrowDown") {
      select(selected >= last ? Math.min(0, last) : selected + 1);
    } else if (e.key === "ArrowUp") {
      select(selected <= 0 ? last : selected - 1);
    } else if (e.key === "PageDown") {
      select(Math.min(last, selected + page));
    } else if (e.key === "PageUp") {
      select(Math.max(Math.min(0, last), selected - page));
    } else {
      return;
    }
    e.preventDefault();
  });

  window.addEventListener("focus", () => input.focus());
  input.focus();
  vscode.postMessage({ type: "ready" });
})();
