/** The two page frames outside the workspace: one narrow column, and the wide one with a header. */
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import type { User } from "../../api/api.gen"
import { Routes } from "../Router"
import { link } from "./controls"
import logo from "./nisaba-logo.webp"

export const logoImage = <M>(h: Html.H<M>, size: "small" | "large") =>
  h.img.class("rounded-full", size === "large" ? "size-24" : "size-7").attrs({ src: logo, alt: "", width: size === "large" ? "96" : "28", height: size === "large" ? "96" : "28" })

export const column = <M, C extends View.Children<M>>(h: Html.H<M>, o: { title: string; paper?: boolean; children: C }) =>
  h.main.class("mx-auto flex min-h-dvh w-full max-w-[29rem] flex-col gap-5 px-6 pt-[max(2rem,14vh)] pb-16 max-tablet:px-4").children(
    logoImage(h, "large"),
    h.h1
      .class(o.paper ? "font-paper text-paper font-semibold" : "font-paper text-heading font-semibold", "break-words")
      .attr("tabindex", "-1")
      .children(o.title),
    ...o.children,
  )

export const page = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  o: { user: User; current: "projects" | "admin" | "account"; children: C; narrow?: boolean },
) => {
  const item = (id: string, label: string, href: string) =>
    h.a
      .class("rounded-control px-2 py-1 hover:bg-sunken aria-[current=page]:font-bold pointer-coarse:py-3")
      .attrs({ href, "aria-current": o.current === id ? "page" : undefined })
      .children(label)
  return h.div.class("min-h-dvh").children(
    h.header.class("flex h-12 items-center gap-2 border-b border-line bg-surface px-6 max-tablet:px-4").children(
      logoImage(h, "small"),
      h.span.class("mr-2 font-paper text-title font-semibold").children("Nisaba"),
      h.nav
        .class("flex flex-1 items-center gap-1")
        .attr("aria-label", "Main")
        .children(
          item("projects", "Projects", Routes.Projects.href()),
          o.user.is_admin && item("admin", "Accounts", Routes.Admin.href()),
          h.span.class("flex-1"),
          item("account", o.user.name, Routes.Account.href()),
        ),
    ),
    h.main.class("mx-auto w-full px-6 py-8 max-tablet:px-4", o.narrow ? "max-w-[43rem]" : "max-w-[75rem]").children(...o.children),
  )
}
export const heading = <M>(h: Html.H<M>, text: string) =>
  h.h1.class("font-paper text-heading font-semibold break-words").attr("tabindex", "-1").children(text)

/** One sentence and a way on, for a project or a page that is not there. */
export const notice = <M>(h: Html.H<M>, o: { title: string; text?: string; href?: string; action?: string }) =>
  column(h, {
    title: o.title,
    children: [o.text && h.p(o.text), h.p(link(h, { href: o.href ?? Routes.Projects.href(), label: o.action ?? "Back to projects" }))],
  })
