import { Component, createContext, use, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./button";
import { EmptyState } from "./empty-state";
import { ChunkUnreachableError } from "../lib/chunk-reload";
import { resetFailedLazyLoadables } from "../lib/lazy-loadable";

/** What a fallback reads (`useFailure`): the error, and `reset` to render the children again. */
export type Failure = { error: unknown; reset: () => void };
const FailureContext = createContext<Failure>({ error: undefined, reset: () => {} });
/** The failure the nearest `ErrorBoundary` is showing its fallback for. */
export const useFailure = () => use(FailureContext);

/**
 * Contains a render error to one surface: the app, a board, an overlay. Without it one throw empties #root (ship bar
 * blocker 3). `fallback` renders in the failed children's place and reads the failure with `useFailure`, so it is a plain
 * element (`<AppError />`, `<SurfaceError title="…" />`), not a render function. `onError` lets an overlay close instead.
 * Wrap a surface once where it mounts, keyed by what it shows, so a different board or issue starts clean.
 */
export class ErrorBoundary extends Component<
  { children?: ReactNode; fallback: ReactNode; onError?: (error: unknown) => void },
  { error: unknown; failed: boolean }
> {
  override state = { error: undefined as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo) {
    resetFailedLazyLoadables();
    console.error("[lira] render error", error, info.componentStack);
    this.props.onError?.(error);
  }
  reset = () => {
    resetFailedLazyLoadables();
    this.setState({ error: undefined, failed: false });
  };
  override render() {
    if (!this.state.failed) return this.props.children;
    return <FailureContext value={{ error: this.state.error, reset: this.reset }}>{this.props.fallback}</FailureContext>;
  }
}

export const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")) || "Unknown error";

/** Linear's error boundary picks its screen by the error (startup-root `Rv`): code that couldn't load offline is a network
 *  error, titled so, and only a reload gets past it (TanStack keeps a failed load's error until the next preload). */
export const isNetworkError = (error: unknown) => error instanceof ChunkUnreachableError;
/** A screen whose code couldn't load offline, in its own place: Linear's full network error (startup-root `oOe`). */
export function NetworkError({ error, className }: { error: unknown; className?: string }) {
  return (
    <EmptyState
      role="alert"
      title="Network error"
      className={className}
      actions={
        <Button variant="secondary" size="medium" onClick={() => location.reload()}>
          Reload
        </Button>
      }
    >
      <p>{errorText(error)}</p>
    </EmptyState>
  );
}

/** One board failed to render: the rest of the app keeps working. Try again renders the board afresh. */
export function SurfaceError({ title }: { title: string }) {
  const { error, reset } = useFailure();
  if (isNetworkError(error)) return <NetworkError error={error} className="flex-1" />;
  return (
    <EmptyState
      role="alert"
      title={title}
      className="flex-1"
      actions={
        <>
          <Button variant="secondary" size="medium" onClick={reset}>
            Try again
          </Button>
          <Button variant="secondary" size="medium" onClick={() => location.reload()}>
            Reload
          </Button>
        </>
      }
    >
      <p>{errorText(error)}</p>
    </EmptyState>
  );
}
