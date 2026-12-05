/**
 * The words for a `SyncStatus`. One function decides everything the
 * workspace says about the connection and about where the person's changes
 * are, so the top bar and the banner cannot disagree.
 *
 * The line in the top bar always answers "have my changes reached the
 * server?". The banner appears only when the person should know more or can
 * do something.
 */
import type { SyncStatus } from "./client"

/** `ok`: nothing to do. `busy`: in progress. `warn`: not on the server yet. `bad`: needs the person. */
export type Tone = "ok" | "busy" | "warn" | "bad"

export type BannerAction = "retry" | "reload" | "reload-project" | "clear-reload" | "sign-in" | "projects" | "download" | "download-unsent"

export interface Shown {
  /** A stable name of the state, for style hooks and tests. */
  state:
    | "connecting"
    | "saved"
    | "saving"
    | "stalled"
    | "offline"
    | "restarting"
    | "busy"
    | "read-only"
    | "demoted"
    | "signed-out"
    | "removed"
    | "full"
    | "failed"
    | "updated"
    | "replaced"
    | "unsafe"
  /** The line in the top bar. */
  line: string
  tone: Tone
  banner?: { text: string; actions: BannerAction[]; urgent: boolean }
}

/** A save that has waited this long for its acknowledgement is called slow. */
export const STALLED_MS = 10_000
/** How long the connection may be away before the banner explains it. */
export const OFFLINE_BANNER_MS = 10_000

const KEPT = "Your changes are kept on this device."

/** `since` is when the connection was last live, or the page opened. */
export function describe(status: SyncStatus, now: number, since: number): Shown {
  const { link, changes } = status
  const unsent = changes === "kept" || changes === "unsafe" || changes === "saving"
  const tail = changes === "saved" ? "Everything is saved." : changes === "unknown" ? "" : "Changes are kept on this device."

  if (link.kind === "ended" && link.why === "replaced") {
    return {
      state: "replaced",
      line: "Project replaced",
      tone: "bad",
      banner: {
        text: unsent
          ? `This project was replaced by an archive import. ${changes === "unsafe" ? "Some changes exist only in memory." : KEPT} Download your unsent changes before clearing the local cache and reloading.`
          : "This project was replaced by an archive import. Reload to open the new version.",
        actions: unsent ? ["download-unsent", "clear-reload"] : ["reload-project"],
        urgent: true,
      },
    }
  }

  if (changes === "unsafe") {
    return {
      state: "unsafe",
      line: "Not saved on this device",
      tone: "bad",
      banner: {
        text: "This browser cannot store your changes, and some have not reached the server. Keep this tab open until it says Saved.",
        actions: link.kind === "reconnecting" ? ["retry"] : [],
        urgent: true,
      },
    }
  }

  if (link.kind === "ended") {
    const said = link.reason ? ` The server says: ${link.reason}.` : ""
    switch (link.why) {
      case "signed-out":
        return {
          state: "signed-out",
          line: "Signed out",
          tone: "bad",
          banner: { text: `You are signed out.${said} ${unsent ? `${KEPT} They are sent after you sign in.` : ""}`.trim(), actions: ["sign-in"], urgent: true },
        }
      case "removed":
        return {
          state: "removed",
          line: "No access",
          tone: "bad",
          banner: {
            text: `You no longer have access to this project.${said}${unsent ? ` ${KEPT}` : ""}`,
            actions: unsent ? ["download", "projects"] : ["projects"],
            urgent: true,
          },
        }
      case "full":
        return {
          state: "full",
          line: "Not saved: the project is full",
          tone: "bad",
          banner: {
            text: `This project reached its size limit for text and history, so the server cannot save new edits. ${KEPT} Copy your text into a new project to go on.`,
            actions: ["download"],
            urgent: true,
          },
        }
      case "updated":
        return {
          state: "updated",
          line: "Reload needed",
          tone: "bad",
          banner: { text: `Nisaba was updated. Reload to continue. ${unsent ? KEPT : ""}`.trim(), actions: ["reload"], urgent: true },
        }
      case "failed":
        return {
          state: "failed",
          line: "Sync failed",
          tone: "bad",
          banner: { text: `The server sent data this page could not read. ${KEPT} Reload to try again.`, actions: ["reload"], urgent: true },
        }
    }
  }

  if (status.access === "read") {
    const base = status.demoted
      ? "Your role changed and you can no longer edit this project."
      : "You can read this project. Your role does not allow editing."
    return {
      state: status.demoted ? "demoted" : "read-only",
      line: link.kind === "live" ? "Read-only" : "Read-only, reconnecting…",
      tone: unsent ? "warn" : "ok",
      banner: {
        text: unsent ? `${base} Changes you made before are kept on this device and were not sent.` : base,
        actions: unsent ? ["download"] : [],
        urgent: status.demoted,
      },
    }
  }

  if (link.kind === "connecting") {
    return changes === "kept"
      ? { state: "connecting", line: "Connecting… Changes are kept on this device.", tone: "warn" }
      : { state: "connecting", line: "Connecting…", tone: "busy" }
  }

  if (link.kind === "reconnecting") {
    const seconds = Math.max(0, Math.ceil((link.retryAt - now) / 1000))
    const again = seconds > 0 ? `Trying again in ${seconds} s.` : "Trying again now."
    if (link.cause === "restarting") {
      return {
        state: "restarting",
        line: `The server is restarting. ${tail}`.trim(),
        tone: unsent ? "warn" : "busy",
        banner: { text: `The server is restarting. Editing and the preview continue. ${again}`, actions: ["retry"], urgent: false },
      }
    }
    if (link.cause === "busy") {
      return {
        state: "busy",
        line: `The server is busy. ${tail}`.trim(),
        tone: unsent ? "warn" : "busy",
        banner: { text: `The server asked this page to try again later. Editing and the preview continue. ${again}`, actions: ["retry"], urgent: false },
      }
    }
    const shown: Shown = { state: "offline", line: `Offline. ${tail}`.trim(), tone: unsent ? "warn" : "busy" }
    if (now - since >= OFFLINE_BANNER_MS) {
      shown.banner = {
        text: `The server cannot be reached. Editing and the preview continue, and your changes go to the server when the connection returns. ${again}`,
        actions: ["retry"],
        urgent: false,
      }
    }
    return shown
  }

  if (changes === "saving" && status.pendingSince !== undefined && now - status.pendingSince >= STALLED_MS) {
    return {
      state: "stalled",
      line: "Saving… the server has not confirmed yet",
      tone: "warn",
      banner: { text: `The server has not confirmed your last changes for ${Math.round((now - status.pendingSince) / 1000)} s. ${KEPT}`, actions: [], urgent: false },
    }
  }
  if (changes === "saving") return { state: "saving", line: "Saving…", tone: "busy" }
  return { state: "saved", line: "Saved", tone: "ok" }
}
