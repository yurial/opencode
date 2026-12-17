import type { DialogContext } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import type { ToastContext } from "../ui/toast"
import { errorMessage } from "../util/error"

/** The part of the SDK client the dump command calls. */
export interface DumpRequestClient {
  readonly experimental: {
    readonly requestDump: {
      readonly create: (input: { readonly sessionID: string; readonly path: string }) => Promise<{
        readonly path: string
        readonly bytes: number
      }>
    }
  }
}

/**
 * The session "Dump last request" command's flow: ask for a file path, then have the server rebuild
 * the body of the session's last main LLM request from current state (no provider call) and write
 * it to `path`. Paths follow open(2) semantics: a relative path resolves against the Location
 * directory and an absolute path is used as-is anywhere the server can write; any path containing ~
 * is rejected. Errors also cover an unknown session and a session without a completed model step.
 */
export function openDumpRequest(deps: {
  dialog: DialogContext
  toast: ToastContext
  api: DumpRequestClient
  sessionID: string
}) {
  deps.dialog.replace(() => (
    <DialogPrompt
      title="Dump last request"
      placeholder="request.json"
      onConfirm={(value) => {
        const path = value.trim()
        if (path === "") {
          deps.dialog.clear()
          return
        }
        deps.api.experimental.requestDump
          .create({ sessionID: deps.sessionID, path })
          .then((result) => {
            deps.toast.show({
              title: "Request dumped",
              message: `${result.path} (${result.bytes} bytes)`,
              variant: "success",
            })
          })
          .catch((error: unknown) => {
            // A rejected call must surface as a toast: keymap dispatch swallows async errors.
            deps.toast.show({
              title: "Failed to dump request",
              message: errorMessage(error),
              variant: "error",
            })
          })
        deps.dialog.clear()
      }}
      onCancel={() => deps.dialog.clear()}
    />
  ))
}
