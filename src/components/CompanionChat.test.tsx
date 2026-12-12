// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CompanionChat } from "./CompanionChat";
import type { CompanionState, CompanionTool } from "../companionSession";

// The answer's markdown is not what these tests are about, and the real one
// drags a parser and a sanitizer in with it.
vi.mock("./Markdown", () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
}));

const { saveAttachment } = vi.hoisted(() => ({
  saveAttachment: vi.fn(async (name: string, _base64: string) => `/tmp/${name}`),
}));
vi.mock("../ipc", () => ({
  companionSaveAttachment: (name: string, base64: string) => saveAttachment(name, base64),
  jsLog: vi.fn(),
}));

const noop = () => {};

beforeEach(() => {
  saveAttachment.mockReset();
  saveAttachment.mockImplementation(async (name: string) => `/tmp/${name}`);
});

function state(tools: CompanionTool[], status: CompanionState["status"] = "working"): CompanionState {
  return {
    status,
    messages: [
      { id: "u1", who: "you", text: "explain this change to me" },
      { id: "a1", who: "ash", text: "", tools },
    ],
    error: null,
    cliName: "Claude Code",
    generation: 1,
  };
}

function mount(s: CompanionState, over: Partial<Parameters<typeof CompanionChat>[0]> = {}) {
  return render(
    <CompanionChat
      state={s}
      name="Ash"
      at={{ left: 0, top: 0, side: "right" }}
      width={352}
      height={380}
      expanded={false}
      onToggleExpand={noop}
      proposal={null}
      onAnswer={noop}
      onInstall={noop}
      onRetry={noop}
      onCancel={noop}
      onSend={noop}
      onClose={noop}
      {...over}
    />,
  );
}

const calls = (n: number): CompanionTool[] =>
  Array.from({ length: n }, (_, i) => ({
    name: i % 2 ? "Read" : "mcp__canopy__canopy_show_diff",
    detail: `/Users/shoaib/Documents/GitHub/canopy/src/file${i}.ts`,
  }));

describe("the tool trail", () => {
  it("is one row however many tools the turn ran", () => {
    // The bug it replaces: one chip per call, wrapped. A dozen calls — an
    // ordinary question — filled the whole 380px panel with
    // `mcp__canopy__canopy_…` and pushed the answer off the bottom.
    mount(state(calls(12)));
    expect(document.querySelectorAll(".companion-trail-row")).toHaveLength(1);
    expect(document.querySelectorAll(".companion-tool")).toHaveLength(0);
  });

  it("shows the call happening now, with a count of the ones before it", () => {
    mount(state(calls(12)));
    const row = document.querySelector(".companion-trail-row") as HTMLElement;
    // The last one is the live one — the trail updates in place rather than
    // growing downward.
    expect(row.querySelector(".companion-trail-name")?.textContent).toBe("Read");
    expect(row.querySelector(".companion-trail-count")?.textContent).toBe("+11");
  });

  it("says nothing about a count when there is only the one call", () => {
    mount(state(calls(1)));
    expect(document.querySelector(".companion-trail-count")).toBeNull();
  });

  it("keeps the whole list one click away", () => {
    // Collapsing is about the standing cost, not about hiding it: "which files
    // did it read" is a fair question, it is just not worth ten lines of panel
    // every turn.
    mount(state(calls(12)));
    const row = document.querySelector(".companion-trail-row") as HTMLElement;
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelectorAll(".companion-trail-all .companion-tool")).toHaveLength(12);
    fireEvent.click(row);
    expect(document.querySelector(".companion-trail-all")).toBeNull();
  });

  it("marks the trail live only while the turn is still running", () => {
    const live = mount(state(calls(3), "working"));
    expect(document.querySelector(".companion-trail-mark-live")).toBeTruthy();
    live.unmount();
    mount(state(calls(3), "ready"));
    expect(document.querySelector(".companion-trail-mark-live")).toBeNull();
    expect(document.querySelector(".companion-trail-mark")).toBeTruthy();
  });

  it("shortens the names and paths that made the row unreadable", () => {
    mount(state([{ name: "mcp__canopy__canopy_show_diff", detail: "/Users/shoaib/Documents/GitHub/canopy/src/agentSessions.ts" }]));
    const row = document.querySelector(".companion-trail-row") as HTMLElement;
    expect(row.querySelector(".companion-trail-name")?.textContent).toBe("canopy_show_diff");
    const detail = row.querySelector(".companion-trail-detail")?.textContent ?? "";
    expect(detail).toContain("agentSessions.ts");
    expect(detail).not.toContain("/Users/shoaib");
  });
});

