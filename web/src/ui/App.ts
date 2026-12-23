/** The root: who is here, and which screen the address asks for. */
import { Effect, Queue, Schema, Stream } from "effect"
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlHead } from "effect/ui/html"
import type { Session } from "../api/api.gen"
import { whenSignedOut } from "../api/client"
import { Go, Routes, type AppRoute } from "./Router"
import { Account } from "./screens/Account"
import { Admin } from "./screens/Admin"
import { GuestShareLink, Invite, ResetPassword, Setup, SignIn } from "./screens/Entry"
import { Projects } from "./screens/Projects"
import { button, waiting } from "./shared/controls"
import { column, notice } from "./shared/frame"
import { liveRegions, Toast, withToasts } from "./shared/notifications"
import { opaque } from "./shared/opaque"
import { Problem, request } from "./shared/request"
import { Workspace } from "./workspace/Workspace"

const SessionSchema = opaque<Session>("Session")
export const Message = UiSchema.TaggedEnum({
  ChangedRoute: { route: Routes },
  LoadedSession: { session: SessionSchema },
  FailedSession: { problem: Problem },
  Entered: {},
  SignedOut: {},
})
export const LoadSession = Command.make("LoadSession", { mode: "switch" }, () =>
  request("session", {}, { ok: (session) => Message.LoadedSession({ session }), fail: (problem) => Message.FailedSession({ problem }) }),
)
const signedOut = Subscription.make("signed-out", null, () =>
  Stream.callback<typeof Message.Type>((queue) =>
    Effect.sync(() => whenSignedOut(() => Queue.offerUnsafe(queue, Message.SignedOut()))).pipe(Effect.andThen(Effect.never)),
  ),
)

export type Gate =
  | { readonly show: "setup" | "sign-in" | "route" }
  /** Already signed in at the sign-in address: the list of projects takes its place. */
  | { readonly show: "home" }
  /** A guest belongs to one project; every other address leads back to it. */
  | { readonly show: "guest-elsewhere"; readonly project: string }
/** Which screen a person may see at an address. Links that let people in are open to everyone. */
export function gate(session: Session, route: AppRoute): Gate {
  if (route._tag === "Share" || route._tag === "Invite" || route._tag === "Reset") return { show: "route" }
  if (session.setup_needed) return { show: "setup" }
  if (session.user) return { show: route._tag === "Login" ? "home" : "route" }
  if (!session.guest) return { show: "sign-in" }
  if (route._tag === "Workspace" && route.params.id === session.guest.project_id) return { show: "route" }
  // The guest page offers "Sign in", which leads to the list; a guest has to be able to get there.
  if (route._tag === "Projects" || route._tag === "Login") return { show: "sign-in" }
  return { show: "guest-elsewhere", project: session.guest.project_id }
}
/** Corrects the address when what is shown lives at another one. */
const settleAddress = (session: Session | null, route: AppRoute) =>
  session && gate(session, route).show === "home" ? [Go.Projects.replace().pipe(Command.asNoop)] : []

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: Routes }),
  model: Schema.Struct({ route: Routes, session: Schema.NullOr(SessionSchema), problem: Schema.NullOr(Problem) }),
  message: Message,
})
  .make({
    init: ($) => $.set({ route: $.props.route, session: null, problem: null }).run(LoadSession.make()),
    update: {
      ChangedRoute: ($, { route }) => $.evolve({ route }).run(...settleAddress($.model.session, route)),
      LoadedSession: ($, { session }) => $.evolve({ session, problem: null }).run(...settleAddress(session, $.model.route)),
      FailedSession: ($, { problem }) => $.evolve({ problem }),
      Entered: ($) => $.evolve({ problem: null }).run(LoadSession.make()),
      // The workspace stays open: it may hold changes that are not sent, and offers them itself.
      SignedOut: ($) => ($.model.route._tag === "Workspace" ? $.model : $.evolve({}).run(LoadSession.make())),
    },
    subscriptions: ({ model }) => [Router.subscription(Routes, model.route, (route) => Message.ChangedRoute({ route })), signedOut],
    head: () => [Head.title("Nisaba"), HtmlHead.lang("en")],
    view: (h, { route, session, problem }) => {
      const entered = { onEmit: { Entered: () => Message.Entered() } }
      const screen = () => {
        if (problem && !session)
          return column(h, {
            title: "Nisaba cannot be reached",
            children: [h.p(problem.message), h.div(button(h, { label: "Try again", variant: "primary", onPress: Message.Entered() }))],
          })
        if (!session) return h.main.class("p-8").children(waiting(h, "Opening Nisaba…"))
        const may = gate(session, route)
        if (may.show === "setup") return Setup(h, { key: "setup", props: { codeNeeded: session.setup_code_needed }, ...entered })
        if (may.show === "sign-in") return SignIn(h, { key: "sign-in", ...entered })
        if (may.show === "guest-elsewhere")
          return notice(h, {
            title: "Not part of what was shared",
            text: "The link you were given opens one paper.",
            href: Routes.Workspace.href({ params: { id: may.project } }),
            action: "Back to the paper",
          })
        // The same key at both addresses, so the list is not made twice while the address changes.
        const projects = () => Projects(h, { key: Routes.Projects.href(), props: { user: session.user! } })
        if (may.show === "home") return projects()
        const key = Routes.printPath(route)
        return Routes.match(route, {
          Projects: projects,
          Login: projects,
          Workspace: (route) => Workspace(h, { key, props: { route, session } }),
          Share: ({ params }) => GuestShareLink(h, { key, props: { token: params.token, session }, ...entered }),
          Invite: ({ params }) => Invite(h, { key, props: { token: params.token, session }, ...entered }),
          Reset: ({ params }) => ResetPassword(h, { key, props: { token: params.token }, ...entered }),
          Account: () => Account(h, { key, props: { user: session.user! }, ...entered }),
          Admin: () =>
            session.user!.is_admin
              ? Admin(h, { key, props: { user: session.user! } })
              : notice(h, { title: "Only for administrators", text: "Ask an administrator of this server to change accounts, packages or fonts." }),
          NotFound: () => notice(h, { title: "No such page", text: "The address may be mistyped, or what was here is gone." }),
        })
      }
      return withToasts(h, [liveRegions(h), screen()])
    },
  })
  .pipe(Component.provide(Toast.layer))
