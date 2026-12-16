import { useEffect, useId, useRef, useState } from "react";
import type { MultiPoolQuotaSnapshot, QuotaPoolSnapshot } from "../../../contracts/quota";

interface QuotaStripProps {
  readonly quota: MultiPoolQuotaSnapshot | undefined;
  readonly onRefresh?: () => void;
}

/**
 * Always-visible compact multi-pool quota strip (Antigravity, Google AI Ultra,
 * plus active secondary pools). Click or hover to inspect full pool breakdowns
 * and renewal/reset countdowns.
 */
export function QuotaStrip({ quota, onRefresh }: QuotaStripProps) {
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  const open = pinnedOpen || hovered;
  const now = useNow(open);

  useEffect(() => {
    if (!pinnedOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        rootRef.current &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target)
      ) {
        setPinnedOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPinnedOpen(false);
        setHovered(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [pinnedOpen]);

  const pools = quota?.pools ?? [];
  const primaryPools = pools.filter(
    (pool) =>
      pool.id === "antigravity" ||
      pool.id === "google-ai-ultra" ||
      pool.status === "warning" ||
      pool.status === "exhausted",
  );
  const displayPills = primaryPools.length > 0 ? primaryPools : pools.slice(0, 2);

  const handleRefresh = () => {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    onRefresh();
    window.setTimeout(() => setRefreshing(false), 600);
  };

  return (
    <div
      ref={rootRef}
      className="quota-strip"
      data-testid="quota-strip"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="quota-strip__trigger"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label="Provider quota pools"
        onClick={() => setPinnedOpen((current) => !current)}
      >
        {displayPills.length > 0 ? (
          displayPills.map((pool) => (
            <span
              key={pool.id}
              className="quota-strip__pill"
              data-pool={pool.id}
              data-status={pool.status}
            >
              <span className="quota-strip__dot" aria-hidden="true" />
              <span className="quota-strip__pill-label">{pool.summary}</span>
            </span>
          ))
        ) : (
          <span className="quota-strip__pill" data-status="unknown">
            <span className="quota-strip__dot" aria-hidden="true" />
            <span className="quota-strip__pill-label">Quotas</span>
          </span>
        )}
      </button>

      {open ? (
        <div
          id={popoverId}
          className="quota-strip__popover"
          data-testid="quota-strip-popover"
          role="dialog"
          aria-label="Multi-pool provider quotas"
        >
          <div className="quota-strip__header">
            <span className="quota-strip__title">Model Quota Pools</span>
            {onRefresh ? (
              <button
                type="button"
                className="quota-strip__refresh"
                data-testid="quota-strip-refresh"
                disabled={refreshing}
                onClick={handleRefresh}
              >
                {refreshing ? "Refreshing…" : "Refresh"}
              </button>
            ) : null}
          </div>
          <div className="quota-strip__list">
            {pools.map((pool) => (
              <PoolRow key={pool.id} pool={pool} now={now} />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function PoolRow({ pool, now }: { readonly pool: QuotaPoolSnapshot; readonly now: number }) {
  const resetText = pool.resetsAt ? formatResetLabel(pool.resetsAt, now) : undefined;
  return (
    <section className="quota-strip__pool" data-pool={pool.id} data-status={pool.status}>
      <div className="quota-strip__pool-head">
        <span className="quota-strip__pool-name">
          <span className="quota-strip__dot" aria-hidden="true" />
          <span>{pool.label}</span>
        </span>
        <span className="quota-strip__badge" data-status={pool.status}>
          {statusBadgeText(pool)}
        </span>
      </div>
      {pool.windows && pool.windows.length > 0 ? (
        <div className="quota-strip__windows">
          {pool.windows.map((window) => (
            <div key={window.windowMinutes} className="quota-strip__window">
              <div className="quota-strip__window-meta">
                <span>
                  {window.label} · {Math.round(window.remainingPercent)}% left
                </span>
                {window.resetsAt ? (
                  <span className="quota-strip__reset">
                    {formatResetLabel(window.resetsAt, now)}
                  </span>
                ) : null}
              </div>
              <div className="quota-strip__bar" aria-hidden="true">
                <div
                  className="quota-strip__bar-fill"
                  data-status={
                    window.remainingPercent <= 0
                      ? "exhausted"
                      : window.remainingPercent < 20
                        ? "warning"
                        : "ok"
                  }
                  style={{ width: `${Math.max(0, Math.min(100, window.remainingPercent))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {pool.detail || (!pool.windows?.length && resetText) ? (
        <div className="quota-strip__detail">
          {pool.detail ? <span>{pool.detail}</span> : null}
          {!pool.windows?.length && resetText ? (
            <span className="quota-strip__reset">{resetText}</span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function statusBadgeText(pool: QuotaPoolSnapshot): string {
  if (pool.status === "exhausted") return "Exhausted";
  if (pool.status === "warning") return "Low";
  if (pool.status === "ok") return "Active";
  return "Unknown";
}

function formatResetLabel(iso: string, nowMs: number): string {
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return "";
  const deltaMs = targetMs - nowMs;
  if (deltaMs <= 0) return "resets soon";
  const totalMinutes = Math.max(1, Math.round(deltaMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `resets in ${days} d ${hours} h`;
  if (hours > 0) return `resets in ${hours} hr ${minutes} min`;
  return `resets in ${minutes} min`;
}

function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  const [wasTicking, setWasTicking] = useState(ticking);
  if (ticking !== wasTicking) {
    setWasTicking(ticking);
    setNow(Date.now());
  }
  useEffect(() => {
    if (!ticking) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}
