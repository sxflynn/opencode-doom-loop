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

  return {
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
      state.pending.add(promptID)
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
      if (!task || !canResume(sessionID, task) || (!allowRepeatedRecovery && task.attempts > 0)) return false
      task.attempts++
      return true
    },
  }
}