describe("the expand control", () => {
  it("sits beside esc and asks the host to grow the panel", () => {
    const onToggleExpand = vi.fn();
    mount(state(calls(2)), { onToggleExpand });
    const grow = document.querySelector(".companion-grow") as HTMLElement;
    expect(grow.getAttribute("aria-label")).toBe("Expand the panel");
    fireEvent.click(grow);
    expect(onToggleExpand).toHaveBeenCalled();
  });

  it("offers the way back once it is expanded", () => {
    mount(state(calls(2)), { expanded: true, width: 620, height: 660 });
    const grow = document.querySelector(".companion-grow") as HTMLElement;
    expect(grow.getAttribute("aria-label")).toBe("Shrink the panel");
    expect(grow.getAttribute("aria-pressed")).toBe("true");
    // Still a panel: the host's size is what it draws at, and the dialog is
    // still the dialog.
    const panel = document.querySelector(".companion-panel") as HTMLElement;
    expect(panel.style.width).toBe("620px");
    expect(panel.getAttribute("role")).toBe("dialog");
  });
});

describe("the composer", () => {
  function typeInto(input: HTMLTextAreaElement, text: string) {
    fireEvent.change(input, { target: { value: input.value + text } });
    input.selectionStart = input.selectionEnd = input.value.length;
  }

  for (const chord of [
    { name: "Shift+Enter", init: { key: "Enter", shiftKey: true } },
    { name: "Option+Enter", init: { key: "Enter", altKey: true } },
  ]) {
    it(`${chord.name} writes a newline instead of sending`, () => {
      const onSend = vi.fn();
      mount(state([], "ready"), { onSend });
      const input = document.querySelector(".companion-input") as HTMLTextAreaElement;
      typeInto(input, "first line");
      fireEvent.keyDown(input, chord.init);
      typeInto(input, "second line");
      expect(onSend).not.toHaveBeenCalled();
      expect(input.value).toBe("first line\nsecond line");
    });
  }

  it("sends on a bare Enter and grows with what is typed", () => {
    const onSend = vi.fn();
    mount(state([], "ready"), { onSend });
    const input = document.querySelector(".companion-input") as HTMLTextAreaElement;
    typeInto(input, "one");
    expect(input.rows).toBe(1);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    typeInto(input, "two");
    expect(input.rows).toBe(2);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("one\ntwo", []);
  });

  it("offers a working Cancel control while a turn is running", () => {
    const onCancel = vi.fn();
    mount(state([], "working"), { onCancel });
    const button = document.querySelector(".companion-send") as HTMLButtonElement;
    expect(button.textContent).toBe("Cancel");
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(onCancel).toHaveBeenCalledOnce();
  });
});

describe("failed replies", () => {
  it("renders the error once", () => {
    const failed = state([], "ready");
    failed.messages[1] = {
      id: "a1",
      who: "ash",
      text: "Unsupported model.",
      failed: true,
    };
    mount(failed);
    expect(document.body.textContent?.match(/Unsupported model\./g)).toHaveLength(1);
    expect(document.querySelectorAll(".companion-failed")).toHaveLength(1);
  });
});

