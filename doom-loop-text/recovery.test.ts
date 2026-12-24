import assert from "node:assert/strict"
import test from "node:test"
import { createRecovery } from "./recovery.ts"

test("allows one recovery per delivered user prompt, independent of assistant messages", () => {
  const recovery = createRecovery()
  assert.equal(recovery.reserve("session", recovery.current("session")), false)
  recovery.enqueue("session", "user-1")
  assert.equal(recovery.current("session"), undefined)
  recovery.deliver("session", "user-1")

  const task = recovery.current("session")
  assert.equal(recovery.reserve("session", task), true)
  recovery.deliver("session", "synthetic-recovery")
  assert.equal(recovery.reserve("session", recovery.current("session")), false)

  recovery.enqueue("session", "user-2")
  recovery.deliver("session", "user-2")
  assert.equal(recovery.reserve("session", task), false)
  assert.equal(recovery.reserve("session", recovery.current("session")), true)
})

test("queued user input takes precedence, and cancelling it restores eligibility", () => {
  const recovery = createRecovery()
  recovery.enqueue("session", "user-1")
  recovery.deliver("session", "user-1")
  const task = recovery.current("session")
  recovery.enqueue("session", "queued")
  assert.equal(recovery.reserve("session", task), false)
  recovery.cancel("session", "queued")
  assert.equal(recovery.reserve("session", task), true)
})

test("sessions and deleted state are independent", () => {
  const recovery = createRecovery()
  for (const session of ["first", "second"]) {
    recovery.enqueue(session, "user")
    recovery.deliver(session, "user")
  }
  const deletedTask = recovery.current("first")
  recovery.remove("first")
  assert.equal(recovery.reserve("first", deletedTask), false)
  assert.equal(recovery.reserve("second", recovery.current("second")), true)
})
