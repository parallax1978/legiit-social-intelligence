import { Suspense } from "react";
import { ActionForm } from "@/components/admin/ActionForm";
import { PageFallback } from "@/components/admin/AdminFrame";
import { AdminHeading, Panel, Table, Td } from "@/components/admin/bits";
import { PolicySectionForm } from "@/components/admin/PolicySectionForm";
import { Tag } from "@/components/ui/Basics";
import { Input } from "@/components/ui/Field";
import { currentTime } from "@/lib/admin/clock";
import { PAUSE_KEYS, PAUSE_TEXT, getControls } from "@/lib/admin/controls";
import { AGENT_INTERVAL_MAX, AGENT_INTERVAL_MIN, displayValue, policySections, valueAt } from "@/lib/admin/policy-fields";
import { requireAdmin } from "@/lib/auth/actor";
import { dateTimeUTC } from "@/lib/format";
import { applyPresetAction, savePolicySectionAction, setAgentIntervalAction, setAgentPausedAction, setPauseAction } from "../actions";

export default function ControlsPage() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Controls />
    </Suspense>
  );
}

function stringValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" || typeof value === "string") return String(value);
  return "";
}

async function Controls() {
  const actor = await requireAdmin();
  const now = currentTime();
  const view = await getControls(actor, now);
  const sections = policySections();
  const presetName = view.presets.find((p) => p.current)?.name ?? "Custom";

  return (
    <div className="flex flex-col gap-8">
      <AdminHeading
        title="Controls"
        description={
          <>
            Current preset: <span className="font-medium text-fg">{presetName}</span>. Changes apply to new work within about 15 seconds; work already running finishes with the settings it started with.
          </>
        }
      />

      <Panel title="Pauses" description="Stop spending at once. Pauses survive preset changes and are lifted only here.">
        <ul className="flex flex-col divide-y divide-line">
          {PAUSE_KEYS.map((key) => {
            const on = view.policy.pauses[key];
            return (
              <li key={key} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 max-w-2xl">
                  <p className="flex items-center gap-2 font-medium text-fg">
                    {PAUSE_TEXT[key].label} {on ? <Tag tone="caution">On</Tag> : <Tag>Off</Tag>}
                  </p>
                  <p className="mt-0.5 text-small text-muted">{PAUSE_TEXT[key].detail}</p>
                </div>
                <ActionForm
                  action={setPauseAction}
                  hidden={{ pause: key, value: on ? "off" : "on" }}
                  label={on ? "Lift pause" : "Pause"}
                  variant={on ? "primary" : "danger"}
                  confirm={on ? undefined : `${PAUSE_TEXT[key].label}?`}
                />
              </li>
            );
          })}
        </ul>
        <h3 className="mt-6 text-small font-medium text-muted">Each agent</h3>
        <ul className="mt-2 grid gap-2 md:grid-cols-2">
          {view.agents.map((a) => (
            <li key={a.key} className="flex items-center justify-between gap-4 rounded-md border border-line px-3 py-2">
              <span className="min-w-0">
                <span className="block truncate text-[0.9375rem] text-fg">{a.name}</span>
                <span className="text-small text-subtle">
                  {a.category === "lens" ? "Research lens" : "System agent"}
                  {a.paid ? "" : " · free"}
                  {!a.enabled ? " · switched off" : a.paused ? " · paused" : ""}
                </span>
              </span>
              <ActionForm action={setAgentPausedAction} hidden={{ agent: a.key, paused: a.paused ? "0" : "1" }} label={a.paused ? "Resume" : "Pause"} variant={a.paused ? "primary" : "secondary"} />
            </li>
          ))}
        </ul>
      </Panel>

      {view.pauses.length > 0 ? (
        <Panel title="In force now">
          <ul className="flex flex-col gap-1.5 text-small">
            {view.pauses.map((p) => (
              <li key={p.key}>
                <span className="font-medium text-fg">{p.label}</span>
                {p.since ? ` since ${dateTimeUTC(p.since)}` : ""}
                {p.by ? ` by ${p.by}` : ""}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel title="Presets" description="A preset replaces every setting below and the agent schedules. Pauses are kept as they are.">
        <div className="grid gap-4 lg:grid-cols-3">
          {view.presets.map((p) => (
            <div key={p.key} className="flex flex-col gap-3 rounded-md border border-line p-4">
              <div>
                <p className="flex items-center gap-2 text-item text-fg">
                  {p.name} {p.current ? <Tag tone="accent">In force</Tag> : null}
                </p>
                <p className="mt-1 text-small text-muted">{p.summary}</p>
              </div>
              {p.changes.length === 0 && p.intervalChanges.length === 0 ? (
                <p className="text-small text-subtle">Applying it changes nothing: every setting already matches.</p>
              ) : (
                <details className="text-small">
                  <summary className="cursor-pointer font-medium text-fg">
                    Applying it changes {p.changes.length} setting{p.changes.length === 1 ? "" : "s"}
                    {p.intervalChanges.length > 0 ? ` and ${p.intervalChanges.length} agent schedule${p.intervalChanges.length === 1 ? "" : "s"}` : ""}
                  </summary>
                  <ul className="mt-2 flex max-h-72 flex-col gap-1 overflow-y-auto text-muted">
                    {p.changes.map((c) => (
                      <li key={c.path}>
                        {c.label}: <span className="nums">{displayValue(c.from)}</span> → <span className="nums text-fg">{displayValue(c.to)}</span>
                      </li>
                    ))}
                    {p.intervalChanges.map((c) => (
                      <li key={`agent-${c.key}`}>
                        {c.name}: every <span className="nums">{c.from}</span> → <span className="nums text-fg">{c.to}</span> minutes
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <div className="mt-auto">
                <ActionForm action={applyPresetAction} hidden={{ preset: p.key }} label={`Apply ${p.name}`} variant={p.current ? "secondary" : "primary"} confirm={`Apply the ${p.name} preset? Every setting and agent schedule changes; pauses stay as they are.`} />
              </div>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="Agent schedules" description={`How often each agent runs, in minutes (${AGENT_INTERVAL_MIN} to ${AGENT_INTERVAL_MAX.toLocaleString("en-US")}). Lens agents run inside topic sweeps; this is how long a topic waits before that lens looks at it again.`}>
        <Table head={["Agent", "Every", "Preset value", "Change"]}>
          {view.agents.map((a) => (
            <tr key={a.key}>
              <Td>
                {a.name}
                <span className="block text-small text-subtle">{a.key}</span>
              </Td>
              <Td nums>{a.intervalMinutes} min</Td>
              <Td nums>{a.presetIntervalMinutes === null ? "—" : `${a.presetIntervalMinutes} min`}</Td>
              <Td>
                <ActionForm action={setAgentIntervalAction} hidden={{ agent: a.key }} label="Save">
                  <label className="sr-only" htmlFor={`interval-${a.key}`}>
                    Minutes between runs of {a.name}
                  </label>
                  <Input id={`interval-${a.key}`} name="minutes" type="number" min={AGENT_INTERVAL_MIN} max={AGENT_INTERVAL_MAX} step={1} defaultValue={a.intervalMinutes} required className="nums h-8 w-28" />
                </ActionForm>
              </Td>
            </tr>
          ))}
        </Table>
      </Panel>

      <section className="flex flex-col gap-3">
        <h2 className="text-section text-fg">Settings</h2>
        <p className="text-muted">Grouped by what they control. Saving a group switches the preset to Custom. Every value is checked against its allowed range before it is stored.</p>
        {sections.map((s) => (
          <details key={s.key} className="group rounded-lg border border-line bg-surface">
            <summary className="flex cursor-pointer list-none items-start justify-between gap-6 px-5 py-4">
              <span className="min-w-0">
                <span className="block text-item text-fg">{s.title}</span>
                <span className="mt-0.5 block text-small text-muted">{s.description}</span>
              </span>
              <span aria-hidden="true" className="mt-1 text-small text-muted group-open:hidden">
                Show
              </span>
              <span aria-hidden="true" className="mt-1 hidden text-small text-muted group-open:inline">
                Hide
              </span>
            </summary>
            <div className="border-t border-line px-5 py-5">
              <PolicySectionForm section={s} values={Object.fromEntries(s.fields.map((f) => [f.path, stringValue(valueAt(view.policy, f.path))]))} action={savePolicySectionAction} />
            </div>
          </details>
        ))}
      </section>

      <Panel title="Change history" description="Who changed what, newest first.">
        <Table head={["When (UTC)", "Who", "What"]} empty={view.audit.length === 0 ? "No changes recorded yet." : undefined}>
          {view.audit.map((e) => (
            <tr key={e.id}>
              <Td nums>{dateTimeUTC(e.at)}</Td>
              <Td className="text-muted">{e.who}</Td>
              <Td>{e.what}</Td>
            </tr>
          ))}
        </Table>
      </Panel>
    </div>
  );
}
