import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Project } from "../projects";
import { TitleBar } from "./TitleBar";

const project = (id: string, name: string, build = false): Project => ({
  id,
  name,
  components: [],
  vibe: build ? { version: 1, enabled: true } : undefined,
});

const renderTitleBar = (active: Project, projects: Project[], collabActive = true) => {
  const onOpenProject = vi.fn();
  const onSelectProject = vi.fn();
  const { unmount } = render(
    <TitleBar
      projects={projects}
      openProjects={[active]}
      activeId={active.id}
      pendingCount={() => 0}
      collabActive={collabActive}
      tabDragId={null}
      tabDragOffsetX={0}
      tabDragItemProps={(id) => ({
        "data-drag-id": id,
        onPointerDown: () => {},
      })}
      hibernated={{}}
      showHints={false}
      notifCount={2}
      notifUrgency="high"
      onOpenNotifications={() => {}}
      onOpenProject={onOpenProject}
      onSelectProject={onSelectProject}
      onCloseProject={() => {}}
      onHibernateProject={() => {}}
      onTogglePinProject={() => {}}
      onWakeProject={() => {}}
      onEditProject={() => {}}
      onStopCollab={() => {}}
      onNewProject={() => {}}
      onManageProjects={() => {}}
    />,
  );
  return { onOpenProject, onSelectProject, unmount };
};

describe("TitleBar Build shell", () => {
  it("shows a project stored in the builder lens with the engineer title bar and no lens switch", () => {
    // The builder lens is switched off: even a project whose stored bit says
    // Build gets the full tab shelf, and nothing offers to switch lens.
    const active = project("app", "Storefront", true);
    renderTitleBar(active, [active]);

    expect(document.querySelector(".project-tabs")).not.toBeNull();
    expect(document.querySelector(".build-browser-controls")).toBeNull();
    expect(screen.queryByRole("button", { name: /Switch to the .* lens/ })).toBeNull();
    expect(screen.queryByText("Builder")).toBeNull();
    expect(screen.queryByText("Engineer")).toBeNull();
  });

  it("keeps the full project tab shelf in Engineer mode", () => {
    const active = project("app", "Storefront");
    renderTitleBar(active, [active]);

    expect(document.querySelector(".project-tabs")).not.toBeNull();
    expect(document.querySelector(".build-browser-location")).toBeNull();
    expect(document.querySelector(".collab-live")).not.toBeNull();
  });

  it("centres live preview controls on the title bar itself", () => {
    const css = readFileSync(join(process.cwd(), "src/index.css"), "utf8");
    expect(css).toMatch(/\.titlebar-build\s*{[^}]*position:\s*relative;/s);
    expect(css).toMatch(
      /\.build-browser-controls\s*{[^}]*position:\s*absolute;[^}]*left:\s*50%;[^}]*transform:\s*translateX\(-50%\);/s,
    );
  });
});

describe("TitleBar project controls", () => {
  it("draws New project and Manage projects as edged icons, not text glyphs", () => {
    // A 12px "+" and "▾" in bare icon buttons were too faint to find.
    const active = project("app", "Storefront");
    renderTitleBar(active, [active]);
    for (const name of ["New project", "Manage projects"]) {
      const button = screen.getByRole("button", { name });
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button.textContent?.trim()).toBe("");
    }
    const css = readFileSync(join(process.cwd(), "src/index.css"), "utf8");
    expect(css).toMatch(
      /\.titlebar \.project-manage-btn\.btn-icon\s*{[^}]*background:\s*var\(--bg-raised\);[^}]*border-color:\s*var\(--border\);/s,
    );
  });
});

describe("TitleBar context slot", () => {
  it("pins the context slot to the right edge of the title bar", () => {
    const css = readFileSync(join(process.cwd(), "shared", "chrome.css"), "utf8");
    expect(css).toMatch(/\.titlebar-context\s*{[^}]*margin-left:\s*auto;/s);
  });
});

