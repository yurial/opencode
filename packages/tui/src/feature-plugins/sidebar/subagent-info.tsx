import { Plugin } from "@opencode/plugin/tui"
import { createMemo, Show } from "solid-js"

export function SidebarSubagentInfo(props: { context: Plugin.Context; sessionID: string }) {
  const theme = props.context.theme
  const session = createMemo(() => props.context.data.session.get(props.sessionID))
  const status = createMemo(() => props.context.data.session.status(props.sessionID))

  return (
    <Show when={session()?.parentID}>
      <box>
        <text fg={theme.text.base}>
          <b>Subagent</b>
        </text>
        <Show when={session()?.title}>
          <text fg={theme.text.muted}>{session()!.title}</text>
        </Show>
        <Show when={session()?.agent}>
          <text fg={theme.text.muted}>{`Agent: ${session()!.agent}`}</text>
        </Show>
        <Show when={session()?.model}>
          <text fg={theme.text.muted}>{`Model: ${session()!.model!.providerID}/${session()!.model!.id}`}</text>
        </Show>
        <text fg={theme.text.muted}>{`Status: ${status() === "running" ? "Running" : "Idle"}`}</text>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode.sidebar.subagent_info",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarSubagentInfo context={context} sessionID={props.sessionID} />,
    })
  },
})
