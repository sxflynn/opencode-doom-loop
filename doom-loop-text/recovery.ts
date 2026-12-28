export const recoveryMessage =
  "[doom-loop] Resume the user's task from the checkpoint or the work already completed. Take the smallest unfinished action supported by the recorded evidence now. If a missing fact blocks it, make one targeted tool call to check it. If the task is complete or blocked, report the result or blocker."

export type RecoveryPrompt = { promptID: string; attempts: number }
type Delivery = "queue" | "steer"
type State = { pending: Map<string, Delivery>; task?: RecoveryPrompt }

const maxSessions = 500
const maxPendingPrompts = 100

export function createRecovery() {
  const sessions = new Map<string, State>()

  function hasPendingSteer(state: State) {
    return Array.from(state.pending.values()).includes("steer")
  }

  function canResume(sessionID: string, task: RecoveryPrompt) {
    const state = sessions.get(sessionID)
    return state?.task === task && !hasPendingSteer(state)
  }

  function blockedReason(
    sessionID: string,
    task: RecoveryPrompt | undefined,
    allowRepeatedRecovery = false,
  ) {
    const state = sessions.get(sessionID)
    if (!task) return "no tracked delivered prompt"
    if (state?.task !== task) return "tracked prompt was replaced or cleared"
    if (hasPendingSteer(state)) return "newer user or goal input is pending"
    if (!allowRepeatedRecovery && task.attempts > 0) return "recovery already used for this prompt"
    return undefined
  }

  return {
    blockedReason,
    hasQueued(sessionID: string) {
      return Array.from(sessions.get(sessionID)?.pending.values() ?? []).includes("queue")
    },
    // Only call with a real user/goal message already present in OpenCode's active context.
    reconcileDelivered(sessionID: string, promptID: string) {
      const state = sessions.get(sessionID) ?? { pending: new Map<string, Delivery>() }
      if (state.task?.promptID === promptID) {
        state.pending.delete(promptID)
        return
      }
      if (state.task && !state.pending.has(promptID)) return
      state.pending.delete(promptID)
      state.task = { promptID, attempts: 0 }
      sessions.delete(sessionID)
      sessions.set(sessionID, state)
      if (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value!)
    },
    enqueue(sessionID: string, promptID: string, delivery: Delivery = "steer") {
      const state = sessions.get(sessionID) ?? { pending: new Map<string, Delivery>() }
      sessions.delete(sessionID)
      sessions.set(sessionID, state)
      if (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value!)
      if (state.pending.size >= maxPendingPrompts) {
        // Fail closed until a tracked new prompt is delivered.
        state.pending.clear()
        delete state.task
      }
      if (state.task?.promptID !== promptID) state.pending.set(promptID, delivery)
    },
    changeDelivery(sessionID: string, promptID: string, delivery: Delivery) {
      const pending = sessions.get(sessionID)?.pending
      if (pending?.has(promptID)) pending.set(promptID, delivery)
    },
    deliver(sessionID: string, promptID: string) {
      const state = sessions.get(sessionID)
      if (state?.pending.delete(promptID)) state.task = { promptID, attempts: 0 }
    },
    cancel(sessionID: string, promptID: string) {
      sessions.get(sessionID)?.pending.delete(promptID)
    },
    remove(sessionID: string) {
      sessions.delete(sessionID)
    },
    current(sessionID: string) {
      return sessions.get(sessionID)?.task
    },
    canResume,
    reserve(sessionID: string, task: RecoveryPrompt | undefined, allowRepeatedRecovery = false) {
      if (!task || blockedReason(sessionID, task, allowRepeatedRecovery)) return false
      task.attempts++
      return true
    },
  }
}
