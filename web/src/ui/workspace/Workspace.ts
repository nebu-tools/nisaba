/** Opens a project: who is here, what it is, and then the shell with its panes. */
import { Effect, Schema } from "effect"
import { Command, Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { Member, Project, Session } from "../../api/api.gen"
import { Routes } from "../Router"
import { button, waiting } from "../shared/controls"
import { column, notice } from "../shared/frame"
import { opaque } from "../shared/opaque"
import { Problem, problemOf } from "../shared/request"
import { call } from "../../api/client"
import { guestAuthor } from "../../sync/client"
import { Shell } from "./Shell"
import { VisitSchema, type Visit } from "./studio"

const SessionSchema = opaque<Session>("Session")
const Message = UiSchema.TaggedEnum({ Loaded: { visit: VisitSchema, guest: Schema.Boolean }, Failed: { problem: Problem }, Retry: {} })

/** Somebody may hold a guest link and an account at once. Membership counts first. */
export function identityOf(session: Session, project: string, members: readonly Pick<Member, "user_id">[]) {
  const { user, guest } = session
  const member = user && members.some((m) => m.user_id === user.id)
  if (guest?.project_id === project && !member) return { me: { id: guestAuthor(guest.id), name: guest.name }, guest: true }
  return user ? { me: { id: user.id, name: user.name }, guest: false } : undefined
}
const Load = Command.make(
  "OpenProject",
  { args: { route: Routes, session: SessionSchema }, mode: "switch" },
  ({ route, session }): Effect.Effect<typeof Message.Type> => {
    const id = Routes.guards.Workspace(route) ? route.params.id : ""
    const search = Routes.guards.Workspace(route) ? route.search : {}
    return Effect.all([call("project_get", { params: { project: id } }), call("members_list", { params: { project: id } })], { concurrency: 2 }).pipe(
      Effect.match({
        onSuccess: ([project, members]: readonly [Project, readonly Member[]]) => {
          const who = identityOf(session, id, members)
          if (!who) return Message.Failed({ problem: { code: "not_signed_in", message: "Sign in to open this project.", field: null } })
          const visit: Visit = { project, me: who.me, names: Object.fromEntries(members.map((m) => [m.user_id, m.name])), entry: search.entry, file: search.file }
          return Message.Loaded({ visit, guest: who.guest })
        },
        onFailure: (e) => Message.Failed({ problem: problemOf(e) }),
      }),
    )
  },
)
export const Workspace = Html.component({
  name: "Workspace",
  props: Schema.Struct({ route: Routes, session: SessionSchema }),
  model: Schema.Struct({ visit: Schema.NullOr(VisitSchema), guest: Schema.Boolean, problem: Schema.NullOr(Problem) }),
  message: Message,
}).make({
  init: ($) => $.set({ visit: null, guest: false, problem: null }).run(Load.make($.props)),
  head: ({ model }) => (model.visit ? [] : [Head.title("Nisaba")]),
  update: {
    Loaded: ($, { visit, guest }) => $.evolve({ visit, guest, problem: null }),
    Failed: ($, { problem }) => $.evolve({ problem }),
    Retry: ($) => $.evolve({ problem: null }).run(Load.make($.props)),
  },
  view: (h, m) => {
    if (m.visit) return Shell(h, { key: "shell", props: { visit: m.visit, guest: m.guest, route: h.props.route } })
    if (m.problem?.code === "not_found")
      return notice(h, { title: "No such project", text: "It was deleted, or it is not shared with you." })
    if (m.problem)
      return column(h, { title: "The project could not be opened", children: [h.p(m.problem.message), h.div(button(h, { label: "Try again", variant: "primary", onPress: Message.Retry() }))] })
    return h.main.class("p-8").children(waiting(h, "Opening the project…"))
  },
})
