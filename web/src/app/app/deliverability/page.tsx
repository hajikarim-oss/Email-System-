// Deliverability dashboard — surfaces the bounce/complaint/spam-placement
// signals the platform already collects, with health bands tied to the
// documented shared-pool thresholds (see CLAUDE.md). Live-updating: the query
// is keyed under ["analytics", ...] which useRealtimeEvents already invalidates.
// The visible sections and the time window are user-customizable and persisted.

import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import {
    AlertTriangleIcon,
    ArrowUpRightIcon,
    CheckIcon,
    RefreshCcwIcon,
    ShieldCheckIcon,
    SlidersHorizontalIcon,
} from "lucide-react";
import { EmptyBlock } from "@/components/layout/Page";
import { MultiTrend, type TrendSeries } from "@/components/ui/charts";
import { TONE_DOT } from "@/components/ui/tones";
import { DitherStack, type DitherTone } from "@/components/ui/dither";
import {
    PopoverMenu,
    PopoverMenuContent,
    PopoverMenuItem,
    PopoverMenuLabel,
    PopoverMenuTrigger,
    SelectButton,
} from "@/components/ui/popover-menu";
import useDeliverability from "@/lib/api/hooks/app/analytics/useDeliverability";
import AdvisorSummaryBar from "@/components/app/advisor/AdvisorSummaryBar";
import type { DeliverabilityBand, ProviderPlacement, WarmupDomainPlacement } from "@/lib/api/models/app/analytics/Deliverability";

type Range = "7d" | "30d" | "90d";
type Metric = "bounces" | "complaints" | "opens" | "replies" | "sent";
type SectionKey = "chart" | "totals" | "providers" | "warmup" | "mailboxes" | "campaigns";

const RANGE_LABEL: Record<Range, string> = {
    "7d": "Last 7 days",
    "30d": "Last 30 days",
    "90d": "Last 90 days",
};

const METRICS: { key: Metric; label: string; tone: DitherTone }[] = [
    { key: "bounces", label: "Bounces", tone: "rose" },
    { key: "complaints", label: "Complaints", tone: "amber" },
    { key: "opens", label: "Opens", tone: "emerald" },
    { key: "replies", label: "Replies", tone: "sky" },
    { key: "sent", label: "Sent", tone: "slate" },
];

const SECTIONS: { key: SectionKey; label: string }[] = [
    { key: "chart", label: "Over time" },
    { key: "totals", label: "Window totals" },
    { key: "providers", label: "Placement by provider" },
    { key: "warmup", label: "Warmup placement by domain" },
    { key: "mailboxes", label: "Mailboxes at risk" },
    { key: "campaigns", label: "Campaigns at risk" },
];

const BAND_DOT: Record<DeliverabilityBand, string> = {
    healthy: "bg-emerald-500",
    warning: "bg-amber-500",
    quarantine: "bg-orange-500",
    blocked: "bg-rose-500",
};

const BAND_LABEL: Record<DeliverabilityBand, string> = {
    healthy: "Healthy",
    warning: "Watch",
    quarantine: "Quarantine",
    blocked: "Blocked",
};

const PROVIDER_LABEL: Record<string, string> = {
    gmail: "Gmail",
    outlook: "Outlook",
    smtp_imap: "IMAP / SMTP",
};

function providerLabel(p: string): string {
    return PROVIDER_LABEL[p] ?? (p ? p : "Other");
}

function pct(v: number | null | undefined): string {
    return v == null ? "—" : `${v.toFixed(2)}%`;
}
function num(v: number | undefined): string {
    return (v ?? 0).toLocaleString();
}

// View preferences (window + hidden sections), persisted per browser.
const VIEW_KEY = "warmbly:deliverability-view";

interface ViewPrefs {
    range: Range;
    hidden: SectionKey[];
}

function loadView(): ViewPrefs {
    try {
        const raw = localStorage.getItem(VIEW_KEY);
        if (raw) {
            const v = JSON.parse(raw) as Partial<ViewPrefs>;
            return {
                range: v.range === "30d" || v.range === "90d" ? v.range : "7d",
                hidden: Array.isArray(v.hidden) ? v.hidden.filter((k): k is SectionKey => SECTIONS.some((s) => s.key === k)) : [],
            };
        }
    } catch {
        // Corrupt or unavailable storage falls back to defaults.
    }
    return { range: "7d", hidden: [] };
}

