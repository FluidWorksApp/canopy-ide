import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ForeignSession } from "../environments/allProjects";

vi.mock("./Term", () => ({
  Term: (props: { attachId?: number; machine?: string; killAttachedOnClose?: boolean }) => (
    <div data-testid="term" data-attach={props.attachId} data-machine={props.machine} data-kill={String(props.killAttachedOnClose)} />
  ),
}));
const { AllWorkspacesView } = await import("./AllWorkspacesView");

const session = (id: number, title: string, env = "local", machineName = "This Mac"): ForeignSession => ({
  env,
  machineName,
  session: { id, cwd: "/u/x", title },
});
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

it("names the machine this window is on instead of calling it \"this machine\"", () => {
  render(<AllWorkspacesView here="build-box" name="Side" machines={["This Mac"]} sessions={[]} visible reconnect={async () => ({ kind: "failed", reason: "" })} />);
  expect(screen.getByText(/this window is on/).textContent).toBe("On This Mac · this window is on build-box, so only its terminals show");
});

describe("AllWorkspacesView", () => {
  it("attaches each live terminal from its machine, never starting one here", async () => {
    const reconnect = vi.fn(async (_env: string, id: number) => ({ kind: "attached" as const, alias: 1000 + id, machineName: "x" }));
    render(<AllWorkspacesView here="box" name="Side" machines={["This Mac"]} sessions={[session(1, "agent one"), session(2, "agent two", "remote:w", "w")]} visible reconnect={reconnect} />);
    await flush();
    expect(reconnect).toHaveBeenCalledWith("local", 1);
    expect(reconnect).toHaveBeenCalledWith("remote:w", 2);
    const terms = screen.getAllByTestId("term");
    expect(terms.map((t) => t.dataset.attach)).toEqual(["1001", "1002"]);
    expect(terms.map((t) => t.dataset.machine)).toEqual(["local", "remote:w"]);
    expect(terms.every((t) => t.dataset.kill === "false")).toBe(true);
    expect(screen.getByText("agent two").parentElement?.textContent).toContain("w");
  });

  it("does not bring back a tab the person closed, and drops one whose session ended", async () => {
    const reconnect = vi.fn(async (_env: string, id: number) => ({ kind: "attached" as const, alias: id, machineName: "x" }));
    const { rerender } = render(<AllWorkspacesView here="box" name="P" machines={["m"]} sessions={[session(1, "one"), session(2, "two")]} visible reconnect={reconnect} />);
    await flush();
    fireEvent.click(screen.getByLabelText("Close one"));
    rerender(<AllWorkspacesView here="box" name="P" machines={["m"]} sessions={[session(1, "one"), session(2, "two")]} visible reconnect={reconnect} />);
    await flush();
    expect(screen.queryByText("one")).toBeNull();
    expect(reconnect).toHaveBeenCalledTimes(2);
    rerender(<AllWorkspacesView here="box" name="P" machines={["m"]} sessions={[]} visible reconnect={reconnect} />);
    await flush();
    expect(screen.queryByTestId("term")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Nothing is running in this project.");
  });

  it("says why it could not attach, and offers waking a project asleep here", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onWake = vi.fn();
    render(
      <AllWorkspacesView
        name="Sleeper"
        here="This Mac"
        machines={["w"]}
        sessions={[session(3, "three")]}
        visible
        onWake={onWake}
        reconnect={async () => ({ kind: "failed", reason: "Could not connect: timed out" })}
      />,
    );
    await flush();
    expect(screen.getByRole("status").textContent).toContain("timed out");
    expect(screen.getByText(/Asleep on/).textContent).toBe("Asleep on This Mac · running on w");
    fireEvent.click(screen.getByText("Wake here"));
    expect(onWake).toHaveBeenCalled();
  });

  it("waits until it is shown before attaching", async () => {
    const reconnect = vi.fn(async () => ({ kind: "attached" as const, alias: 9, machineName: "x" }));
    render(<AllWorkspacesView here="box" name="P" machines={["m"]} sessions={[session(1, "one")]} visible={false} reconnect={reconnect} />);
    await flush();
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("remembers the selected terminal tab across remounts and out-of-order reattaches", async () => {
    sessionStorage.clear();
    const fastReconnect = vi.fn(async (_env: string, id: number) => ({ kind: "attached" as const, alias: id, machineName: "m" }));
    const { unmount } = render(
      <AllWorkspacesView
        projectKey="visit:proj-a"
        here="box"
        name="Proj A"
        machines={["m"]}
        sessions={[session(1, "tab one"), session(2, "tab two")]}
        visible
        reconnect={fastReconnect}
      />,
    );
    await flush();
    fireEvent.click(screen.getByText("tab two"));
    expect(screen.getByRole("tab", { name: /tab two/ }).getAttribute("aria-selected")).toBe("true");
    unmount();

    // Remount where tab one attaches first and tab two attaches second: tab two still wins.
    let resolveTwo!: (v: { kind: "attached"; alias: number; machineName: string }) => void;
    const staggered = vi.fn((_env: string, id: number) =>
      id === 1
        ? Promise.resolve({ kind: "attached" as const, alias: 1, machineName: "m" })
        : new Promise<{ kind: "attached"; alias: number; machineName: string }>((r) => { resolveTwo = r; }),
    );
    render(
      <AllWorkspacesView
        projectKey="visit:proj-a"
        here="box"
        name="Proj A"
        machines={["m"]}
        sessions={[session(1, "tab one"), session(2, "tab two")]}
        visible
        reconnect={staggered}
      />,
    );
    await flush();
    await act(async () => {
      resolveTwo({ kind: "attached", alias: 2, machineName: "m" });
      await Promise.resolve();
    });
    expect(screen.getByRole("tab", { name: /tab two/ }).getAttribute("aria-selected")).toBe("true");
  });
});
