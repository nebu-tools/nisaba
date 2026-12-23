import "./styles.css"
import { Effect, Layer } from "effect"
import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { App } from "./ui/App"
import { Routes } from "./ui/Router"
import { applyAppearance } from "./ui/shared/appearance"
import { loadPrefs } from "./workspace/prefs"

applyAppearance(loadPrefs())
BrowserHost.mount(App, Router.props(Routes), document.getElementById("app")!).pipe(
  Layer.provide(BrowserRouter.layer({ routes: Routes, restore: false })),
  // The view helpers take children with any requirement, which hides that `App` provides them all.
  (main) => Layer.launch(main as Layer.Layer<never>),
  Effect.runFork,
)
