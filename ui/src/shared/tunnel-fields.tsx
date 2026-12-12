import { Input } from "@/components/ui/input";
import { Field } from "@/workspace/kit";

export interface TunnelAdvancedDraft {
  hostKey: string;
  sshPort: string;
  timeoutMilliseconds: string;
}

export const tunnelTimeoutError = (value: string) =>
  /^\d+$/.test(value) && Number(value) >= 1_000 && Number(value) <= 300_000
    ? null
    : "Use a whole number from 1000 to 300000 milliseconds.";

export const tunnelPortError = (sshPort: string) =>
  /^\d+$/.test(sshPort) && Number(sshPort) >= 1 && Number(sshPort) <= 65535
    ? null
    : "Use a whole port number from 1 to 65535.";

/** Shared by enrollment and independent SSH tunnel configuration. Paths belong to the GUI host. */
export function TunnelAdvancedFields({ value, onChange, showErrors = false }: {
  value: TunnelAdvancedDraft;
  onChange: (value: TunnelAdvancedDraft) => void;
  showErrors?: boolean;
}) {
  const portError = showErrors ? tunnelPortError(value.sshPort) : null;
  return <div className="grid gap-4">
    <Field label="SSH host public key file" htmlFor="tunnel-host-key" description="Path on the machine running canonfig ui.">
      <Input id="tunnel-host-key" value={value.hostKey} onChange={(event) => onChange({ ...value, hostKey: event.target.value })} spellCheck={false} autoComplete="off" />
    </Field>
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="SSH port" htmlFor="tunnel-ssh-port" error={portError}>
        <Input id="tunnel-ssh-port" inputMode="numeric" value={value.sshPort} onChange={(event) => onChange({ ...value, sshPort: event.target.value })} aria-invalid={!!portError} aria-describedby={portError ? "tunnel-ssh-port-note" : undefined} />
      </Field>
      <TunnelTimeoutField value={value.timeoutMilliseconds} onChange={(timeoutMilliseconds) => onChange({ ...value, timeoutMilliseconds })} showErrors={showErrors} />
    </div>
  </div>;
}

export function TunnelTimeoutField({ value, onChange, showErrors = false, optional = false }: { value: string; onChange: (value: string) => void; showErrors?: boolean; optional?: boolean }) {
  const error = showErrors && !(optional && value === "") ? tunnelTimeoutError(value) : null;
  return <Field label="Connect timeout (ms)" htmlFor="tunnel-timeout" description={optional ? "1000 to 300000 ms, or blank for the saved timeout." : "1000 to 300000 ms."} error={error}>
    <Input id="tunnel-timeout" inputMode="numeric" value={value} onChange={(event) => onChange(event.target.value)} aria-invalid={!!error} aria-describedby="tunnel-timeout-note" />
  </Field>;
}
