// What the link form and the links list need to know about a link's type:
// a redirect, a bio page or a file.

import type { LinkDTO } from "./types";

export type LinkType = "redirect" | "bio" | "file";

/** The form's destination field, and whether the form filled it in by itself. */
export interface TargetField {
  target: string;
  auto: boolean;
}

/** "https://example.com" and "https://example.com/" are the same address. */
export function sameAddress(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

/**
 * The destination field after switching the link type. A bio page or a file
 * only needs a fallback address, so the main site is filled in. Back on a
 * redirect that has to go: nobody chose it, and the form would no longer ask
 * where the link leads.
 */
export function targetAfterSwitch(to: LinkType, field: TargetField, mainSite: string): TargetField {
  if (to === "redirect") return field.auto ? { target: "", auto: false } : field;
  return field.target ? field : { target: mainSite, auto: mainSite !== "" };
}

/**
 * Whether people who open the link see the malware warning first. Not on a
 * file link: they get the file, and only its fallback address is flagged
 * (src/worker/redirect.ts). A flagged backup warns only while it's in use.
 */
export const warnsVisitors = (link: Pick<LinkDTO, "unsafe" | "file"> & { usingBackup?: boolean }): boolean =>
  !link.file && (link.unsafe === "flagged" || (link.unsafe === "backup" && link.usingBackup === true));
