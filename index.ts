import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHerdmeshExtension } from "./herdmesh.js";
import intercomExtension from "./intercom/index.ts";

export * from "./herdmesh.js";
export * from "./diagnostics.js";

/** Production entry point: register the bundled extensions together. */
export default function herdmeshExtension(pi: ExtensionAPI): void {
  intercomExtension(pi);
  createHerdmeshExtension()(pi);
}