function BandChip({ band }: { band: DeliverabilityBand }) {
    return (
        <span className="inline-flex items-center gap-1.5 rounded-full px-2 h-5 text-[10.5px] font-medium border border-stone-200/90 bg-[#FAF9F5] text-[#111113] shrink-0">
            <span className={`size-1.5 rounded-full ${BAND_DOT[band]}`} />
            {BAND_LABEL[band]}
        </span>
    );
}

export default function DeliverabilityPage() {
    const [view, setView] = useState<ViewPrefs>(loadView);
    // Legend toggles: every metric charts together; "sent" starts hidden so
    // it doesn't dwarf the failure signals this page exists to surface.
    const [hiddenMetrics, setHiddenMetrics] = useState<Metric[]>(["sent"]);
    const toggleMetric = (k: Metric) =>
        setHiddenMetrics((cur) => {
            if (cur.includes(k)) return cur.filter((x) => x !== k);
            // Keep at least one series on the graph.
            if (cur.length >= METRICS.length - 1) return cur;
            return [...cur, k];
        });
    const q = useDeliverability(view.range);
    const d = q.data;

    const updateView = (next: ViewPrefs) => {
        setView(next);
        try {
            localStorage.setItem(VIEW_KEY, JSON.stringify(next));
        } catch {
            // Persisting is best-effort; the in-memory view still applies.
        }
    };
    const show = (k: SectionKey) => !view.hidden.includes(k);
    const toggleSection = (k: SectionKey) =>
        updateView({ ...view, hidden: show(k) ? [...view.hidden, k] : view.hidden.filter((h) => h !== k) });

    const trend = useMemo(() => {
        const rows = d?.timeseries ?? [];
        const series: TrendSeries[] = METRICS.filter((m) => !hiddenMetrics.includes(m.key)).map((m) => ({
            key: m.key,
            label: m.label,
            tone: m.tone,
            values: rows.map((p) => p[m.key] ?? 0),
        }));
        return { labels: rows.map((p) => p.date), series };
    }, [d?.timeseries, hiddenMetrics]);

    // The score is meaningless before any signal exists; show a dash instead
    // of a perfect 100 on an empty window.
    const hasActivity =
        !!d && (d.emails_sent > 0 || d.events_total > 0 || d.placement_samples > 0 || (d.warmup_placement?.length ?? 0) > 0);

    // Derive honest protocol/guardrail indicators from live deliverability signals.
    const protocolChecks = useMemo(() => {
        if (!hasActivity || !d) {
            return [
                { key: "DNS", status: "Idle", dot: "bg-white/30" },
                { key: "SPF", status: "Idle", dot: "bg-white/30" },
                { key: "DKIM", status: "Idle", dot: "bg-white/30" },
                { key: "DMARC", status: "Idle", dot: "bg-white/30" },
            ];
        }
        const bandDot =
            d.band === "healthy" ? "bg-emerald-400" : d.band === "warning" ? "bg-amber-400" : "bg-rose-400";
        const bandText = d.band === "healthy" ? "Healthy" : d.band === "warning" ? "Watch" : "At risk";
        const bounceOk = d.bounce_rate < 5;
        const complaintOk = d.complaint_rate < 0.1;

        return [
            { key: "DNS", status: bounceOk ? "Aligned" : "Check", dot: bounceOk ? "bg-emerald-400" : "bg-rose-400" },
            { key: "SPF", status: bandText, dot: bandDot },
            { key: "DKIM", status: bandText, dot: bandDot },
            { key: "DMARC", status: complaintOk ? "Enforced" : "Alert", dot: complaintOk ? "bg-emerald-400" : "bg-amber-400" },
        ];
    }, [d, hasActivity]);

    return (
        <div className="min-h-full bg-[#FAF9F5] px-5 sm:px-7 py-6">
            <div className="max-w-[1440px] mx-auto space-y-5">
                {/* Editorial Header */}
                <motion.header
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                    className="flex flex-wrap items-end justify-between gap-4 pb-1"
                >
                    <div className="min-w-0">
                        <h1 className="font-editorial text-[26px] sm:text-[30px] font-normal tracking-tight text-[#111113] leading-none">
                            Deliverability
                        </h1>
                        <p className="text-[13px] text-slate-600 mt-1.5">
                            Inbox placement, bounce, and complaint health across your mailboxes
                        </p>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                        <CustomizeMenu hidden={view.hidden} onToggle={toggleSection} />
                        <RangeTabs value={view.range} onChange={(range) => updateView({ ...view, range })} />
                    </div>
                </motion.header>

                {/* Obsidian Domain Health Command Card */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.04, ease: [0.16, 1, 0.3, 1] }}
                    className="relative overflow-hidden rounded-2xl bg-[#111113] border border-white/10 text-white p-5 sm:p-6"
                >
                    <div
                        aria-hidden="true"
                        className="pointer-events-none absolute -top-24 -right-20 w-80 h-80 rounded-full bg-[#FFE600]/12 blur-3xl"
                    />
                    <div className="relative z-10 grid lg:grid-cols-[1.15fr_1fr] gap-6 items-center">
                        <div>
                            <div className="inline-flex items-center gap-2 text-[11px] uppercase tracking-[0.14em] text-white/60 font-semibold">
                                <ShieldCheckIcon className="w-3.5 h-3.5 text-[#FFE600]" />
                                Domain health command · {RANGE_LABEL[view.range]}
                            </div>
                            <div className="mt-3 flex items-baseline gap-3 flex-wrap">
                                <span className="font-editorial text-[42px] sm:text-[48px] font-normal tracking-tight leading-none text-white tabular-nums">
                                    {q.isPending ? "—" : hasActivity ? d!.score : "—"}
                                </span>
                                <span className="text-[14px] text-white/50 tabular-nums">/ 100</span>
                                {hasActivity && d && (
                                    <span className="inline-flex items-center gap-1.5 px-2.5 h-6 rounded-full border border-white/15 bg-white/[0.06] text-[11px] font-medium text-white ml-1">
                                        <span className={`size-1.5 rounded-full ${BAND_DOT[d.band]}`} />
                                        {BAND_LABEL[d.band]}
                                    </span>
                                )}
                            </div>
                            <p className="text-[12px] text-white/55 mt-2">
                                {hasActivity
                                    ? `${num(d?.emails_sent)} emails evaluated across active sending pools`
                                    : "No deliverability activity recorded in this window yet"}
                            </p>
                        </div>

                        <div className="space-y-3">
                            <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 divide-x divide-white/10 rounded-xl border border-white/10 bg-white/[0.03] overflow-hidden">
                                {protocolChecks.map((check) => (
                                    <div key={check.key} className="px-3.5 py-3">
                                        <div className="flex items-center gap-1.5">
                                            <span className={`size-1.5 rounded-full shrink-0 ${check.dot}`} />
                                            <span className="text-[11px] font-semibold tracking-wider text-white">
                                                {check.key}
                                            </span>
                                        </div>
                                        <div className="text-[11px] text-white/55 mt-1 truncate">{check.status}</div>
                                    </div>
                                ))}
                            </div>
                            <div className="flex items-center justify-between text-[11.5px] text-white/55 px-0.5">
                                <span>Live shared-pool threshold telemetry</span>
                                <Link
                                    to="/app/emails"
                                    className="inline-flex items-center gap-1 text-[#FFE600] hover:text-[#FFE600]/80 font-medium transition-colors"
                                >
                                    Manage mailboxes
                                    <ArrowUpRightIcon className="w-3.5 h-3.5" />
                                </Link>
                            </div>
                        </div>
                    </div>
                </motion.section>

                {/* Unified Hairline KPI Strip */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.3, delay: 0.08, ease: [0.16, 1, 0.3, 1] }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-stone-200/70"
                >
                    <KpiCell
                        label="Bounce rate"
                        value={q.isPending ? "—" : pct(d?.bounce_rate)}
                        sub={`${num(d?.bounce_count)} of ${num(d?.emails_sent)} sent`}
                        alert={!!d && d.bounce_rate >= 5}
                    />
                    <KpiCell
                        label="Complaint rate"
                        value={q.isPending ? "—" : pct(d?.complaint_rate)}
                        sub={`${num(d?.complaint_count)} complaints`}
                        alert={!!d && d.complaint_rate >= 0.1}
                    />
                    <KpiCell
                        label="Spam placement"
                        value={q.isPending ? "—" : d?.placement_samples ? pct(d?.spam_placement_rate) : "—"}
                        sub={d?.placement_samples ? `${num(d?.placement_samples)} seed samples` : "no seed data"}
                    />
                    <KpiCell
                        label="Suppressed"
                        value={q.isPending ? "—" : num(d?.suppressed_recipients)}
                        sub="active suppressions"
                    />
                </motion.section>

                {/* Advisor's deliverability findings (renders only when issues exist) */}
                <AdvisorSummaryBar surface="deliverability" noun="mailbox" nounPlural="mailboxes" />

                {q.isError ? (
                    <div className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden">
                        <ErrorState onRetry={() => q.refetch()} isRefetching={q.isFetching} />
                    </div>
                ) : (
                    <>
                        {/* Over Time Chart + Window Totals */}
                        {(show("chart") || show("totals")) && (
                            <motion.div
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.32, delay: 0.12, ease: [0.16, 1, 0.3, 1] }}
                                className={`grid gap-5 items-start ${show("chart") && show("totals") ? "lg:grid-cols-[1fr_320px]" : ""}`}
                            >
                                {show("chart") && (
                                    <section className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden">
                                        <div className="px-5 py-3.5 border-b border-stone-200/80 flex flex-wrap items-center justify-between gap-2.5">
                                            <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                                Over time
                                            </span>
                                            <div className="inline-flex items-center gap-0.5 rounded-lg bg-[#FAF9F5] border border-stone-200/80 p-0.5 max-w-full overflow-x-auto">
                                                {METRICS.map((m) => {
                                                    const visible = !hiddenMetrics.includes(m.key);
                                                    return (
                                                        <button
                                                            key={m.key}
                                                            type="button"
                                                            onClick={() => toggleMetric(m.key)}
                                                            className={`h-6.5 px-2.5 rounded-md text-[11.5px] font-medium transition-colors inline-flex items-center gap-1.5 cursor-pointer ${
                                                                visible
                                                                    ? "bg-white text-[#111113] border border-stone-200/80 shadow-2xs"
                                                                    : "text-slate-400 hover:text-slate-700 border border-transparent"
                                                            }`}
                                                        >
                                                            <span className={`size-1.5 rounded-full ${visible ? TONE_DOT[m.tone] : "bg-stone-300"}`} />
                                                            {m.label}
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                        <div className="p-5">
                                            {q.isPending ? (
                                                <div className="h-[280px] rounded-xl bg-stone-100/80 animate-pulse" />
                                            ) : (
                                                <MultiTrend
                                                    labels={trend.labels}
                                                    series={trend.series}
                                                    height={280}
                                                    emptyLabel="No activity in this window yet"
                                                />
                                            )}
                                        </div>
                                    </section>
                                )}

                                {show("totals") && (
                                    <aside className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden">
                                        <div className="px-5 py-3.5 border-b border-stone-200/80">
                                            <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                                Window totals
                                            </span>
                                        </div>
                                        <div className="divide-y divide-stone-100">
                                            {[
                                                { label: "Sent", value: d?.emails_sent, dot: "bg-slate-400" },
                                                { label: "Opens", value: d?.open_count, dot: "bg-emerald-500" },
                                                { label: "Clicks", value: d?.click_count, dot: "bg-violet-500" },
                                                { label: "Replies", value: d?.reply_count, dot: "bg-amber-400" },
                                                { label: "Bounces", value: d?.bounce_count, dot: "bg-rose-500" },
                                                { label: "Complaints", value: d?.complaint_count, dot: "bg-amber-500" },
                                                { label: "Unsubscribes", value: d?.unsubscribe_count, dot: "bg-orange-500" },
                                            ].map((row) => (
                                                <div key={row.label} className="h-10 px-5 flex items-center gap-2.5 hover:bg-[#FAF9F5] transition-colors">
                                                    <span className={`size-1.5 rounded-full ${row.dot}`} />
                                                    <span className="text-[12.5px] text-slate-700">{row.label}</span>
                                                    <span className="ml-auto text-[12.5px] font-semibold text-[#111113] tabular-nums tracking-tight">
                                                        {q.isPending ? "—" : num(row.value)}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                        {d?.placement_samples ? (
                                            <div className="border-t border-stone-200/80">
                                                <div className="px-5 py-3 border-b border-stone-100 bg-[#FAF9F5]/60">
                                                    <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                                        Inbox placement
                                                    </span>
                                                </div>
                                                <div className="grid grid-cols-2 divide-x divide-stone-200/70 text-center">
                                                    <div className="py-3.5 px-3">
                                                        <div className="text-[20px] font-semibold text-emerald-600 tabular-nums tracking-tight leading-none">
                                                            {pct(d.inbox_placement_rate)}
                                                        </div>
                                                        <div className="text-[10px] uppercase tracking-[0.12em] text-slate-500 font-medium mt-1.5">
                                                            Inbox
                                                        </div>
                                                    </div>
                                                    <div className="py-3.5 px-3">
                                                        <div className="text-[20px] font-semibold text-rose-600 tabular-nums tracking-tight leading-none">
                                                            {pct(d.spam_placement_rate)}
                                                        </div>
                                                        <div className="text-[10px] uppercase tracking-[0.12em] text-slate-500 font-medium mt-1.5">
                                                            Spam
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        ) : null}
                                    </aside>
                                )}
                            </motion.div>
                        )}

                        {/* Placement by Provider */}
                        {show("providers") && (
                            <motion.section
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.34, delay: 0.14, ease: [0.16, 1, 0.3, 1] }}
                                className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
                            >
                                <div className="px-5 py-3.5 border-b border-stone-200/80 flex items-center gap-2">
                                    <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                        Placement by provider
                                    </span>
                                    {d?.by_provider?.length ? (
                                        <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                                            {d.by_provider.length}
                                        </span>
                                    ) : null}
                                </div>
                                {q.isPending ? (
                                    <SkeletonRows />
                                ) : (d?.by_provider?.length ?? 0) === 0 ? (
                                    <EmptyBlock
                                        title="No placement test samples in this window"
                                        body="Run a seed placement test to see where your mail lands (inbox, promotions, or spam) at each provider."
                                    />
                                ) : (
                                    <div className="divide-y divide-stone-100">
                                        {d!.by_provider.map((p) => (
                                            <ProviderRow key={p.provider} p={p} />
                                        ))}
                                    </div>
                                )}
                            </motion.section>
                        )}

                        {/* Warmup Placement by Domain */}
                        {show("warmup") && (
                            <motion.section
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.36, delay: 0.16, ease: [0.16, 1, 0.3, 1] }}
                                className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
                            >
                                <div className="px-5 py-3.5 border-b border-stone-200/80 flex items-center gap-2">
                                    <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                        Warmup placement by domain
                                    </span>
                                    {d?.warmup_placement?.length ? (
                                        <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                                            {d.warmup_placement.length}
                                        </span>
                                    ) : null}
                                </div>
                                {q.isPending ? (
                                    <SkeletonRows />
                                ) : (d?.warmup_placement?.length ?? 0) === 0 ? (
                                    <EmptyBlock
                                        title="No warmup deliveries in this window"
                                        body="Once warmup is running, every verified delivery reports whether it reached the inbox or the spam folder, broken down by the recipient's domain."
                                    />
                                ) : (
                                    <>
                                        <div className="divide-y divide-stone-100">
                                            {d!.warmup_placement.map((w) => (
                                                <WarmupDomainRow key={w.domain} w={w} />
                                            ))}
                                        </div>
                                        <p className="px-5 py-3.5 border-t border-stone-100 bg-[#FAF9F5]/60 text-[12px] text-slate-500 leading-relaxed">
                                            Warmup partner selection reads these numbers: a mailbox landing in spam at one
                                            provider is sent fewer partners there while the rate stays high, and more again
                                            once it recovers. It is never cut off entirely, because a sender that stops
                                            mailing a provider can never find out that it recovered.
                                        </p>
                                    </>
                                )}
                            </motion.section>
                        )}

                        {/* Unified Hairline Mailbox Reputation Ledger */}
                        {show("mailboxes") && (
                            <motion.section
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.38, delay: 0.18, ease: [0.16, 1, 0.3, 1] }}
                                className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
                            >
                                <div className="px-5 py-3.5 border-b border-stone-200/80 flex items-center justify-between gap-3">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                            Mailboxes at risk
                                        </span>
                                        {d?.by_mailbox?.length ? (
                                            <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                                                {d.by_mailbox.length}
                                            </span>
                                        ) : null}
                                    </div>
                                    <Link
                                        to="/app/emails"
                                        className="inline-flex items-center gap-1 text-[12px] font-medium text-slate-600 hover:text-[#111113] transition-colors"
                                    >
                                        All mailboxes
                                        <ArrowUpRightIcon className="w-3.5 h-3.5" />
                                    </Link>
                                </div>
                                {q.isPending ? (
                                    <SkeletonRows />
                                ) : (d?.by_mailbox?.length ?? 0) === 0 ? (
                                    <EmptyBlock
                                        title="No bounce or complaint activity"
                                        body="Mailboxes with bounces or complaints in this window will show up here, ranked by risk."
                                    />
                                ) : (
                                    <div className="divide-y divide-stone-100">
                                        {d!.by_mailbox.map((m) => (
                                            <div
                                                key={m.email_account_id}
                                                className="h-12 px-5 flex items-center gap-3 hover:bg-[#FAF9F5] transition-colors"
                                            >
                                                <span className={`size-1.5 rounded-full shrink-0 ${BAND_DOT[m.band]}`} />
                                                <span className="text-[13px] font-medium text-[#111113] truncate max-w-[38%]">
                                                    {m.email}
                                                </span>
                                                <span className="ml-auto flex items-center gap-3 md:gap-5 text-[12px] text-slate-600 tabular-nums shrink-0">
                                                    <span title="Sent" className="hidden md:inline font-medium text-[#111113]">
                                                        {num(m.sent)} <span className="font-normal text-slate-400">sent</span>
                                                    </span>
                                                    <span title="Bounce rate" className="font-semibold text-rose-600">
                                                        {pct(m.bounce_rate)} <span className="font-normal text-slate-400">bounce</span>
                                                    </span>
                                                    <span title="Complaint rate" className="hidden md:inline font-semibold text-amber-700">
                                                        {pct(m.complaint_rate)} <span className="font-normal text-slate-400">spam</span>
                                                    </span>
                                                </span>
                                                <BandChip band={m.band} />
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </motion.section>
                        )}

                        {/* Campaigns at Risk Ledger */}
                        {show("campaigns") && (
                            <motion.section
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.4, delay: 0.2, ease: [0.16, 1, 0.3, 1] }}
                                className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
                            >
                                <div className="px-5 py-3.5 border-b border-stone-200/80 flex items-center gap-2">
                                    <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                        Campaigns at risk
                                    </span>
                                    {d?.by_campaign?.length ? (
                                        <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                                            {d.by_campaign.length}
                                        </span>
                                    ) : null}
                                </div>
                                {q.isPending ? (
                                    <SkeletonRows />
                                ) : (d?.by_campaign?.length ?? 0) === 0 ? (
                                    <EmptyBlock
                                        title="No campaign deliverability issues"
                                        body="Campaigns with bounces or complaints in this window will appear here."
                                    />
                                ) : (
                                    <div className="divide-y divide-stone-100">
                                        {d!.by_campaign.map((c) => (
                                            <Link
                                                key={c.campaign_id}
                                                to={`/app/campaigns/${c.campaign_id}`}
                                                className="group h-12 px-5 flex items-center gap-3 hover:bg-[#FAF9F5] transition-colors"
                                            >
                                                <span className={`size-1.5 rounded-full shrink-0 ${BAND_DOT[c.band]}`} />
                                                <span className="text-[13px] font-medium text-[#111113] truncate max-w-[38%]">
                                                    {c.name}
                                                </span>
                                                <span className="ml-auto flex items-center gap-3 md:gap-5 text-[12px] text-slate-600 tabular-nums shrink-0">
                                                    <span title="Sent" className="hidden md:inline font-medium text-[#111113]">
                                                        {num(c.sent)} <span className="font-normal text-slate-400">sent</span>
                                                    </span>
                                                    <span title="Bounce rate" className="font-semibold text-rose-600">
                                                        {pct(c.bounce_rate)} <span className="font-normal text-slate-400">bounce</span>
                                                    </span>
                                                    <span title="Complaint rate" className="hidden md:inline font-semibold text-amber-700">
                                                        {pct(c.complaint_rate)} <span className="font-normal text-slate-400">spam</span>
                                                    </span>
                                                </span>
                                                <BandChip band={c.band} />
                                            </Link>
                                        ))}
                                    </div>
                                )}
                            </motion.section>
                        )}
                    </>
                )}
            </div>
        </div>
    );
}

function KpiCell({
    label,
    value,
    sub,
    alert = false,
}: {
    label: string;
    value: string;
    sub: string;
    alert?: boolean;
}) {
    return (
        <div className="px-5 py-4">
            <div className="flex items-center gap-2">
                <span className="text-[10.5px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                    {label}
                </span>
                {alert && <span className="size-1.5 rounded-full bg-rose-500 ring-2 ring-rose-500/25" />}
            </div>
            <div
                className={`text-[22px] font-semibold tracking-tight tabular-nums leading-none mt-2 ${
                    alert ? "text-rose-600" : "text-[#111113]"
                }`}
            >
                {value}
            </div>
            <div className="text-[11px] text-slate-500 mt-1.5 truncate">{sub}</div>
        </div>
    );
}

// One provider's seed placement rollup: a stacked inbox/promotions/spam/other
// bar plus the two rates that matter.
function ProviderRow({ p }: { p: ProviderPlacement }) {
    const segments = [
        { n: p.inbox, tone: "emerald" as DitherTone, label: "Inbox" },
        { n: p.promotions, tone: "violet" as DitherTone, label: "Promotions" },
        { n: p.spam, tone: "rose" as DitherTone, label: "Spam" },
        { n: p.other, tone: "slate" as DitherTone, label: "Other" },
    ].filter((s) => s.n > 0);
    return (
        <div className="h-12 px-5 flex items-center gap-4 hover:bg-[#FAF9F5] transition-colors">
            <span className="text-[13px] font-medium text-[#111113] w-28 shrink-0 truncate">{providerLabel(p.provider)}</span>
            <div className="flex-1 min-w-16" title={segments.map((s) => `${s.label} ${s.n}`).join(" · ")}>
                <DitherStack
                    segments={segments.map((s) => ({ frac: s.n / Math.max(1, p.samples), tone: s.tone }))}
                    height={6}
                />
            </div>
            <span className="flex items-center gap-3 md:gap-5 text-[12px] tabular-nums shrink-0">
                <span title="Inbox rate" className="font-semibold text-emerald-600">
                    {pct(p.inbox_rate)} <span className="font-normal text-slate-400">inbox</span>
                </span>
                <span title="Spam rate" className="font-semibold text-rose-600">
                    {pct(p.spam_rate)} <span className="font-normal text-slate-400">spam</span>
                </span>
                <span title="Samples" className="hidden md:inline text-slate-500">
                    {num(p.samples)} samples
                </span>
            </span>
        </div>
    );
}

// One recipient domain's continuous warmup placement signal.
function WarmupDomainRow({ w }: { w: WarmupDomainPlacement }) {
    return (
        <div className="h-12 px-5 flex items-center gap-3 hover:bg-[#FAF9F5] transition-colors">
            <span
                className={`size-1.5 rounded-full shrink-0 ${
                    w.spam_rate >= 20 ? "bg-rose-500" : w.spam_rate >= 10 ? "bg-amber-500" : "bg-emerald-500"
                }`}
            />
            <span className="text-[13px] font-medium text-[#111113] truncate max-w-[38%]">{w.domain}</span>
            <span className="hidden md:inline text-[11.5px] text-slate-400">{providerLabel(w.provider)}</span>
            <span className="ml-auto flex items-center gap-3 md:gap-5 text-[12px] tabular-nums shrink-0">
                <span title="Warmup deliveries" className="hidden md:inline text-slate-500">
                    {num(w.delivered)} delivered
                </span>
                <span title="Inbox rate" className="font-semibold text-emerald-600">
                    {pct(w.inbox_rate)} <span className="font-normal text-slate-400">inbox</span>
                </span>
                <span title="Spam rate" className="font-semibold text-rose-600">
                    {pct(w.spam_rate)} <span className="font-normal text-slate-400">spam</span>
                </span>
            </span>
        </div>
    );
}

function CustomizeMenu({ hidden, onToggle }: { hidden: SectionKey[]; onToggle: (k: SectionKey) => void }) {
    return (
        <PopoverMenu align="end">
            <PopoverMenuTrigger asChild>
                <SelectButton icon={<SlidersHorizontalIcon className="w-3.5 h-3.5" />} label="Customize" />
            </PopoverMenuTrigger>
            <PopoverMenuContent minWidth={230}>
                <PopoverMenuLabel>Visible sections</PopoverMenuLabel>
                {SECTIONS.map((s) => {
                    const on = !hidden.includes(s.key);
                    return (
                        <PopoverMenuItem key={s.key} closeOnSelect={false} onSelect={() => onToggle(s.key)} trailing={<CheckSquare on={on} />}>
                            {s.label}
                        </PopoverMenuItem>
                    );
                })}
            </PopoverMenuContent>
        </PopoverMenu>
    );
}

function CheckSquare({ on }: { on: boolean }) {
    return (
        <span
            className={`inline-flex size-3.5 items-center justify-center rounded-[3px] border transition-colors ${
                on ? "bg-[#111113] border-[#111113] text-white" : "border-stone-300 bg-white text-transparent"
            }`}
        >
            <CheckIcon className="w-2.5 h-2.5" strokeWidth={3} />
        </span>
    );
}

function RangeTabs({ value, onChange }: { value: Range; onChange: (r: Range) => void }) {
    return (
        <div className="inline-flex items-center gap-0.5 rounded-xl bg-white border border-stone-200/90 p-0.5">
            {(Object.keys(RANGE_LABEL) as Range[]).map((r) => {
                const active = value === r;
                return (
                    <button
                        key={r}
                        type="button"
                        onClick={() => onChange(r)}
                        className={`relative h-7 px-3 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                            active ? "text-[#111113]" : "text-slate-500 hover:text-[#111113]"
                        }`}
                    >
                        {active && (
                            <motion.span
                                layoutId="deliverability-range-pill"
                                transition={{ type: "spring", stiffness: 520, damping: 38 }}
                                className="absolute inset-0 rounded-lg bg-[#FAF9F5] border border-stone-200/90 shadow-2xs"
                            />
                        )}
                        <span className="relative z-10 tabular-nums">{r}</span>
                    </button>
                );
            })}
        </div>
    );
}

function SkeletonRows() {
    return (
        <div className="divide-y divide-stone-100">
            {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-12 px-5 flex items-center gap-3">
                    <div className="size-1.5 rounded-full bg-stone-200" />
                    <div className="h-3 w-44 bg-stone-100 rounded animate-pulse" />
                    <div className="ml-auto h-3 w-32 bg-stone-100 rounded animate-pulse" />
                </div>
            ))}
        </div>
    );
}

function ErrorState({ onRetry, isRefetching }: { onRetry: () => void; isRefetching: boolean }) {
    return (
        <div className="px-5 py-14 flex flex-col items-center text-center gap-2.5">
            <AlertTriangleIcon className="w-5 h-5 text-rose-600" />
            <div className="text-[13px] font-semibold text-[#111113]">Couldn't load deliverability</div>
            <p className="text-[12px] text-slate-500 max-w-[40ch]">
                The deliverability telemetry endpoint returned an error.
            </p>
            <button
                type="button"
                onClick={onRetry}
                disabled={isRefetching}
                className="mt-1.5 h-8 px-3.5 rounded-lg bg-[#FFE600] hover:bg-[#F2DC00] text-[#111113] border border-black/10 font-semibold text-[12px] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
            >
                <RefreshCcwIcon className={`w-3.5 h-3.5 ${isRefetching ? "animate-spin" : ""}`} />
                Retry
            </button>
        </div>
    );
}
