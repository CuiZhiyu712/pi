// Owns in-place workspace page changes and their mounted controller lifecycles.

/** Identifies every workspace page available from the feature rail. */
export const workspacePages = [
	"conversation",
	"studio",
	"agent-data",
	"ml-data",
	"agent-evaluation",
	"ml-evaluation",
	"roadmap",
	"settings",
] as const;

/** Names one mounted workspace page. */
export type WorkspacePage = (typeof workspacePages)[number];

/** Describes work that starts or stops when a page becomes active or hidden. */
export interface WorkspacePageLifecycle {
	activate?: () => void;
	deactivate?: () => void;
}

/** Maps workspace pages to their controller lifecycle hooks. */
export type WorkspacePageLifecycles = Partial<Record<WorkspacePage, WorkspacePageLifecycle>>;

/** Checks a page name read from the static navigation DOM. */
export function isWorkspacePage(value: string | undefined): value is WorkspacePage {
	return value !== undefined && workspacePages.some((page) => page === value);
}

/** Changes the active page without unmounting its view or controller. */
export class WorkspaceNavigation {
	private activePage: WorkspacePage = "conversation";
	private readonly lifecycles: WorkspacePageLifecycles;
	private readonly changed: (page: WorkspacePage) => void;

	constructor(lifecycles: WorkspacePageLifecycles, changed: (page: WorkspacePage) => void) {
		this.lifecycles = lifecycles;
		this.changed = changed;
	}

	get currentPage(): WorkspacePage {
		return this.activePage;
	}

	navigate(page: WorkspacePage): void {
		if (this.activePage === page) return;
		this.lifecycles[this.activePage]?.deactivate?.();
		this.activePage = page;
		this.changed(page);
		this.lifecycles[page]?.activate?.();
	}
}
