import type { SessionRecord } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { ThreadActionsMenu } from "./thread-actions";
import type { ThreadAction } from "./thread-actions";
import type { ThreadMenuState } from "./hooks/use-thread-actions";
import { formatRelativeTime } from "../../lib/string-utils";

interface ChatHeaderActionsProps {
  readonly api: PiDesktopApi;
  readonly workspaceId: string;
  readonly session: SessionRecord;
  readonly runningLabel: string;
  readonly threadMenu: ThreadMenuState;
  readonly actions: readonly ThreadAction[] | undefined;
}

/**
 * The status text and actions button the topbar shows for an open thread. The
 * menu list itself comes from the shared thread actions, so every surface
 * offers the same set.
 */
export function ChatHeaderActions({
  api,
  workspaceId,
  session,
  runningLabel,
  threadMenu,
  actions,
}: ChatHeaderActionsProps) {
  return (
    <>
      <div className="chat-header__status">
        {session.status === "running" ? runningLabel : formatRelativeTime(session.updatedAt)}
      </div>
      <button
        aria-label="Open in Pi Web"
        className="chat-header__pi-web"
        data-testid="open-in-pi-web"
        title="Open in Pi Web"
        type="button"
        onClick={() => {
          void api
            .openSessionInPiWeb({ workspaceId, sessionId: session.id })
            .catch((error: unknown) => {
              console.error("[renderer] openSessionInPiWeb failed", error);
            });
        }}
      >
        Pi Web ↗
      </button>
      <div
        className="chat-header__menu-wrap"
        ref={threadMenu.openMenu?.surface === "header" ? threadMenu.menuWrapRef : undefined}
      >
        <button
          aria-haspopup="menu"
          aria-expanded={threadMenu.openMenu?.surface === "header"}
          aria-label="Thread actions"
          className="icon-button"
          data-testid="thread-header-menu"
          type="button"
          onClick={threadMenu.toggleHeaderMenu}
        >
          …
        </button>
        {threadMenu.openMenu?.surface === "header" && actions ? (
          <ThreadActionsMenu actions={actions} className="chat-header__menu" />
        ) : null}
      </div>
    </>
  );
}
