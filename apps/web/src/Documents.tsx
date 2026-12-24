/** Every file of the vault that is neither photo nor video, the newest first, with the folder it is in. */

import { useMemo } from "react";

import { EntryList } from "./EntryList.tsx";
import { WorkReport } from "./Report.tsx";
import { SelectionBar, useSelection } from "./Selection.tsx";
import type { Notify } from "./Toasts.tsx";
import { useFileActions } from "./fileActions.tsx";
import type { Jobs } from "./jobs.ts";
import { Nothing, PageHead, Problem, useKeptFocus, useMore } from "./pages.tsx";
import type { Found } from "./protocol.ts";
import type { ResultBoard } from "./results.ts";
import { useSteady } from "./steady.ts";
import { useIndexed } from "./useIndexed.ts";
import type { OpenPlace } from "./vaultClient.ts";

const NONE: Found[] = [];

export function Documents({ place, jobs, board, notify }: { place: OpenPlace; jobs: Jobs; board: ResultBoard; notify: Notify }) {
  const { value, problem, again } = useIndexed(place, "documents", {});
  const items = value?.items ?? NONE;
  const { shown, sentinel } = useMore(items.length, 200);
  useKeptFocus(items);
  const selection = useSelection(items);
  const actions = useFileActions({ page: "documents", place, jobs, board, notify });
  const open = useSteady((item: Found) => actions.open(item, items));
  const some = useMemo(() => items.slice(0, shown), [items, shown]);

  return (
    <div className={selection.items.length > 0 ? "picking" : undefined} onKeyDown={selection.onKeyDown}>
      <PageHead title="Documents" />
      <WorkReport page="documents" board={board} />
      {problem && <Problem text={problem} onAgain={again} />}
      <SelectionBar selection={selection} onOpen={open} onSave={actions.save} onAsk={actions.ask} />
      {value === null && !problem && <p className="hint">Looking through the vault…</p>}
      {value !== null && items.length === 0 && <Nothing>There are no documents in this vault.</Nothing>}
      {some.length > 0 && (
        <div className="panel list">
          <EntryList items={some} among={items} selection={selection} actions={actions} onOpen={open} where />
          {sentinel}
        </div>
      )}
      {actions.dialog}
    </div>
  );
}