describe("TitleBar project icons", () => {
  const FOUND = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
  const PICKED = "data:image/png;base64,iVBORw0KGgo=";

  const renderTabs = (
    open: Project[],
    opts: { icons?: Record<string, string>; asleep?: string[] } = {},
  ) => {
    const onCloseProject = vi.fn();
    const onSelectProject = vi.fn();
    render(
      <TitleBar
        projects={open}
        openProjects={open}
        activeId={open[0].id}
        pendingCount={() => 0}
        collabActive={false}
        tabDragId={null}
        tabDragOffsetX={0}
        tabDragItemProps={(id) => ({ "data-drag-id": id, onPointerDown: () => {} })}
        hibernated={Object.fromEntries((opts.asleep ?? []).map((id) => [id, {}]))}
        showHints={false}
        notifCount={0}
        notifUrgency="low"
        onOpenNotifications={() => {}}
        onOpenProject={() => {}}
        onSelectProject={onSelectProject}
        onCloseProject={onCloseProject}
        onHibernateProject={() => {}}
        onTogglePinProject={() => {}}
        onWakeProject={() => {}}
        onEditProject={() => {}}
        onStopCollab={() => {}}
        onNewProject={() => {}}
        onManageProjects={() => {}}
        projectIcons={opts.icons}
      />,
    );
    return { onCloseProject, onSelectProject };
  };
  const tab = (name: string) => screen.getByText(name).closest(".project-tab") as HTMLElement;

  it("shows the detected icon before the name, as an <img>", () => {
    renderTabs([project("a", "Acme Widgets")], { icons: { a: FOUND } });
    const img = tab("Acme Widgets").querySelector("img.project-tab-icon") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe(FOUND);
    expect(img.nextElementSibling?.textContent).toBe("Acme Widgets");
    // Never inlined: no <svg> from the project lands in the page.
    const svgs = [...tab("Acme Widgets").querySelectorAll("svg")];
    expect(svgs.every((svg) => svg.closest(".tab-close"))).toBe(true);
  });

  it("keeps today's text-only tab when nothing was found", () => {
    renderTabs([project("a", "Acme Widgets")], { icons: {} });
    expect(tab("Acme Widgets").querySelector(".project-tab-icon")).toBeNull();
  });

  it("falls back to text when the icon fails to load", () => {
    renderTabs([project("a", "Acme Widgets")], { icons: { a: FOUND } });
    const img = tab("Acme Widgets").querySelector("img.project-tab-icon")!;
    fireEvent.error(img);
    expect(tab("Acme Widgets").querySelector(".project-tab-icon")).toBeNull();
    expect(screen.getByText("Acme Widgets")).toBeTruthy();
  });

  it("lets the user's choice win over the detected icon", () => {
    renderTabs(
      [
        { ...project("a", "Glyph Co"), icon: { kind: "emoji", emoji: "🚀" } },
        { ...project("b", "Plain Co"), icon: { kind: "none" } },
        { ...project("c", "Picked Co"), icon: { kind: "image", dataUrl: PICKED } },
      ],
      { icons: { a: FOUND, b: FOUND, c: FOUND } },
    );
    expect(tab("Glyph Co").querySelector(".project-tab-glyph")?.textContent).toBe("🚀");
    expect(tab("Glyph Co").querySelector("img")).toBeNull();
    expect(tab("Plain Co").querySelector(".project-tab-icon")).toBeNull();
    expect(tab("Picked Co").querySelector("img.project-tab-icon")?.getAttribute("src")).toBe(PICKED);
  });

  it("keeps the hibernation frost and the close button working", () => {
    const { onCloseProject, onSelectProject } = renderTabs(
      [project("a", "Awake Co"), project("z", "Sleepy Co")],
      { icons: { a: FOUND, z: FOUND }, asleep: ["z"] },
    );
    const sleepy = tab("Sleepy Co");
    expect(sleepy.classList.contains("project-tab-asleep")).toBe(true);
    expect(sleepy.querySelector(".project-tab-frost")).not.toBeNull();
    expect(sleepy.querySelector("img.project-tab-icon")).not.toBeNull();
    fireEvent.click(sleepy.querySelector(".tab-close")!);
    expect(onCloseProject).toHaveBeenCalledWith("z");
    expect(onSelectProject).not.toHaveBeenCalled();
  });

  it("sizes the icon to a fixed small box and keeps the name the only classless span", () => {
    const css = readFileSync(join(process.cwd(), "src/index.css"), "utf8");
    expect(css).toMatch(/\.project-tab-icon\s*{[^}]*flex:\s*0 0 auto;[^}]*width:\s*14px;[^}]*height:\s*14px;/s);
    renderTabs([project("a", "Acme Widgets")], { icons: { a: FOUND } });
    expect(tab("Acme Widgets").querySelectorAll(":scope > span:not([class])")).toHaveLength(1);
  });
});

