// The column between the rail and the side panel: every registered project,
// one click to switch. It sits inside each ProjectView but its data comes from
// App through context, so a badge moving re-renders this list and not the view.
import { createContext, useContext } from "react";
import type { Project } from "../projects";
import { tabIconFor } from "../projectIcon";
import { PlusIcon, SettingsIcon } from "./icons";
import { ProjectTabIcon } from "./TitleBar";
import { Button } from "./ui";

export const PROJECT_LIST_W = 190;

export interface ProjectListData {
  projects: Project[];
  openIds: string[];
  activeId: string | null;
  hibernated: Readonly<Record<string, unknown>>;
  icons: Readonly<Record<string, string>>;
  pendingCount: (project: Project) => number;
  onOpen: (id: string) => void;
  onEdit: (project: Project) => void;
  onNew: () => void;
}

export const ProjectListContext = createContext<ProjectListData | null>(null);

export function ProjectList() {
  const data = useContext(ProjectListContext);
  if (!data) return null;
  return (
    <nav className="project-list" style={{ width: PROJECT_LIST_W }} aria-label="Projects">
      <div className="side-panel-head">
        <span>Projects</span>
        <span className="side-head-actions">
          <Button icon size="sm" variant="ghost" title="New project" onClick={data.onNew}>
            <PlusIcon size={14} />
          </Button>
        </span>
      </div>
      <div className="project-list-rows">
        {data.projects.map((p) => {
          const active = p.id === data.activeId;
          const asleep = p.id in data.hibernated;
          const open = data.openIds.includes(p.id) && !asleep;
          const pending = data.pendingCount(p);
          return (
            <div
              key={p.id}
              className={`project-list-row${active ? " is-active" : ""}${open ? " is-open" : ""}`}
            >
              <button
                type="button"
                className="project-list-open"
                aria-current={active ? "true" : undefined}
                title={p.components.map((c) => c.path).join("\n")}
                onClick={() => data.onOpen(p.id)}
              >
                {tabIconFor(p.icon, data.icons[p.id]) ? (
                  <ProjectTabIcon icon={p.icon} loaded={data.icons[p.id]} />
                ) : (
                  <span className="project-tab-icon project-list-letter" aria-hidden>
                    {p.name.trim().charAt(0).toUpperCase()}
                  </span>
                )}
                <span className="project-list-name">{p.name}</span>
                {pending > 0 && (
                  <span className="project-list-pending" title="Waiting on you">{pending}</span>
                )}
              </button>
              <Button
                icon
                size="sm"
                variant="ghost"
                className="project-list-edit"
                title={`Edit ${p.name}`}
                onClick={() => data.onEdit(p)}
              >
                <SettingsIcon size={13} />
              </Button>
            </div>
          );
        })}
      </div>
    </nav>
  );
}
