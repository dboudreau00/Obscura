/** Every photo and video of the vault, by month. */

import { useMemo } from "react";

import { HiddenTiles, HideSwitch, PhotoTile } from "./PhotoTile.tsx";
import { WorkReport } from "./Report.tsx";
import { SelectionBar, useSelection } from "./Selection.tsx";
import type { Notify } from "./Toasts.tsx";
import { useFileActions } from "./fileActions.tsx";
import { formatMonth } from "./format.ts";
import { useHiddenPhotos } from "./hiddenPhotos.ts";
import type { Jobs } from "./jobs.ts";
import { Nothing, PageHead, Problem, useKeptFocus, useMore } from "./pages.tsx";
import type { Found, Month } from "./protocol.ts";
import type { ResultBoard } from "./results.ts";
import { useSteady } from "./steady.ts";
import { useIndexed } from "./useIndexed.ts";
import type { OpenPlace } from "./vaultClient.ts";

const NONE: Month[] = [];

export function Photos({ place, jobs, board, notify }: { place: OpenPlace; jobs: Jobs; board: ResultBoard; notify: Notify }) {
  const { value, problem, again } = useIndexed(place, "photos", {});
  const months = value?.months ?? NONE;
  const [hidden, setHidden] = useHiddenPhotos();
  const all = useMemo(() => months.flatMap(({ items }) => items), [months]);
  const { shown, sentinel } = useMore(all.length, 240);
  useKeptFocus(all);
  const selection = useSelection(all);
  const actions = useFileActions({ page: "photos", place, jobs, board, notify });
  const open = useSteady((item: Found) => actions.open(item, all));

  let left = shown;
  return (
    <div className={selection.items.length > 0 ? "photos picking" : "photos"} onKeyDown={selection.onKeyDown}>
      <PageHead title="Photos" />
      <WorkReport page="photos" board={board} />
      {problem && <Problem text={problem} onAgain={again} />}
      {!hidden && <SelectionBar selection={selection} onOpen={open} onSave={actions.save} onAsk={actions.ask} />}
      {value === null && !problem && <p className="hint">Looking through the vault…</p>}
      {value !== null && all.length === 0 && <Nothing>There are no photos in this vault.</Nothing>}
      {all.length > 0 && <HideSwitch hidden={hidden} onChange={setHidden} />}
      {months.map(({ month, items }) => {
        const some = items.slice(0, Math.max(0, left));
        left -= items.length;
        if (some.length === 0) return null;
        return (
          <section key={month ?? "none"} className="month">
            <h2>{month ? formatMonth(month) : "No date"}</h2>
            <ul className="tiles">
              {hidden ? (
                <HiddenTiles count={some.length} />
              ) : (
                some.map((item) => (
                  <PhotoTile key={item.path} place={place} item={item} picked={selection.has(item)} among={all} pick={selection.pick} onOpen={open} />
                ))
              )}
            </ul>
          </section>
        );
      })}
      {sentinel}
      {actions.dialog}
    </div>
  );
}
