import type { ReactNode } from "react";
import { Button } from "../ui/Button";
import { ListSkeleton } from "../ui/ListSkeleton";

// How long an overview card's data counts as fresh. The default of 0 makes React
// Query refetch on every window focus, which for the profiles card means walking
// every browser profile on disk each time an admin alt-tabs back.
export const ADMIN_STALE_MS = 60_000;

// The loading and error states every overview card shares, so each card only
// has to say what it renders once its data has arrived. `skeleton` swaps the
// loading text for placeholder rows of real row height (the user page).
// `onRetry` adds a Try again button to the error state.
export function CardBody({
  isLoading,
  isError,
  label,
  skeleton,
  onRetry,
  children,
}: {
  isLoading: boolean;
  isError: boolean;
  label: string;
  skeleton?: boolean;
  onRetry?: () => void;
  children: ReactNode;
}) {
  if (isLoading) return skeleton ? <ListSkeleton rows={3} /> : <div className="ui-loading">Loading {label}…</div>;
  if (isError) {
    return (
      <div className="ui-form-error wb-card-error">
        <span>Couldn't load {label}.</span>
        {onRetry && (
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    );
  }
  return <>{children}</>;
}
