/** Every address of the app. Its own file, because screens link to each other through it. */
import { Schema } from "effect"
import { Route, Router } from "effect/ui"

export const Routes = Route.union({
  Projects: Route.make("/"),
  Workspace: Route.make("/p/:id", {
    params: { id: Schema.String },
    search: { file: Schema.optional(Schema.String), entry: Schema.optional(Schema.String) },
  }),
  Share: Route.make("/s/:token", { params: { token: Schema.String } }),
  Invite: Route.make("/invite/:token", { params: { token: Schema.String } }),
  Reset: Route.make("/reset/:token", { params: { token: Schema.String } }),
  Account: Route.make("/account"),
  Admin: Route.make("/admin"),
  /** Old links and habits lead here. Nothing lives at it: people sign in wherever they are. */
  Login: Route.make("/login"),
  NotFound: Route.make("/*"),
})
export type AppRoute = typeof Routes.Type
export const Go = Router.navigable(Routes)
