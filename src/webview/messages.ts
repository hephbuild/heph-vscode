import { z } from "zod";

// What the extension and its pages say to each other, one section per page.
// Both sides import this file; pages take its types only (`import type`), so
// that zod stays out of them.

// What every page gets: the state the extension last sent, and `send`.
export interface PageProps<State, Message> {
  data: State;
  send: (message: Message) => void;
}

// picker

export interface PickerRow {
  addr: string;
  title?: string;
  // Drawn faded.
  internal: boolean;
  // Where it comes from, in short and in full, on the first of the
  // neighbours that share it.
  source?: { label: string; full: string };
}

export interface PickerPage {
  title: string;
  // In the search box while it is empty.
  placeholder: string;
  busy: boolean;
  // The search `rows` answers.
  query: string;
  rows: PickerRow[];
  // How many more match.
  hidden: number;
}

// `query` is what the search box held at the time.
export const PickerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("query"), query: z.string() }),
  // `addr` is the selected row's, if there was one.
  z.object({ type: z.literal("pick"), query: z.string(), addr: z.string().optional(), inspect: z.boolean() }),
  z.object({ type: z.literal("close") }),
]);
export type PickerMessage = z.infer<typeof PickerMessage>;
