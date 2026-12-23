/** The page Google sends the sign-in window back to. It passes the answer on and closes itself. */

import { CHANNEL } from "./google.ts";

const answer = Object.fromEntries(new URLSearchParams(window.location.hash.slice(1)));
// First of all: the token does not stay in the address or in the history of the browser.
window.history.replaceState(null, "", window.location.pathname);

const channel = new BroadcastChannel(CHANNEL);
channel.postMessage(answer);
channel.close();
window.close();
