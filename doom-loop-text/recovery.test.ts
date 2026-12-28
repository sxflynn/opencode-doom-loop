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

test("queued input waits during recovery, but steering takes precedence", () => {
  const recovery = createRecovery()
  recovery.enqueue("session", "user-1")
  recovery.deliver("session", "user-1")
  const task = recovery.current("session")
  recovery.enqueue("session", "queued", "queue")
  assert.equal(recovery.canResume("session", task!), true)
  recovery.changeDelivery("session", "queued", "steer")
  assert.equal(recovery.reserve("session", task), false)
  recovery.changeDelivery("session", "queued", "queue")
  assert.equal(recovery.reserve("session", task), true)
  recovery.deliver("session", "queued")
  assert.equal(recovery.current("session")?.promptID, "queued")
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

test("a reverted branch can rebind its delivered prompt without reviving stale recovery", () => {
  const recovery = createRecovery()
  recovery.enqueue("session", "old")
  recovery.deliver("session", "old")
  const old = recovery.current("session")
  recovery.enqueue("session", "abandoned")
  assert.equal(recovery.blockedReason("session", old), "newer user or goal input is pending")
  recovery.remove("session")
  assert.equal(recovery.blockedReason("session", old), "tracked prompt was replaced or cleared")
  assert.equal(recovery.blockedReason("session", undefined), "no tracked delivered prompt")

  recovery.reconcileDelivered("session", "edited")
  const edited = recovery.current("session")
  recovery.enqueue("session", "edited") // A delayed enqueue must not make a delivered prompt pending again.
  recovery.deliver("session", "edited")
  assert.equal(recovery.current("session"), edited)
  recovery.enqueue("session", "newer")
  recovery.reconcileDelivered("session", "edited")
  assert.equal(recovery.reserve("session", edited, true), false)
  recovery.deliver("session", "newer")
  assert.equal(recovery.reserve("session", edited, true), false)
  assert.equal(recovery.reserve("session", recovery.current("session")), true)
  assert.equal(
    recovery.blockedReason("session", recovery.current("session")),
    "recovery already used for this prompt",
  )
})
