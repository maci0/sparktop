/**
 * Update status: the sparktop build and the images the nodes' containers run.
 *
 * Read-only. Shown in Settings rather than as an alert, so it lives in its own
 * module and Settings renders it where it belongs.
 */

import { useCallback, useEffect, useState } from "react";
import type { UpdatePayload } from "@sparktop/core";
import { Badge } from "./primitives";

export function UpdatePanel() {
  const [data, setData] = useState<UpdatePayload | null>(null);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async (refresh = false) => {
    setChecking(true);
    try {
      const r = await fetch(`/api/updates${refresh ? "?refresh=1" : ""}`);
      setData((await r.json()) as UpdatePayload);
    } catch {
      /* leave the previous result in place */
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const sp = data?.sparktop;
  const staleImages = (data?.images ?? []).filter((i) => i.updateAvailable);

  return (
    <div className="space-y-2 text-[12px]">
      <div className="rounded-lg border border-edge bg-surface-2 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-ink">sparktop</span>
          {sp?.updateAvailable ? (
            <Badge tone="accent">
              {sp.behindBy ? `${sp.behindBy} commits behind` : "update available"}
            </Badge>
          ) : !sp?.currentCommit ? (
            // Without a baseline there is nothing to compare; saying "up to
            // date" would be a claim sparktop cannot support.
            <Badge tone="neutral" title="This build does not record which commit it was built from">
              unknown build
            </Badge>
          ) : (
            <Badge tone="good">up to date</Badge>
          )}
        </div>
        <div className="mt-0.5 font-mono text-[11px] text-ink-muted">
          {sp?.currentCommit ? sp.currentCommit.slice(0, 8) : "commit unknown — set SPARKTOP_COMMIT at build time"}
        </div>
        {sp?.updateAvailable && sp.latestMessage && (
          <p className="mt-1 text-[11px] leading-relaxed text-ink-secondary">
            Latest: {sp.latestMessage}
            {sp.latestUrl && (
              <>
                {" "}
                <a
                  href={sp.latestUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="underline"
                  style={{ color: "var(--accent)" }}
                >
                  view
                </a>
              </>
            )}
          </p>
        )}
        {sp?.error && <p className="mt-1 text-[11px] text-ink-muted">{sp.error}</p>}
      </div>

      <div className="rounded-lg border border-edge bg-surface-2 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-ink">Container images</span>
          {staleImages.length ? (
            <Badge tone="warning">{staleImages.length} newer</Badge>
          ) : (
            <Badge tone="good">current</Badge>
          )}
        </div>
        <ul className="mt-1 space-y-0.5">
          {(data?.images ?? []).map((i) => (
            <li key={`${i.nodeId}-${i.container}-${i.image}`} className="truncate text-[11px] text-ink-secondary">
              <span className="text-ink-muted">{i.container}</span>{" "}
              {i.updateAvailable ? (
                <span style={{ color: "var(--status-warning-ink)" }}>newer image available</span>
              ) : (
                <span className="text-ink-muted">{i.error ?? "current"}</span>
              )}
            </li>
          ))}
          {!data?.images.length && <li className="text-[11px] text-ink-muted">No running containers.</li>}
        </ul>
      </div>

      <button
        onClick={() => void load(true)}
        disabled={checking}
        className="cursor-pointer rounded-md border border-edge bg-surface-2 px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-50"
      >
        {checking ? "Checking…" : "Check now"}
      </button>
    </div>
  );
}
