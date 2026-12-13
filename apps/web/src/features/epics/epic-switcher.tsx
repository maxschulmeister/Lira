import { useMemo } from "react";
import { Icon, StatusIcon } from "../../components/icons";
import { Menu } from "../../components/menu";
import { LIMIT_HEIGHT } from "../../components/menu-geometry";
import { MenuSurface } from "../../components/menu-surface";
import { COMMAND_MENU_WIDTH } from "../../components/command-menu";
import { issueAt, navigate, ui } from "../navigation/app-navigation";
import { statusOf, useStore } from "../../state/store";
import { progressOf } from "@lira/shared/progress";
import { epicRows } from "./epic-rows";

const close = () => ui.send({ type: "overlay.close" });

/**
 * Linear's "Open project…" (O then P, `V_r`): the command menu on its Project page, the page's name as the input's chip, one row
 * per project. Here each epic, open ones first, with its status and progress; picking one opens it as a page, afresh.
 */
export function EpicSwitcher() {
  const issues = useStore((s) => s.issues),
    boards = useStore((s) => s.boards);
  const rows = useMemo(() => epicRows(issues, boards), [issues, boards]);
  const open = (key: string) => {
    close();
    navigate({ ...issueAt(key), view: "page", trail: null });
  };
  return (
    <MenuSurface label="Open epic" close={close} command width={COMMAND_MENU_WIDTH}>
      <div className="command-menu" data-epic-switcher="">
        <div className="command-menu-title">
          <span className="command-menu-chip">Epic</span>
        </div>
        <Menu width="auto">
          <Menu.Input autoFocus placeholder="Open epic…" aria-label="Open epic" />
          <Menu.List maxHeight={LIMIT_HEIGHT}>
            <Menu.Empty>No epics</Menu.Empty>
            {rows.map(({ epic, progress }) => {
              const status = statusOf(epic);
              return (
                <Menu.Item
                  key={epic.key}
                  value={epic.key}
                  keywords={[epic.summary, epic.key]}
                  icon={<Icon name="layers" size={16} />}
                  hint={
                    <span className="flex items-center gap-2" data-epic-progress={progressOf(progress).percent}>
                      {status && <StatusIcon status={status} />}
                      {progressOf(progress).percent}
                    </span>
                  }
                  onSelect={() => open(epic.key)}
                >
                  {epic.summary}
                </Menu.Item>
              );
            })}
          </Menu.List>
        </Menu>
      </div>
    </MenuSurface>
  );
}
