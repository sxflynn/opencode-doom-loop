export const recoveryMessage =
  "[doom-loop] Resume the user's task from the checkpoint or the work already completed. Take the smallest unfinished action supported by the recorded evidence now. If a missing fact blocks it, make one targeted tool call to check it. If the task is complete or blocked, report the result or blocker."

export type RecoveryPrompt = { promptID: string; attempts: number }
type State = { pending: Set<string>; task?: RecoveryPrompt }

const maxSessions = 500
const maxPendingPrompts = 100

export function createRecovery() {
  const sessions = new Map<string, State>()

  function canResume(sessionID: string, task: RecoveryPrompt) {
    const state = sessions.get(sessionID)
    return state?.task === task && state.pending.size === 0
  }

  function blockedReason(sessionID: string, task: RecoveryPrompt | undefined, allowRepeatedRecovery = false) {
    const state = sessions.get(sessionID)
    if (!task) return "no tracked delivered prompt"
    if (state?.task !== task) return "tracked prompt was replaced or cleared"
    if (state.pending.size) return "newer user or goal input is pending"
    if (!allowRepeatedRecovery && task.attempts > 0) return "recovery already used for this prompt"
  }

  return {
    blockedReason,
    // Only call with a real user/goal message already present in OpenCode's active context.
    reconcileDelivered(sessionID: string, promptID: string) {
      const state = sessions.get(sessionID) ?? { pending: new Set<string>() }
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
    enqueue(sessionID: string, promptID: string) {
      const state = sessions.get(sessionID) ?? { pending: new Set<string>() }
      sessions.delete(sessionID)
      sessions.set(sessionID, state)
      if (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value!)
      if (state.pending.size >= maxPendingPrompts) {
        // Fail closed until a tracked new prompt is delivered.
        state.pending.clear()
        state.task = undefined
      }
      if (state.task?.promptID !== promptID) state.pending.add(promptID)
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
