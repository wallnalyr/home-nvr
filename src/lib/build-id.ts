import { readFileSync } from "fs";
import { join } from "path";

let id: string | undefined;

/** Server only: which build of the app this is, or "" if that isn't known. */
export function buildId(): string {
  if (id === undefined) {
    try {
      id = readFileSync(join(process.cwd(), ".next", "BUILD_ID"), "utf-8").trim();
    } catch {
      id = ""; // next dev has none
    }
  }
  return id;
}
