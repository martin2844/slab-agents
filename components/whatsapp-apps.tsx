"use client";
import { useState } from "react";
import { formatDateTime } from "@/lib/utils";
import { api } from "@/lib/client-api";
import { Button } from "@/components/ui/button";

type Apps = {
  callbacks: string[];
  apps: {
    id: string;
    name: string;
    per_minute: number;
    callback: string | null;
    schedule: string | null;
    commands: string;
    account: string;
  }[];
  history: {
    id: string;
    name: string;
    kind: string;
    status: string;
    created: number;
  }[];
};
function scheduleLabel(schedule: string) {
  const { zone, start, end, weekdays } = JSON.parse(schedule);
  return [zone, start + "–" + end, weekdays ? "Mon–Fri" : "Daily"].join(" · ");
}
const url = "/api/integrations/whatsapp/apps";
const field = "mt-1 w-full rounded-md border bg-background px-2 py-2 text-sm";
export function WhatsAppApps({ connected }: { connected: boolean }) {
  const [data, setData] = useState<Apps>();
  const [credentials, setCredentials] = useState<{
    key: string;
    secret: string | null;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [hook, setHook] = useState("");
  async function run(init?: RequestInit) {
    setBusy(true);
    setError("");
    try {
      if (init) {
        const result = await api<{ key: string; secret: string | null }>(
          url,
          init,
        );
        if (init.method === "POST") setCredentials(result);
        else setCredentials(undefined);
      }
      setData(await api<Apps>(url));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load applications.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      aria-label="WhatsApp API"
      className="space-y-3 border-t pt-4 text-sm"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Messaging API</h3>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void run()}
        >
          {data ? "Refresh" : "Manage keys"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Applications can send direct text messages without agent approval.
        Reserve commands to route matching messages to the application instead
        of auto replies.
      </p>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {credentials && (
        <div role="status" className="space-y-2 bg-muted p-3">
          <strong>Copy now. These credentials appear only once.</strong>
          <p>API key</p>
          <code className="block break-all select-all">{credentials.key}</code>
          {credentials.secret && (
            <>
              <p>Webhook secret</p>
              <code className="block break-all select-all">
                {credentials.secret}
              </code>
            </>
          )}
          <Button
            type="button"
            variant="outline"
            onClick={() => setCredentials(undefined)}
          >
            Done
          </Button>
        </div>
      )}
      {data && (
        <>
          {data.apps.map((a) => (
            <div
              key={a.id}
              className="flex items-start justify-between gap-3 border-b py-2"
            >
              <div className="min-w-0 break-all">
                <strong>{a.name}</strong> · {a.per_minute}/min
                <p className="text-xs text-muted-foreground">
                  {a.account} {a.callback} {a.commands}{" "}
                  {a.schedule && scheduleLabel(a.schedule)}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      "Revoke this key and cancel its pending jobs?",
                    )
                  )
                    void run({
                      method: "DELETE",
                      body: JSON.stringify({ id: a.id }),
                    });
                }}
              >
                Revoke
              </Button>
            </div>
          ))}
          {connected && (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void run({
                  method: "POST",
                  body: JSON.stringify({
                    name: f.get("name"),
                    perMinute: Number(f.get("limit")),
                    callback: hook,
                    schedule: f.get("zone")
                      ? {
                          zone: f.get("zone"),
                          start: Number(f.get("start")),
                          end: Number(f.get("end")),
                          weekdays: f.has("weekdays"),
                        }
                      : undefined,
                    commands: String(f.get("commands") ?? "")
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  }),
                });
              }}
            >
              <div className="grid grid-cols-[1fr_7rem] gap-3">
                <label>
                  Application
                  <input
                    required
                    maxLength={80}
                    name="name"
                    className={field}
                  />
                </label>
                <label>
                  Per minute
                  <input
                    className={field}
                    type="number"
                    min={1}
                    max={60}
                    defaultValue={10}
                    name="limit"
                    required
                  />
                </label>
              </div>
              <label className="block">
                Signed callback
                <select
                  className={field}
                  value={hook}
                  onChange={(e) => setHook(e.target.value)}
                >
                  <option value="">Send only</option>
                  {data.callbacks.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              {hook && (
                <label className="block">
                  Incoming commands
                  <input
                    className={field}
                    name="commands"
                    placeholder="JOIN *, STOP"
                  />
                  <span className="text-xs text-muted-foreground">
                    Separate with commas. * matches one code. The callback must
                    also authorize each outbound send.
                  </span>
                </label>
              )}
              <details>
                <summary className="cursor-pointer">
                  Delivery hours (optional)
                </summary>
                <label className="mt-2 block">
                  Time zone
                  <input
                    name="zone"
                    className={field}
                    placeholder="Europe/London"
                  />
                </label>
                <p className="text-xs text-muted-foreground">
                  Leave empty to send at any time. The end hour is exclusive.
                </p>
                <div className="my-2 grid grid-cols-2 gap-3">
                  <label>
                    Start hour
                    <input
                      type="number"
                      min={0}
                      max={23}
                      name="start"
                      defaultValue={9}
                      className={field}
                    />
                  </label>
                  <label>
                    End hour
                    <input
                      type="number"
                      min={1}
                      max={24}
                      name="end"
                      defaultValue={18}
                      className={field}
                    />
                  </label>
                </div>
                <label>
                  <input type="checkbox" name="weekdays" /> Monday to Friday
                  only
                </label>
              </details>
              <Button disabled={busy} type="submit">
                Create API key
              </Button>
            </form>
          )}
          <details>
            <summary className="cursor-pointer">Recent activity</summary>
            {data.history.map((h) => (
              <p key={h.id} className="py-1 text-xs">
                {formatDateTime(h.created)} · {h.name} · {h.kind} · {h.status}
              </p>
            ))}
          </details>
        </>
      )}
    </section>
  );
}
