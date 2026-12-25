import { render } from "preact";
import type { ComponentType } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { PageProps } from "./messages";
import "./theme.css";

type Page = ComponentType<PageProps<unknown, unknown>>;

// Every `pages/<name>.tsx` is a page, its default export.
const pages = import.meta.glob<Page>("./pages/*.tsx", { eager: true, import: "default" });

const vscode = acquireVsCodeApi();
const send = (message: unknown) => vscode.postMessage(message);

// Connects a page to the extension: gives it the last state sent, and a way to
// answer.
function Shell({ page: Page }: { page: Page }) {
  const [state, setState] = useState<{ data: unknown }>();
  useEffect(() => {
    const receive = (e: MessageEvent) => setState({ data: e.data });
    window.addEventListener("message", receive);
    send({ type: "ready" });
    return () => window.removeEventListener("message", receive);
  }, []);
  return state ? <Page data={state.data} send={send} /> : null;
}

const name = document.body.dataset.page;
const page = pages[`./pages/${name}.tsx`];
if (!page) {
  throw new Error(`no page ${name}`);
}
render(<Shell page={page} />, document.body);