describe("attachments", () => {
  it("stages a selected file and sends its path with the message", async () => {
    const onSend = vi.fn();
    mount(state([], "ready"), { onSend });
    const picker = document.querySelector(".companion-file-input") as HTMLInputElement;
    fireEvent.change(picker, {
      target: { files: [new File(["pixels"], "screen.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(document.querySelector(".companion-file")?.textContent).toContain("screen.png"));
    fireEvent.click(document.querySelector(".companion-send") as HTMLElement);
    expect(onSend).toHaveBeenCalledWith("", [
      { name: "screen.png", path: "/tmp/screen.png", type: "image/png" },
    ]);
  });

  it("allows a pasted attachment to stand on its own", async () => {
    mount(state([], "ready"));
    const input = document.querySelector(".companion-input") as HTMLTextAreaElement;
    fireEvent.paste(input, {
      clipboardData: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] },
    });
    await waitFor(() => expect(document.querySelector(".companion-send")?.hasAttribute("disabled")).toBe(false));
  });

  it("shows a rejected file and still stages the rest of the batch", async () => {
    saveAttachment
      .mockRejectedValueOnce(new Error("attachments are limited to 25 MB each"))
      .mockResolvedValueOnce("/tmp/screen.png");
    mount(state([], "ready"));
    const picker = document.querySelector(".companion-file-input") as HTMLInputElement;
    fireEvent.change(picker, {
      target: {
        files: [
          new File(["movie"], "recording.mov", { type: "video/quicktime" }),
          new File(["pixels"], "screen.png", { type: "image/png" }),
        ],
      },
    });
    await waitFor(() => {
      expect(document.querySelector("[role=alert]")?.textContent).toContain("recording.mov");
      expect(document.querySelector(".companion-file")?.textContent).toContain("screen.png");
    });
    expect(saveAttachment).toHaveBeenCalledTimes(2);
  });

  it("ignores another paste while an attachment batch is still staging", async () => {
    let finish!: (path: string) => void;
    saveAttachment.mockImplementationOnce(
      () => new Promise<string>((resolve) => { finish = resolve; }),
    );
    mount(state([], "ready"));
    const input = document.querySelector(".companion-input") as HTMLTextAreaElement;
    fireEvent.paste(input, {
      clipboardData: { files: [new File(["a"], "a.png", { type: "image/png" })] },
    });
    fireEvent.paste(input, {
      clipboardData: { files: [new File(["b"], "b.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(saveAttachment).toHaveBeenCalledTimes(1));
    finish("/tmp/a.png");
    await waitFor(() => expect(document.querySelector(".companion-file")?.textContent).toContain("a.png"));
    expect(document.body.textContent).not.toContain("b.png");
  });
});

describe("an expired companion login", () => {
  const signedOut = (): CompanionState => ({
    ...state([], "failed"),
    cliName: "Claude Code",
    error: "Failed to authenticate: OAuth session expired and could not be refreshed",
  });

  it("offers Sign in, and shows what to run when no terminal can open", () => {
    const onSignIn = vi.fn(() => "Run `claude /login` in a terminal.");
    mount(signedOut(), { onSignIn });
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Claude Code" }));
    expect(onSignIn).toHaveBeenCalled();
    expect(screen.getByText("Run `claude /login` in a terminal.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("keeps only Retry for failures that aren't about the login", () => {
    mount({ ...signedOut(), error: "The companion's agent stopped." }, { onSignIn: () => null });
    expect(screen.queryByRole("button", { name: /Sign in/ })).toBeNull();
  });
});

describe("the model picker", () => {
  const models = {
    current: "default",
    choices: [
      { id: "default", label: "Default" },
      { id: "sonnet", label: "Sonnet 5.5" },
    ],
  };

  it("offers the agent's models and reports the one picked", () => {
    const onModel = vi.fn();
    mount({ ...state([], "ready"), models }, { onModel });
    const picker = screen.getByLabelText("Model") as HTMLSelectElement;
    expect(picker.value).toBe("default");
    fireEvent.change(picker, { target: { value: "sonnet" } });
    expect(onModel).toHaveBeenCalledWith("sonnet");
  });

  it("is locked mid-turn, and absent when the agent lists nothing", () => {
    const { unmount } = mount({ ...state([], "working"), models }, { onModel: noop });
    expect((screen.getByLabelText("Model") as HTMLSelectElement).disabled).toBe(true);
    unmount();
    mount(state([], "ready"), { onModel: noop });
    expect(screen.queryByLabelText("Model")).toBeNull();
  });
});