describe("TitleBar in All workspaces", () => {
  const base = {
    pendingCount: () => 0,
    collabActive: false,
    tabDragId: null,
    tabDragOffsetX: 0,
    tabDragItemProps: (id: string) => ({ "data-drag-id": id, onPointerDown: () => {} }),
    showHints: false,
    notifCount: 0,
    notifUrgency: "low" as const,
    onOpenNotifications: () => {},
    onOpenProject: () => {},
    onCloseProject: () => {},
    onHibernateProject: () => {},
    onTogglePinProject: () => {},
    onWakeProject: () => {},
    onEditProject: () => {},
    onStopCollab: () => {},
    onNewProject: () => {},
    onManageProjects: () => {},
  };

  it("shows another machine's project with its machine, and selects it", () => {
    const own = project("own", "Own");
    const onSelectProject = vi.fn();
    const { unmount } = render(
      <TitleBar
        {...base}
        projects={[own]}
        openProjects={[own]}
        activeId="own"
        hibernated={{}}
        visiting={[{ id: "all:x", name: "Elsewhere", machines: ["This Mac"] }]}
        onSelectProject={onSelectProject}
      />,
    );
    const pill = screen.getByText("Elsewhere").closest(".project-tab")!;
    expect(pill.textContent).toContain("This Mac");
    expect(pill.querySelector(".tab-close")).toBeNull();
    fireEvent.click(pill);
    expect(onSelectProject).toHaveBeenCalledWith("all:x");
    unmount();
  });

  it("does not draw a project frozen while another machine runs it", () => {
    const asleep = project("zz", "Sleeper");
    const { unmount } = render(
      <TitleBar
        {...base}
        projects={[asleep]}
        openProjects={[asleep]}
        activeId={null}
        hibernated={{ zz: {} }}
        liveElsewhere={new Set(["zz"])}
        onSelectProject={() => {}}
      />,
    );
    const pill = screen.getByText("Sleeper").closest(".project-tab")!;
    expect(pill.className).not.toContain("project-tab-asleep");
    expect(pill.querySelector(".project-tab-frost")).toBeNull();
    unmount();
  });

  it("renders per-workspace color dots on primary and visiting tabs in All workspaces mode", () => {
    const own = project("own", "Canopy");
    const { unmount } = render(
      <TitleBar
        {...base}
        allMode
        windowMachine={{ name: "This Mac", color: "#60a5fa" }}
        joinMachines={new Map([["own", [{ env: "remote:linux", name: "linux", color: "#f59e0b" }]]])}
        projects={[own]}
        openProjects={[own]}
        activeId="own"
        hibernated={{}}
        visiting={[
          {
            id: "all:solo",
            name: "Solo",
            machines: ["Mac mini"],
            machineBadges: [{ env: "remote:mini", name: "Mac mini", color: "#34d399" }],
          },
        ]}
        onSelectProject={() => {}}
      />,
    );
    const ownDots = screen.getByText("Canopy").closest(".project-tab")!.querySelectorAll(".project-tab-ws-dot");
    expect(ownDots).toHaveLength(2);
    const soloDots = screen.getByText("Solo").closest(".project-tab")!.querySelectorAll(".project-tab-ws-dot");
    expect(soloDots).toHaveLength(1);
    unmount();
  });
});
