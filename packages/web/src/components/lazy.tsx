/**
 * Loading a view on demand.
 *
 * The shell is the only thing a visitor waits on: it paints a header and a
 * "waiting for the first snapshot" card long before a WebSocket snapshot
 * arrives, and every section below it renders nothing until that snapshot
 * lands. Shipping the section code in the entry bundle therefore delays the
 * shell for bytes that cannot be used yet, so each section is fetched as its
 * own chunk once there is something to draw.
 *
 * Two states have to be visible while that happens: the chunk is in flight
 * (`ChunkFallback`), and the chunk could not be fetched at all
 * (`ChunkBoundary`). A silent gap would read as a section that is empty.
 */

import { Component, Suspense, lazy, useMemo, useState, type ReactNode } from "react";

/** Placeholder for a chunk that is on its way. */
export function ChunkFallback({ label }: { label: string }) {
  return (
    <div
      aria-busy="true"
      className="flex items-center justify-center rounded-xl border border-edge bg-surface-1 px-4 py-10 text-[12px] text-ink-muted"
    >
      Loading {label}…
    </div>
  );
}

interface BoundaryProps {
  label: string;
  onRetry: () => void;
  children: ReactNode;
}

interface BoundaryState {
  failed: boolean;
}

/** Keeps a failed chunk from taking the page down with it, and retries it. */
class ChunkBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) {
      return (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-center gap-3 rounded-xl border border-edge bg-surface-1 px-4 py-10 text-[12px] text-ink-secondary"
        >
          <span>{this.props.label} could not be loaded.</span>
          <button
            onClick={this.props.onRetry}
            className="cursor-pointer rounded-md border border-edge bg-surface-2 px-2.5 py-1 text-[12px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink"
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/** Renders with the props the deferred view will be given. */
type ViewComponent<P extends object> = (props: P) => ReactNode;

/**
 * Wraps a module-level `import()` as a component that loads on first render.
 *
 * `loader` must be a stable function defined outside render, and it must be
 * called again by `Retry`: a fresh `lazy` per attempt re-runs the dynamic
 * import rather than replaying the rejection React already cached.
 *
 * `label` names the section in the loading and failure states. `Fallback` is
 * what stands in while the chunk is in flight, and is given the same props the
 * view will be: anything with a fixed box passes that box, so the content does
 * not move when the chunk lands. Without one, a labelled card is shown.
 */
export function lazyView<P extends object>(
  loader: () => Promise<{ default: ViewComponent<P> }>,
  label: string,
  Fallback?: ViewComponent<P>,
): ViewComponent<P> {
  return function Deferred(props: P) {
    const [attempt, setAttempt] = useState(0);
    const View = useMemo(() => lazy(loader), [loader, attempt]);
    return (
      <ChunkBoundary label={label} onRetry={() => setAttempt((n) => n + 1)}>
        <Suspense fallback={Fallback ? <Fallback {...props} /> : <ChunkFallback label={label} />}>
          <View {...props} />
        </Suspense>
      </ChunkBoundary>
    );
  };
}
