import { emitKeypressEvents } from "node:readline";
import { AgentError } from "./session.js";

export const FILTER_ABOVE = 10;
const WINDOW = 10;

export interface PickerState {
  options: string[];
  filter: string;
  cursor: number;
}

export interface Key {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
}

export type PickerStep = { state: PickerState } | { chosen: number } | { cancelled: true };

export function startPicker(options: string[]): PickerState {
  return { options, filter: "", cursor: 0 };
}

export function filters(state: PickerState): boolean {
  return state.options.length > FILTER_ABOVE;
}

export function visibleOptions(state: PickerState): number[] {
  const wanted = state.filter.toLowerCase();
  return state.options.flatMap((option, index) =>
    option.toLowerCase().includes(wanted) ? [index] : [],
  );
}

function move(state: PickerState, by: number): PickerStep {
  const count = visibleOptions(state).length;
  if (count === 0) {
    return { state };
  }
  return { state: { ...state, cursor: (state.cursor + by + count) % count } };
}

export function stepPicker(state: PickerState, key: Key): PickerStep {
  const letterMoves = !filters(state);
  if (key.name === "escape" || (key.ctrl && key.name === "c")) {
    return { cancelled: true };
  }
  if (key.name === "up" || (key.ctrl && key.name === "p") || (letterMoves && key.name === "k")) {
    return move(state, -1);
  }
  if (key.name === "down" || (key.ctrl && key.name === "n") || (letterMoves && key.name === "j")) {
    return move(state, 1);
  }
  if (key.name === "return" || key.name === "enter") {
    const chosen = visibleOptions(state)[state.cursor];
    return chosen === undefined ? { state } : { chosen };
  }
  if (!filters(state)) {
    return { state };
  }
  if (key.name === "backspace") {
    return { state: { ...state, filter: state.filter.slice(0, -1), cursor: 0 } };
  }
  const typed = key.sequence ?? "";
  if (!key.ctrl && !key.meta && [...typed].length === 1 && typed >= " " && typed !== "\u007f") {
    return { state: { ...state, filter: state.filter + typed, cursor: 0 } };
  }
  return { state };
}

function fit(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
}

function render(title: string, state: PickerState, width: number): string[] {
  const shown = visibleOptions(state);
  const hint = filters(state)
    ? `type to filter${state.filter ? ` [${state.filter}]` : ""}, ↑/↓ move, Enter choose, Esc cancel`
    : "↑/↓ or j/k move, Enter choose, Esc cancel";
  const start = Math.min(
    Math.max(0, state.cursor - Math.floor(WINDOW / 2)),
    Math.max(0, shown.length - WINDOW),
  );
  const rows = shown.slice(start, start + WINDOW).map((index, offset) => {
    const label = fit(state.options[index]!, width - 2);
    return start + offset === state.cursor ? `\x1b[36m> ${label}\x1b[0m` : `  ${label}`;
  });
  if (shown.length === 0) {
    rows.push("  (no match)");
  }
  return [`${title}  \x1b[2m${fit(hint, width - title.length - 2)}\x1b[0m`, ...rows];
}

export async function choose(title: string, options: string[], flag: string): Promise<number> {
  const output = process.stderr;
  if (options.length === 1) {
    output.write(`${title}: ${options[0]}\n`);
    return 0;
  }
  const input = process.stdin;
  if (!input.isTTY) {
    throw new AgentError(
      `${title}: ${options.length} to choose from and no terminal to ask in; pass ${flag} <ref>\n${options.map((option) => `  ${option}`).join("\n")}`,
    );
  }
  let state = startPicker(options);
  let drawn = 0;
  const draw = () => {
    const lines = render(title, state, Math.max(20, (output.columns || 80) - 1));
    output.write(`${drawn ? `\x1b[${drawn}A\r` : ""}\x1b[J${lines.join("\n")}\n`);
    drawn = lines.length;
  };
  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  output.write("\x1b[?25l");
  draw();
  return new Promise((resolve, reject) => {
    const finish = (chosen: number | null) => {
      input.off("keypress", onKey);
      input.setRawMode(false);
      input.pause();
      output.write(`\x1b[${drawn}A\r\x1b[J\x1b[?25h`);
      if (chosen === null) {
        output.write(`${title}: cancelled\n`);
        reject(new AgentError("Cancelled"));
      } else {
        output.write(`${title}: ${options[chosen]}\n`);
        resolve(chosen);
      }
    };
    const onKey = (text: string | undefined, key: Key | undefined) => {
      const next = stepPicker(state, key ?? { sequence: text });
      if ("cancelled" in next) {
        finish(null);
      } else if ("chosen" in next) {
        finish(next.chosen);
      } else {
        state = next.state;
        draw();
      }
    };
    input.on("keypress", onKey);
  });
}
