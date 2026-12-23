import { it, vi, expect } from "vitest"
import { LoroDoc } from "loro-crdt/nodejs"
import { SyncClient } from "./client"
import { encode, decode, Close, type Frame } from "./frames"
vi.mock("../loro", () => import("loro-crdt/nodejs"))
it("freezes on disconnect and reconciles lost acknowledgements without echo", async () => {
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
  expect(client.status()).toMatchObject({ access: "read", changes: "unsent" })
  client.retryNow()
  await Promise.resolve()
  welcome()
  const next = sent[1]!
  if (next.type !== "update") throw Error()
  server.import(next.update)
  expect(server.getText("test").toString()).toBe("one two")
  receive({ type: "ack", version: server.oplogVersion().encode() })
  expect(client.status().changes).toBe("saved")
  client.stop()
})
