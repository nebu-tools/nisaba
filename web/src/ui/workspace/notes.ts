/** Comments and suggested edits as one list of notes, in the order the paper is read. */
import type { StudioSession } from "../../workspace/session"
import { firstWords, visibleText } from "../shared/format"

export type Snapshot = ReturnType<StudioSession["snapshot"]>
type Thread = Snapshot["threads"][number]
type Group = Snapshot["edits"][number]
type Span = Group["parts"][number]

interface Common {
  readonly id: string
  readonly author: string
  readonly time: number
  /** Where it is on the pages, when it is there. */
  readonly place: { readonly page: number; readonly y: number } | undefined
}
export interface CommentNote extends Common {
  readonly kind: "comment"
  readonly thread: Thread
}
export interface EditNote extends Common {
  readonly kind: "ins" | "del" | "replace"
  readonly parts: readonly Span[]
  readonly ids: readonly string[]
}
export type Note = CommentNote | EditNote

export interface Notes {
  readonly placed: readonly Note[]
  readonly resolved: readonly CommentNote[]
  /** Open notes that stand on no page of this paper and view. */
  readonly unplaced: readonly Note[]
  readonly removed: readonly CommentNote[]
  readonly comments: number
  readonly edits: number
}
const byPlace = (a: Note, b: Note) =>
  a.place!.page - b.place!.page || a.place!.y - b.place!.y || a.time - b.time || a.id.localeCompare(b.id)

export function notesOf(snap: Pick<Snapshot, "threads" | "edits" | "places">): Notes {
  const comments = snap.threads.map((thread): CommentNote => ({
    kind: "comment",
    id: thread.id,
    author: thread.messages[0]?.author ?? "",
    time: thread.messages[0]?.time ?? 0,
    place: snap.places.get(thread.id),
    thread,
  }))
  const edits = snap.edits.map((group): EditNote => {
    const places = group.parts.flatMap((p) => snap.places.get(p.id) ?? [])
    return {
      kind: group.kind,
      id: group.id,
      ids: group.parts.map((p) => p.id),
      author: group.parts[0]!.author,
      time: group.parts[0]!.time,
      place: places.sort((a, b) => a.page - b.page || a.y - b.y)[0],
      parts: group.parts,
    }
  })
  const open = [...comments.filter((c) => !c.thread.resolved && !c.thread.removed), ...edits]
  return {
    placed: open.filter((n) => n.place).sort(byPlace),
    unplaced: open.filter((n) => !n.place),
    resolved: comments.filter((c) => c.thread.resolved),
    removed: comments.filter((c) => !c.thread.resolved && c.thread.removed),
    comments: comments.filter((c) => !c.thread.resolved).length,
    edits: edits.length,
  }
}
/** The note a mark belongs to: a replacement answers for both of its marks. */
export const holds = (note: Note, id: string | undefined) => id !== undefined && (note.id === id || (note.kind !== "comment" && note.ids.includes(id)))

const joined = (note: EditNote, kind: "ins" | "del") =>
  note.parts
    .filter((p) => p.kind === kind)
    .map((p) => p.text)
    .join("")
export const inserted = (note: EditNote) => joined(note, "ins")
export const deleted = (note: EditNote) => joined(note, "del")
export const editVerb = { ins: "Insert", del: "Delete", replace: "Replace" } as const
const editNoun = { ins: "insertion", del: "deletion", replace: "replacement" } as const
/** "Accept insertion: locally finite". The visible word comes first, for voice control. */
export const decisionName = (verb: string, note: EditNote) =>
  `${verb} ${editNoun[note.kind]}: ${firstWords(visibleText(note.kind === "del" ? deleted(note) : inserted(note)))}`

/** After a note is gone, the next one, else the one before. */
export function neighbour(list: readonly Note[], id: string, step: 1 | -1 = 1): Note | undefined {
  const at = list.findIndex((n) => holds(n, id))
  if (at < 0) return step > 0 ? list[0] : list.at(-1)
  return list[at + step]
}
/** The range a note stands on, for "Show source". */
export function rangeOf(note: Note, snap: Pick<Snapshot, "files">) {
  const from = note.kind === "comment" ? note.thread.start : Math.min(...note.parts.map((p) => p.from))
  const to = note.kind === "comment" ? note.thread.end : Math.max(...note.parts.map((p) => p.to))
  const fileId = note.kind === "comment" ? note.thread.fileId : note.parts[0]!.fileId
  return { fileId, fileRev: snap.files.find((f) => f.id === fileId)?.rev ?? -1, from, to }
}
