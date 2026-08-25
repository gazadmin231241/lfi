import * as readline from "node:readline";

export interface MenuOption<T> {
  value: T;
  label: string;
  hint?: string | undefined;
}

export interface MenuState<T> {
  title: string;
  options: readonly MenuOption<T>[];
  cursor: number;
}

export interface MenuKeyInput {
  name?: string | undefined;
  sequence?: string | undefined;
  ctrl?: boolean | undefined;
}

export type MenuKeyResult<T> =
  | { type: "continue"; state: MenuState<T> }
  | { type: "done"; value: T }
  | { type: "cancel" };

export const createMenuState = <T>(
  title: string,
  options: readonly MenuOption<T>[],
  initialCursor = 0,
): MenuState<T> => ({
  title,
  options,
  cursor: Math.min(Math.max(initialCursor, 0), Math.max(options.length - 1, 0)),
});

export const handleMenuKey = <T>(
  state: MenuState<T>,
  key: MenuKeyInput,
): MenuKeyResult<T> => {
  const lastIndex = state.options.length - 1;
  if (key.name === "up" || (key.sequence === "k" && !key.ctrl)) {
    return {
      type: "continue",
      state: { ...state, cursor: state.cursor > 0 ? state.cursor - 1 : lastIndex },
    };
  }
  if (key.name === "down" || (key.sequence === "j" && !key.ctrl)) {
    return {
      type: "continue",
      state: { ...state, cursor: state.cursor < lastIndex ? state.cursor + 1 : 0 },
    };
  }
  if (key.name === "return" || key.name === "enter") {
    const option = state.options[state.cursor];
    return option ? { type: "done", value: option.value } : { type: "continue", state };
  }
  if (key.name === "escape" || (key.ctrl && key.name === "c")) {
    return { type: "cancel" };
  }
  const digit = Number(key.sequence);
  if (key.sequence && /^[1-9]$/u.test(key.sequence) && digit <= state.options.length) {
    const option = state.options[digit - 1];
    if (option) return { type: "done", value: option.value };
  }
  return { type: "continue", state };
};

export const renderMenu = <T>(state: MenuState<T>): string => {
  const lines = [state.title, ""];
  state.options.forEach((option, index) => {
    const prefix = state.cursor === index ? "> " : "  ";
    const hint = option.hint ? `  ${option.hint}` : "";
    lines.push(`${prefix}${option.label}${hint}`);
  });
  return lines.join("\n");
};

export interface RunMenuOptions<T> {
  title: string;
  options: readonly MenuOption<T>[];
  initialCursor?: number | undefined;
  input?: NodeJS.ReadStream | undefined;
  output?: NodeJS.WriteStream | undefined;
}

export const runArrowMenu = async <T>(
  options: RunMenuOptions<T>,
): Promise<T | null> => {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let state = createMenuState(
    options.title,
    options.options,
    options.initialCursor ?? 0,
  );
  let previousLineCount = 0;

  return new Promise<T | null>((resolve) => {
    const render = (current: MenuState<T>) => {
      const text = renderMenu(current);
      if (previousLineCount > 0) {
        output.write(`\x1b[${previousLineCount}A\x1b[0J`);
      }
      output.write(`${text}\n`);
      previousLineCount = text.split("\n").length;
    };

    const cleanup = () => {
      if (input.isTTY && typeof input.setRawMode === "function") {
        input.setRawMode(false);
      }
      input.removeListener("keypress", onKeypress);
      // `pause()` alone already lets the process exit once the menu is the only
      // thing holding stdin. `unref()` would go further and detach the handle
      // for good, so a later readline prompt (`lfi init` asks for log retention
      // right after this menu) prints its question and then the event loop
      // drains, killing the process mid-prompt.
      if (typeof input.pause === "function") {
        input.pause();
      }
      output.write("\x1b[?25h");
      if (previousLineCount > 0) {
        output.write(`\x1b[${previousLineCount}A\x1b[0J`);
      }
    };

    function onKeypress(_ch: string | undefined, key: readline.Key) {
      const result = handleMenuKey(state, {
        name: key.name,
        sequence: key.sequence,
        ctrl: key.ctrl,
      });
      if (result.type === "continue") {
        state = result.state;
        render(state);
        return;
      }
      cleanup();
      resolve(result.type === "done" ? result.value : null);
    }

    readline.emitKeypressEvents(input);
    if (input.isTTY && typeof input.setRawMode === "function") {
      input.setRawMode(true);
    }
    if (typeof input.ref === "function") {
      input.ref();
    }
    input.resume();
    output.write("\x1b[?25l");
    input.on("keypress", onKeypress);
    render(state);
  });
};
