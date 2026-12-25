import { Fragment } from "preact";
import { parts } from "../text";
import css from "./Marked.module.css";

// Text with what a search matched marked.
export function Marked({ text, query }: { text: string; query: string }) {
  return (
    <>
      {parts(text, query).map((part, i) => (
        <Fragment key={i}>
          {part.marked ? <mark class={css.mark}>{part.text}</mark> : part.text}
          {part.breaks && <wbr />}
        </Fragment>
      ))}
    </>
  );
}
