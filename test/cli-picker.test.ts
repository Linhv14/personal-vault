import { describe, expect, it } from "vitest";
import {
  choose,
  startPicker,
  stepPicker,
  visibleOptions,
  type Key,
  type PickerState,
} from "../cli/agent/picker.js";

function press(state: PickerState, ...keys: Key[]) {
  let current = state;
  for (const key of keys) {
    const next = stepPicker(current, key);
    if (!("state" in next)) {
      return next;
    }
    current = next.state;
  }
  return { state: current };
}

const letters = (text: string): Key[] => [...text].map((char) => ({ name: char, sequence: char }));
const short = startPicker(["Development", "Staging", "Production"]);
const long = startPicker(Array.from({ length: 12 }, (_, index) => `project-${index}`));

describe("CLI picker", () => {
  it("moves with arrows and j/k, wrapping at both ends", () => {
    expect(press(short, { name: "down" })).toEqual({ state: { ...short, cursor: 1 } });
    expect(press(short, { name: "up" })).toEqual({ state: { ...short, cursor: 2 } });
    expect(press(short, { name: "j" }, { name: "j" }, { name: "k" })).toEqual({
      state: { ...short, cursor: 1 },
    });
    expect(press(short, { name: "n", ctrl: true })).toEqual({ state: { ...short, cursor: 1 } });
  });

  it("chooses the highlighted option on Enter", () => {
    expect(press(short, { name: "down" }, { name: "return" })).toEqual({ chosen: 1 });
  });

  it("cancels on Esc and Ctrl-C", () => {
    expect(press(short, { name: "escape" })).toEqual({ cancelled: true });
    expect(press(long, { name: "c", ctrl: true })).toEqual({ cancelled: true });
  });

  it("ignores letters in a short list", () => {
    expect(press(short, ...letters("stag"))).toEqual({ state: short });
  });

  it("filters a long list as you type and chooses among the matches", () => {
    const typed = press(long, ...letters("T-1"));
    expect("state" in typed && visibleOptions(typed.state)).toEqual([1, 10, 11]);
    expect(press(long, ...letters("t-1"), { name: "down" }, { name: "return" })).toEqual({
      chosen: 10,
    });
  });

  it("treats j and k as filter text in a long list, and Backspace widens it again", () => {
    const typed = press(long, ...letters("j"));
    expect("state" in typed && typed.state.filter).toBe("j");
    const widened = press(long, ...letters("t-11"), { name: "backspace" });
    expect("state" in widened && visibleOptions(widened.state)).toEqual([1, 10, 11]);
  });

  it("names the flag and every option when there is no terminal", async () => {
    await expect(choose("Team", ["Core  [core]", "Ops  [ops]"], "--team")).rejects.toThrow(
      /--team <ref>\n {2}Core {2}\[core\]\n {2}Ops {2}\[ops\]$/,
    );
  });

  it("does nothing on Enter when no option matches", () => {
    const empty = press(long, ...letters("zzz"), { name: "return" });
    expect("state" in empty && visibleOptions(empty.state)).toEqual([]);
  });
});
