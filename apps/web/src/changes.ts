import { useSyncExternalStore } from "react";

import type { OpenPlace } from "./vaultClient.ts";

/**
 * A number that goes up whenever this tab has changed something in the place, whichever page asked for it. A list
 * that is read again for every new number is never behind, even if the work was started on a page that is gone.
 */
export const useChanges = (place: OpenPlace): number => useSyncExternalStore(place.onChange, place.countChanges);
