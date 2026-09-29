/**
 * Control panel: container lifecycle and image swapping.
 *
 * The design principle is that nothing destructive happens on one click. Every
 * action shows the exact command first and requires a second, explicit
 * confirmation, because the machines this talks to are usually serving traffic
 * and a mis-click costs someone's in-flight work.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { DockerContainer, NodeSnapshot } from "@sparktop/core";
import { shortImage } from "@sparktop/core";
import { useModalFocus } from "../lib/useModalFocus";
import { Badge, Card } from "./primitives";

interface ControlStatus {
  enabled: boolean;
  tokenRequired: boolean;
}

interface ImageRow {
  repository: string;
  tag: string;
  id: string;
  size: string;
  created: string;
}

interface SwapPlan {
  container: string;
  fromImage: string;
  toImage: string;
  strategy: "compose" | "recreate";
  steps: string[];
  warnings: string[];
}

/**
 * One action awaiting confirmation.
 *
 * `requestId` is minted when the confirmation opens, not when Confirm is
 * pressed, so that a double click, a retry after a dropped connection, or the
 * same confirmation sent twice all carry one key: the server then replays the
 * first answer instead of stopping or recreating the container a second time.
 */
type Pending =
  | { kind: "action"; nodeId: string; container: string; action: "start" | "stop" | "restart"; command: string; requestId: string }
  | { kind: "swap"; nodeId: string; plan: SwapPlan; requestId: string };

