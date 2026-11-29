import { render } from "solid-js/web"
import { App } from "./app/App"
import { loadDisplayFont } from "./app/fonts"
import { startSession } from "./app/session"
import { keepShell } from "./app/shell"
import "./app/theme"
import "./app/style.css"

startSession()
render(() => <App />, document.getElementById("app")!)
loadDisplayFont()
keepShell()
