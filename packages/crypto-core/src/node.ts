/**
 * Node-only entry point: `@obscura/crypto-core/node`.
 *
 * Kept separate from the main entry so a browser bundle never pulls in node:fs. The web console
 * imports the root entry; the Android/desktop/CLI side can import this one.
 */

export * from "./backends/local.ts";
