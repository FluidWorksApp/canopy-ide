// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { ProjectList, ProjectListContext, type ProjectListData } from "./ProjectList";
import type { Project } from "../projects";

const project = (id: string, name: string): Project => ({ id, name, components: [] });

const data = (over: Partial<ProjectListData> = {}): ProjectListData => ({
  projects: [project("a", "eagle"), project("b", "reprodutor")],
  openIds: ["a"],
  activeId: "a",
  hibernated: {},
  icons: {},
  pendingCount: (p) => (p.id === "b" ? 2 : 0),
  onOpen: vi.fn(),
  onEdit: vi.fn(),
  onNew: vi.fn(),
  ...over,
});

describe("ProjectList", () => {
  it("lists every registered project, marks the current one and switches on click", () => {
    const value = data();
    const { getByText } = render(
      <ProjectListContext.Provider value={value}>
        <ProjectList />
      </ProjectListContext.Provider>,
    );
    const eagle = getByText("eagle").closest("button")!;
    const other = getByText("reprodutor").closest("button")!;
    expect(eagle.getAttribute("aria-current")).toBe("true");
    expect(other.getAttribute("aria-current")).toBeNull();
    expect(other.textContent).toContain("2");
    fireEvent.click(other);
    expect(value.onOpen).toHaveBeenCalledWith("b");
  });
});
