import { it, vi, expect } from "vitest"
import { LoroDoc } from "loro-crdt/nodejs"
import { SyncClient } from "./client"
import { encode, decode, Close, type Frame } from "./frames"
vi.mock("../loro", () => import("loro-crdt/nodejs"))
it("stays writable during brief reconnects and reconciles buffered edits without echo", async () => {
  const server = new LoroDoc(),
    sent: Frame[] = []
  const socket = { readyState: 1, send: (m: Uint8Array) => sent.push(decode(m)), close: vi.fn() } as unknown as WebSocket
  const client = new SyncClient({ socket: () => socket, now: () => 1, setTimeout: () => 0, clearTimeout: () => {} })
  const receive = (f: Frame) => socket.onmessage!.call(socket, { data: encode(f).buffer } as MessageEvent)
  const welcome = () => receive({ type: "welcome", version: server.oplogVersion().encode(), catchUp: server.export({ mode: "update" }) })
  client.start("epoch")
  await Promise.resolve()
  expect(client.status().access).toBe("read")
  welcome()
  const text = client.doc.getText("test")
  text.insert(0, "one")
  client.doc.commit()
  text.insert(3, " two")
  client.doc.commit()
  expect(sent.length).toBe(1)
  const update = sent[0]!
  if (update.type !== "update") throw Error()
  server.import(update.update)
  socket.onclose!.call(socket, { code: Close.lost, reason: "" } as CloseEvent)
  // Still writable while reconnecting so typing isn't interrupted; local edits buffer until reconnect.
  expect(client.status()).toMatchObject({ access: "write", changes: "unsent", link: { kind: "reconnecting" } })
  text.insert(7, " three")
  client.doc.commit()
  client.retryNow()
  await Promise.resolve()
  welcome()
  const next = sent[1]!
  if (next.type !== "update") throw Error()
  server.import(next.update)
  expect(server.getText("test").toString()).toBe("one two three")
  receive({ type: "ack", version: server.oplogVersion().encode() })
  expect(client.status().changes).toBe("saved")

  // Demotion (4003) and ended connections still become read-only immediately.
  socket.onclose!.call(socket, { code: Close.forbidden, reason: "read-only" } as CloseEvent)
  expect(client.status()).toMatchObject({ access: "read", demoted: true })
  client.retryNow()
  await Promise.resolve()
  socket.onclose!.call(socket, { code: Close.signedOut, reason: "signed out" } as CloseEvent)
  expect(client.status()).toMatchObject({ access: "read", link: { kind: "ended", why: "signed-out" } })
  client.stop()
})