export function ControlsView({ nodes }: { nodes: NodeSnapshot[] }) {
  const [status, setStatus] = useState<ControlStatus | null>(null);
  const [images, setImages] = useState<Record<string, ImageRow[]>>({});
  const [pending, setPending] = useState<Pending | null>(null);
  /** `nodeId|container` of the request in flight, so only that row waits. */
  const [planning, setPlanning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Mirrors `busy` synchronously, for the double click that beats a re-render. */
  const running = useRef(false);
  const [log, setLog] = useState<{ ok: boolean; text: string }[]>([]);

  useEffect(() => {
    void fetch("/api/control")
      .then((r) => r.json())
      .then(setStatus)
      .catch(() => setStatus({ enabled: false, tokenRequired: false }));
  }, []);

  const loadImages = useCallback(async (nodeId: string) => {
    try {
      const r = await fetch(`/api/nodes/${encodeURIComponent(nodeId)}/images`);
      const d = (await r.json()) as { images?: ImageRow[] };
      setImages((prev) => ({ ...prev, [nodeId]: d.images ?? [] }));
    } catch {
      setImages((prev) => ({ ...prev, [nodeId]: [] }));
    }
  }, []);

  const note = (ok: boolean, text: string) =>
    setLog((l) => [{ ok, text }, ...l].slice(0, 6));

  /** Ask the server what an action would do, without doing it. */
  async function previewAction(nodeId: string, container: string, action: "start" | "stop" | "restart") {
    const what = `${action[0]!.toUpperCase()}${action.slice(1)} ${container}`;
    setPlanning(`${nodeId}|${container}`);
    try {
      const r = await fetch(`/api/nodes/${encodeURIComponent(nodeId)}/container`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ container, action, dryRun: true }),
      });
      const d = (await r.json()) as { command?: string; error?: string };
      if (d.error || !r.ok) return note(false, `${what} — ${d.error ?? `Request failed (${r.status})`}`);
      setPending({ kind: "action", nodeId, container, action, command: d.command ?? "", requestId: crypto.randomUUID() });
    } catch (e) {
      note(false, `${what} — ${(e as Error).message}`);
    } finally {
      setPlanning(null);
    }
  }

  async function previewSwap(nodeId: string, container: string, image: string) {
    const what = `Swap ${container} to ${image}`;
    setPlanning(`${nodeId}|${container}`);
    try {
      const r = await fetch(`/api/nodes/${encodeURIComponent(nodeId)}/swap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ container, image }),
      });
      const d = (await r.json()) as { plan?: SwapPlan; error?: string };
      if (d.error || !d.plan) return note(false, `${what} — ${d.error ?? "Could not build a plan"}`);
      setPending({ kind: "swap", nodeId, plan: d.plan, requestId: crypto.randomUUID() });
    } catch (e) {
      note(false, `${what} — ${(e as Error).message}`);
    } finally {
      setPlanning(null);
    }
  }

  async function confirm() {
    if (!pending) return;
    /*
     * The disabled button is a re-render away from catching a second click, and
     * `busy` state is not yet updated when the second one arrives in the same
     * tick. The ref is set synchronously, so a double click is refused here
     * rather than being sent twice and left for the server to deduplicate.
     */
    if (running.current) return;
    running.current = true;
    setBusy(true);
    // The log entry names the action it refers to: several nodes and
    // containers share one list, so a bare "Done." says nothing about which
    // command was the one that ran.
    const what =
      pending.kind === "action"
        ? `${pending.action[0]!.toUpperCase()}${pending.action.slice(1)} ${pending.container}`
        : `Swap ${pending.plan.container} to ${pending.plan.toImage}`;
    try {
      const url =
        pending.kind === "action"
          ? `/api/nodes/${encodeURIComponent(pending.nodeId)}/container`
          : `/api/nodes/${encodeURIComponent(pending.nodeId)}/swap`;
      const body =
        pending.kind === "action"
          ? { container: pending.container, action: pending.action }
          : { container: pending.plan.container, image: pending.plan.toImage, apply: true };
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": pending.requestId },
        body: JSON.stringify(body),
      });
      const d = (await r.json()) as { ok?: boolean; applied?: boolean; error?: string; stderr?: string };
      const ok = d.ok ?? d.applied ?? false;
      const detail = d.error ?? d.stderr;
      // A replayed answer means this request was a repeat of one the server had
      // already carried out. Saying so is the difference between "it ran" and
      // "it ran once, and this second click did not run it again".
      const replayed = r.headers.get("idempotency-replayed") === "true";
      const suffix = replayed ? " — already done, not run again." : "";
      note(ok, `${detail ? `${what} — ${detail}` : ok ? `${what} — done.` : `${what} — failed.`}${suffix}`);
    } catch (e) {
      note(false, `${what} — ${(e as Error).message}`);
    } finally {
      setBusy(false);
      setPending(null);
      running.current = false;
    }
  }

  if (!status) {
    return (
      <Card title="Controls">
        <p className="text-[12px] text-ink-muted">Checking…</p>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {!status.enabled && (
        <Card title="Controls">
          <div className="space-y-2 text-[12px] leading-relaxed text-ink-secondary">
            <p>
              Control operations have been <span className="font-semibold text-ink">turned off</span> on
              this server. Viewing images and building plans still works; anything that changes a node is
              refused.
            </p>
            <p className="text-ink-muted">
              They are available by default. Someone set <code>SPARKTOP_DISABLE_CONTROL=1</code>, which is
              what to remove if this dashboard should be able to act:
            </p>
            <pre className="overflow-x-auto rounded-lg bg-surface-2 p-3 text-[11px] text-ink">
{`# controls are on unless this is set
SPARKTOP_DISABLE_CONTROL=1

# set a token if the dashboard is reachable by
# anyone you would not hand a root shell
SPARKTOP_TOKEN=...`}
            </pre>
          </div>
        </Card>
      )}

      {log.length > 0 && (
        <Card title="Recent">
          <ul className="space-y-1 text-[12px]">
            {log.map((l, i) => (
              <li key={i} className="flex items-start gap-2">
                <span
                  className="mt-px flex h-4 w-4 flex-none items-center justify-center rounded-full text-[10px] font-bold text-white"
                  style={{ background: l.ok ? "var(--status-good)" : "var(--status-critical)" }}
                  aria-hidden="true"
                >
                  {l.ok ? "✓" : "✕"}
                </span>
                <span className="text-ink-secondary">{l.text}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {nodes.map((n) => (
        <NodeControls
          key={n.id}
          node={n}
          images={images[n.id]}
          enabled={status.enabled}
          planning={planning}
          onLoadImages={() => loadImages(n.id)}
          onAction={(c, a) => previewAction(n.id, c, a)}
          onSwap={(c, img) => previewSwap(n.id, c, img)}
        />
      ))}

      {pending && (
        <ConfirmDialog
          pending={pending}
          busy={busy}
          onCancel={() => setPending(null)}
          onConfirm={confirm}
          enabled={status.enabled}
        />
      )}
    </div>
  );
}

function NodeControls({
  node,
  images,
  enabled,
  planning,
  onLoadImages,
  onAction,
  onSwap,
}: {
  node: NodeSnapshot;
  images: ImageRow[] | undefined;
  enabled: boolean;
  planning: string | null;
  onLoadImages: () => void;
  onAction: (container: string, action: "start" | "stop" | "restart") => void;
  onSwap: (container: string, image: string) => void;
}) {
  const [target, setTarget] = useState<string | null>(null);

  if (node.status !== "online") {
    return (
      <Card title={node.label}>
        <p className="text-[12px] text-ink-muted">Not connected.</p>
      </Card>
    );
  }
  if (!node.docker.available) {
    return (
      <Card title={node.label}>
        <p className="text-[12px] text-ink-muted">Docker is not reachable on this node.</p>
      </Card>
    );
  }

  const containers = [...node.docker.containers].sort(
    (a, b) => Number(b.state === "running") - Number(a.state === "running") || a.name.localeCompare(b.name)
  );

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          {node.label}
          <span className="text-[11px] font-normal text-ink-muted">{node.host}</span>
        </span>
      }
      right={<span className="text-[11px] text-ink-muted">{containers.length} containers</span>}
      bodyClass="p-0"
    >
      {containers.length === 0 && <p className="px-4 py-3 text-[12px] text-ink-muted">No containers.</p>}

      <ul className="divide-y divide-[color:var(--border)]">
        {containers.map((c) => {
          const key = `${node.id}|${c.name}`;
          const working = planning === key;
          return (
            <li key={c.id} className="px-4 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="h-2 w-2 flex-none rounded-full"
                    style={{ background: c.state === "running" ? "var(--status-good)" : "var(--text-muted)" }}
                  />
                  <span className="truncate text-[12px] font-semibold text-ink">{c.name}</span>
                  {c.usesGpu && <Badge tone="accent">GPU</Badge>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {c.state === "running" ? (
                    <>
                      <ActionButton
                        disabled={!enabled || working}
                        onClick={() => onAction(c.name, "restart")}
                      >
                        {working ? "Planning…" : "Restart"}
                      </ActionButton>
                      <ActionButton disabled={!enabled || working} danger onClick={() => onAction(c.name, "stop")}>
                        Stop
                      </ActionButton>
                    </>
                  ) : (
                    <ActionButton disabled={!enabled || working} onClick={() => onAction(c.name, "start")}>
                      {working ? "Planning…" : "Start"}
                    </ActionButton>
                  )}
                  <ActionButton
                    onClick={() => {
                      setTarget(target === c.name ? null : c.name);
                      if (!images) onLoadImages();
                    }}
                  >
                    {target === c.name ? "Close" : "Change image"}
                  </ActionButton>
                </div>
              </div>

              <div className="mt-0.5 truncate text-[11px] text-ink-muted" title={c.image}>
                {shortImage(c.image)} · {c.status}
              </div>

              {target === c.name && (
                <ImagePicker
                  container={c}
                  images={images}
                  enabled={enabled}
                  planning={working}
                  onSwap={(img) => onSwap(c.name, img)}
                />
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function ImagePicker({
  container,
  images,
  enabled,
  planning,
  onSwap,
}: {
  container: DockerContainer;
  images: ImageRow[] | undefined;
  enabled: boolean;
  planning: boolean;
  onSwap: (image: string) => void;
}) {
  /*
   * The reference belongs to the container it was typed for. Held above the
   * list it survived a close and a reopen on a different row, so the operator
   * planned a swap onto an image they could no longer see, against a container
   * they had not chosen. Mounted per row, it starts empty every time.
   */
  const [image, setImage] = useState("");

  return (
    <div className="mt-2.5 rounded-lg border border-edge bg-surface-2 p-3">
      <label className="mb-1 block text-[11px] text-ink-secondary" htmlFor={`img-${container.id}`}>
        New image for <span className="font-medium text-ink">{container.name}</span>
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id={`img-${container.id}`}
          value={image}
          onChange={(e) => setImage(e.target.value)}
          list={`imgs-${container.id}`}
          placeholder="repository:tag"
          className="min-w-[240px] flex-1 rounded-md border border-edge bg-surface-1 px-2.5 py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-muted focus:border-[color:var(--accent)]"
        />
        <datalist id={`imgs-${container.id}`}>
          {(images ?? []).map((i) => (
            <option key={i.id + i.tag} value={`${i.repository}:${i.tag}`}>
              {i.size} · {i.created}
            </option>
          ))}
        </datalist>
        <button
          onClick={() => onSwap(image)}
          disabled={!image || planning}
          className="cursor-pointer rounded-md px-3 py-1.5 text-[12px] font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-40"
          style={{ background: "var(--accent)" }}
        >
          {planning ? "Planning…" : "Plan swap"}
        </button>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-ink-muted">
        {images === undefined
          ? "Loading images on this node…"
          : images.length
            ? `${images.length} images available locally, or type any reference to pull.`
            : "No local images listed; type a reference to pull one."}
        {!enabled && " Planning works with control disabled; applying does not."}
      </p>
    </div>
  );
}

function ActionButton({
  children,
  onClick,
  disabled,
  danger,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={disabled ? "Control operations are disabled on the server" : undefined}
      className={`cursor-pointer rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        danger
          ? "border-[color:var(--status-critical)] text-[color:var(--status-critical-ink)] enabled:hover:bg-[color:var(--status-critical)] enabled:hover:text-white"
          : "border-edge bg-surface-2 text-ink-secondary enabled:hover:bg-surface-hover enabled:hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}

/** Shows exactly what will run, and makes the operator say yes to it. */
function ConfirmDialog({
  pending,
  busy,
  onCancel,
  onConfirm,
  enabled,
}: {
  pending: Pending;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  enabled: boolean;
}) {
  const isSwap = pending.kind === "swap";
  const steps = isSwap ? pending.plan.steps : [pending.command];
  const title = isSwap
    ? `Change ${pending.plan.container} to ${pending.plan.toImage}`
    : `${pending.action[0]!.toUpperCase()}${pending.action.slice(1)} ${pending.container}`;

  // Escape backs out and Tab stays inside the panel, matching the settings
  // panel. While the command is running the dialog stays put: closing it would
  // leave the operator unsure whether the action was sent.
  const dismiss = useCallback(() => {
    if (!busy) onCancel();
  }, [busy, onCancel]);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  useModalFocus(true, dismiss, panelRef);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/45" onClick={busy ? undefined : onCancel} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="relative max-h-[85vh] w-full max-w-[620px] overflow-y-auto rounded-xl border border-edge bg-surface-1 p-4 shadow-2xl outline-none"
      >
        <h2 id={titleId} className="text-[14px] font-semibold text-ink">
          {title}
        </h2>
        <p id={descId} className="mt-1 text-[12px] text-ink-secondary">
          This runs on the node and will interrupt anything the container is currently serving.
        </p>

        {isSwap && pending.plan.warnings.length > 0 && (
          <ul className="mt-3 space-y-1.5">
            {pending.plan.warnings.map((w) => (
              <li key={w} className="flex items-start gap-2 text-[11px] leading-relaxed text-ink-secondary">
                <span
                  className="mt-px flex h-4 w-4 flex-none items-center justify-center rounded-full text-[10px] font-bold text-white"
                  style={{ background: "var(--status-warning)" }}
                  aria-hidden="true"
                >
                  !
                </span>
                {w}
              </li>
            ))}
          </ul>
        )}

        <div className="mt-3">
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-ink-muted">
            Commands
          </div>
          <pre className="overflow-x-auto rounded-lg bg-surface-2 p-3 text-[11px] leading-relaxed text-ink">
            {steps.join("\n")}
          </pre>
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onCancel}
            disabled={busy}
            className="cursor-pointer rounded-md border border-edge bg-surface-2 px-3 py-1.5 text-[12px] text-ink-secondary enabled:hover:bg-surface-hover enabled:hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={busy || !enabled}
            title={enabled ? undefined : "Control operations are disabled on the server"}
            className="cursor-pointer rounded-md px-3 py-1.5 text-[12px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40"
            style={{ background: "var(--status-critical)" }}
          >
            {busy ? "Running…" : "Run it"}
          </button>
        </div>
      </div>
    </div>
  );
}
