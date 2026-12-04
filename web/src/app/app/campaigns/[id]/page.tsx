import { useMemo, useState } from "react";
import { motion } from "framer-motion";
import {
    MailCheckIcon,
    MousePointerClickIcon,
    ReplyIcon,
    SendIcon,
    TriangleAlertIcon,
} from "lucide-react";
import { useCampaign } from "@/hooks/context/campaign";
import useCampaignAnalytics from "@/lib/api/hooks/app/analytics/useCampaignAnalytics";
import type { CampaignEngagementBreakdown, EngagementBucket } from "@/lib/api/models/app/analytics/CampaignAnalytics";
import useCampaignDailyStats from "@/lib/api/hooks/app/analytics/useCampaignDailyStats";
import { MultiTrend, type TrendSeries } from "@/components/ui/charts";
import { TONE_DOT } from "@/components/ui/tones";
import type { DitherTone } from "@/components/ui/dither";
import AnalyticsShareButton from "@/components/app/analytics/AnalyticsShareButton";
import TaskPreview from "@/components/app/campaigns/TaskPreview";
import CampaignFormsPanel from "@/components/app/campaigns/CampaignFormsPanel";
import AnimatedNumber from "@/components/ui/AnimatedNumber";
import AdvisorStrip from "@/components/app/advisor/AdvisorStrip";
import { cn } from "@/lib/utils";

const AUTO_OPENS_TIP = "Auto-opens: pixel fetches from privacy proxies (e.g. Apple Mail) or within seconds of sending, not a person reading";
const AUTO_CLICKS_TIP = "Auto-clicks: links followed by a security gateway scanning the email, not a person; not counted as clicks";

const pctFmt = (v: number) => `${v.toFixed(1)}%`;

type Metric = "sent" | "opens" | "clicks" | "replies";
type DetailTab = "all" | "trend" | "steps" | "audience";

const DETAIL_TABS: { key: DetailTab; label: string }[] = [
    { key: "all", label: "All" },
    { key: "trend", label: "Daily trend" },
    { key: "steps", label: "Steps" },
    { key: "audience", label: "Audience & forms" },
];

const METRICS: { key: Metric; label: string; tone: DitherTone }[] = [
    { key: "sent", label: "Sent", tone: "sky" },
    { key: "opens", label: "Opens", tone: "emerald" },
    { key: "clicks", label: "Clicks", tone: "violet" },
    { key: "replies", label: "Replies", tone: "amber" },
];

function pct(v: number | undefined): string {
    return v == null ? "—" : `${v.toFixed(1)}%`;
}
function num(v: number | undefined): string {
    return (v ?? 0).toLocaleString();
}

export default function CampaignOverview() {
    const campaign = useCampaign();
    const id = campaign?.id ?? "";

    const analytics = useCampaignAnalytics(id);
    const daily = useCampaignDailyStats(id);

    const [detailTab, setDetailTab] = useState<DetailTab>("all");

    // Legend toggles: every metric charts together; hidden ones drop out.
    const [hiddenMetrics, setHiddenMetrics] = useState<Metric[]>([]);
    const toggleMetric = (k: Metric) =>
        setHiddenMetrics((cur) => {
            if (cur.includes(k)) return cur.filter((x) => x !== k);
            // Keep at least one series on the graph.
            if (cur.length >= METRICS.length - 1) return cur;
            return [...cur, k];
        });

    const summary = analytics.data?.summary;
    const sequences = analytics.data?.steps ?? [];
    const dailyStats = daily.data ?? [];

    const trend = useMemo(() => {
        const rows = daily.data ?? [];
        const series: TrendSeries[] = METRICS.filter((m) => !hiddenMetrics.includes(m.key)).map((m) => ({
            key: m.key,
            label: m.label,
            tone: m.tone,
            values: rows.map((d) => d[m.key] ?? 0),
        }));
        return { labels: rows.map((d) => d.date), series };
    }, [daily.data, hiddenMetrics]);

    const loading = analytics.isPending;
    const chartLoading = daily.isPending;
    const hasSends = (summary?.emails_sent ?? 0) > 0;

    const shareData = {
        title: campaign?.name ?? "Campaign",
        subtitle: "Campaign",
        metrics: [
            { label: "Sent", value: num(summary?.emails_sent), sub: "emails" },
            { label: "Open rate", value: pct(summary?.open_rate) },
            { label: "Reply rate", value: pct(summary?.reply_rate) },
            { label: "Bounce rate", value: pct(summary?.bounce_rate) },
        ],
        daily: dailyStats.map((d) => ({ label: d.date, value: d.sent })),
    };

    if (!campaign) {
        return (
            <div className="space-y-4">
                <div className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 md:grid-cols-5 divide-x divide-stone-200/70">
                    {[...Array(5)].map((_, i) => (
                        <div key={i} className="h-24 bg-white animate-pulse" />
                    ))}
                </div>
                <div className="h-56 bg-stone-100 rounded-2xl animate-pulse" />
            </div>
        );
    }

    const breakdown = [
        { label: "Sent", value: summary?.emails_sent, icon: SendIcon, dot: "bg-stone-400" },
        { label: "Opens", value: summary?.unique_opens, icon: MailCheckIcon, dot: "bg-emerald-500", note: summary?.machine_opens ? `${summary.machine_opens} auto` : undefined, noteTitle: AUTO_OPENS_TIP },
        { label: "Clicks", value: summary?.unique_clicks, icon: MousePointerClickIcon, dot: "bg-violet-500", note: summary?.machine_clicks ? `${summary.machine_clicks} auto` : undefined, noteTitle: AUTO_CLICKS_TIP },
        { label: "Replies", value: summary?.replies, icon: ReplyIcon, dot: "bg-amber-500" },
        { label: "Bounces", value: summary?.bounces, icon: TriangleAlertIcon, dot: "bg-rose-500" },
    ];

    const showTrend = detailTab === "all" || detailTab === "trend";
    const showSteps = detailTab === "all" || detailTab === "steps";
    const showAudience = detailTab === "all" || detailTab === "audience";

    return (
        <div className="space-y-5">
            {/* What the Advisor has found about THIS campaign, above the numbers
                that motivated it. Renders nothing when there is nothing wrong. */}
            <AdvisorStrip entityType="campaign" entityId={id} title="" limit={3} compact />

            {/* Asymmetric Obsidian Anchor + Unified Hairline KPI Strip */}
            <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
            >
                <div className="px-5 py-3 border-b border-stone-200/80 flex items-center gap-3">
                    <h2 className="font-editorial text-[19px] font-normal tracking-tight text-stone-950 leading-none">
                        Performance
                    </h2>
                    {campaign.status === "active" && (
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-700">
                            <span className="relative flex size-1.5">
                                <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-60 animate-ping" />
                                <span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
                            </span>
                            Live
                        </span>
                    )}
                    <div className="ml-auto flex items-center gap-2">
                        <AnalyticsShareButton
                            data={shareData}
                            filename={`warmbly-${campaign.id}.png`}
                        />
                    </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-[240px_1fr] divide-y lg:divide-y-0 lg:divide-x divide-stone-200/70">
                    {/* Obsidian primary volume anchor */}
                    <div
                        className="relative px-5 py-4 bg-[#111113] text-white overflow-hidden flex flex-col justify-between"
                        style={{
                            backgroundImage:
                                "radial-gradient(280px circle at 100% 0%, rgba(255, 230, 0, 0.14), transparent 65%)",
                        }}
                    >
                        <div className="flex items-center gap-2">
                            <span className="text-[10.5px] uppercase tracking-[0.14em] text-white/60 font-semibold">
                                Emails sent
                            </span>
                            {hasSends && (
                                <span className="size-1.5 rounded-full bg-[#FFE600]" />
                            )}
                        </div>
                        <div className="mt-2.5 text-[30px] font-semibold tracking-tight leading-none text-white tabular-nums">
                            {loading ? "—" : <AnimatedNumber value={summary?.emails_sent ?? 0} />}
                        </div>
                        <div className="mt-2 text-[11px] text-white/55 font-mono tabular-nums">
                            {loading
                                ? "Syncing metrics…"
                                : `${num(summary?.replies)} replies · ${num(summary?.bounces)} bounces`}
                        </div>
                    </div>

                    {/* 4-column unified hairline rate strip */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 divide-x divide-stone-200/70 bg-white">
                        <div className="px-5 py-4">
                            <div className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                <MailCheckIcon className="w-3.5 h-3.5 text-stone-400" />
                                Open rate
                            </div>
                            <div className="mt-2.5 text-[24px] font-semibold tracking-tight leading-none text-stone-950 tabular-nums">
                                {loading ? "—" : <AnimatedNumber value={summary?.open_rate ?? 0} format={pctFmt} />}
                            </div>
                            <div className="mt-1.5 text-[11px] text-stone-500">after delivery</div>
                        </div>

                        <div className="px-5 py-4">
                            <div className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                <MousePointerClickIcon className="w-3.5 h-3.5 text-stone-400" />
                                Click rate
                            </div>
                            <div className="mt-2.5 text-[24px] font-semibold tracking-tight leading-none text-stone-950 tabular-nums">
                                {loading ? "—" : <AnimatedNumber value={summary?.click_rate ?? 0} format={pctFmt} />}
                            </div>
                            <div className="mt-1.5 text-[11px] text-stone-500">of delivered</div>
                        </div>

                        <div className="px-5 py-4">
                            <div className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                <ReplyIcon className="w-3.5 h-3.5 text-stone-400" />
                                Reply rate
                            </div>
                            <div
                                className={cn(
                                    "mt-2.5 text-[24px] font-semibold tracking-tight leading-none tabular-nums",
                                    (summary?.reply_rate ?? 0) > 0 ? "text-emerald-600" : "text-stone-950",
                                )}
                            >
                                {loading ? "—" : <AnimatedNumber value={summary?.reply_rate ?? 0} format={pctFmt} />}
                            </div>
                            <div className="mt-1.5 text-[11px] text-stone-500">incl. positive</div>
                        </div>

                        <div className="px-5 py-4">
                            <div className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                <TriangleAlertIcon className="w-3.5 h-3.5 text-stone-400" />
                                Bounce rate
                            </div>
                            <div
                                className={cn(
                                    "mt-2.5 text-[24px] font-semibold tracking-tight leading-none tabular-nums",
                                    (summary?.bounce_rate ?? 0) >= 5 ? "text-rose-600" : "text-stone-950",
                                )}
                            >
                                {loading ? "—" : <AnimatedNumber value={summary?.bounce_rate ?? 0} format={pctFmt} />}
                            </div>
                            <div className="mt-1.5 text-[11px] text-stone-500">hard + soft</div>
                        </div>
                    </div>
                </div>
            </motion.div>

            {/* Framer Motion layoutId view filter bar */}
            <div className="flex items-center justify-between gap-3 flex-wrap">
                <div
                    role="tablist"
                    aria-label="Campaign detail views"
                    className="inline-flex items-center p-0.5 rounded-lg bg-white border border-stone-200/90"
                >
                    {DETAIL_TABS.map((tab) => {
                        const active = detailTab === tab.key;
                        return (
                            <button
                                key={tab.key}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => setDetailTab(tab.key)}
                                className={cn(
                                    "relative h-7 px-3 rounded-md text-[12px] font-medium transition-colors cursor-pointer",
                                    active ? "text-white" : "text-stone-600 hover:text-stone-950",
                                )}
                            >
                                {active && (
                                    <motion.span
                                        layoutId="campaign-detail-section-pill"
                                        transition={{ type: "spring", stiffness: 420, damping: 32 }}
                                        className="absolute inset-0 rounded-md bg-[#111113]"
                                    />
                                )}
                                <span className="relative z-10">{tab.label}</span>
                            </button>
                        );
                    })}
                </div>
            </div>

            <div className="grid lg:grid-cols-[1fr_340px] gap-5 items-start">
                {/* Main analytics column */}
                <div className="space-y-5 min-w-0">
                    {showTrend && (
                        analytics.isError ? (
                            <div className="rounded-2xl border border-rose-200 bg-rose-50/40 px-5 py-8 text-center">
                                <p className="text-[13px] text-stone-950 font-medium">Couldn't load analytics</p>
                                <p className="text-[12px] text-stone-500 mt-1">The request failed — try refreshing.</p>
                            </div>
                        ) : (
                            <motion.div
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.25 }}
                                className="rounded-2xl border border-stone-200/90 overflow-hidden bg-white"
                            >
                                <div className="px-5 py-3 border-b border-stone-200/80 flex flex-wrap items-center gap-2.5">
                                    <span className="text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                        Daily performance
                                    </span>
                                    <div className="ml-auto inline-flex items-center gap-0.5 rounded-lg bg-[#FAF9F5] border border-stone-200/80 p-0.5">
                                        {METRICS.map((m) => {
                                            const visible = !hiddenMetrics.includes(m.key);
                                            return (
                                                <button
                                                    key={m.key}
                                                    type="button"
                                                    onClick={() => toggleMetric(m.key)}
                                                    className={cn(
                                                        "h-6 px-2.5 rounded-md text-[11px] font-medium transition-colors inline-flex items-center gap-1.5 cursor-pointer",
                                                        visible
                                                            ? "bg-white text-stone-950 border border-stone-200/80"
                                                            : "text-stone-400 hover:text-stone-700 border border-transparent",
                                                    )}
                                                >
                                                    <span className={`size-1.5 rounded-full ${visible ? TONE_DOT[m.tone] : "bg-stone-300"}`} />
                                                    {m.label}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                                <div className="px-5 py-4">
                                    {chartLoading ? (
                                        <div className="h-[280px] rounded-xl bg-stone-50 animate-pulse" />
                                    ) : (
                                        <MultiTrend
                                            labels={trend.labels}
                                            series={trend.series}
                                            height={280}
                                            emptyLabel={
                                                hasSends
                                                    ? "No activity in this window yet"
                                                    : "No sends yet — start the campaign to see performance"
                                            }
                                        />
                                    )}
                                </div>
                            </motion.div>
                        )
                    )}

                    {showSteps && (
                        <motion.div
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.25 }}
                            className="rounded-2xl border border-stone-200/90 overflow-hidden bg-white"
                        >
                            <div className="px-5 py-3 border-b border-stone-200/80 flex items-center gap-2">
                                <span className="text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                    Step performance
                                </span>
                                {sequences.length > 0 && (
                                    <span className="font-mono text-[10.5px] text-stone-400 tabular-nums">
                                        {sequences.length}
                                    </span>
                                )}
                            </div>
                            {loading ? (
                                <div className="divide-y divide-stone-100">
                                    {[...Array(2)].map((_, i) => (
                                        <div key={i} className="h-11 px-5 flex items-center gap-3">
                                            <div className="size-1.5 rounded-full bg-stone-200" />
                                            <div className="h-3 w-40 bg-stone-100 rounded animate-pulse" />
                                            <div className="ml-auto h-3 w-48 bg-stone-100 rounded animate-pulse" />
                                        </div>
                                    ))}
                                </div>
                            ) : sequences.length === 0 ? (
                                <div className="px-5 py-10 text-center">
                                    <p className="text-[13px] text-stone-800 font-medium mb-1">No step data yet</p>
                                    <p className="text-[12px] text-stone-500 max-w-[36ch] mx-auto leading-relaxed">
                                        Once steps start sending, per-step opens, clicks, and replies show up here.
                                    </p>
                                </div>
                            ) : (
                                <div className="divide-y divide-stone-100">
                                    <div className="h-8 px-5 bg-[#FAF9F5]/70 flex items-center gap-3 text-[10px] uppercase tracking-[0.14em] text-stone-400 font-semibold">
                                        <span className="flex-1 min-w-0">Step</span>
                                        <span className="w-14 text-right">Sent</span>
                                        <span className="w-14 text-right">Opens</span>
                                        <span className="w-14 text-right hidden md:block">Clicks</span>
                                        <span className="w-14 text-right">Replies</span>
                                        <span className="w-16 text-right hidden md:block">Bounces</span>
                                    </div>
                                    {sequences.map((s) => (
                                        <div
                                            key={s.step_id}
                                            className="h-11 px-5 flex items-center gap-3 hover:bg-[#FAF9F5] transition-colors"
                                        >
                                            <span className="flex items-center gap-2.5 flex-1 min-w-0">
                                                <span className="font-mono text-[11px] text-stone-400 tabular-nums shrink-0 w-4">
                                                    {s.position}
                                                </span>
                                                <span className="text-[13px] text-stone-950 font-medium truncate">{s.name}</span>
                                            </span>
                                            <span className="w-14 text-right font-mono text-[12px] text-stone-900 font-semibold tabular-nums">
                                                <AnimatedNumber value={s.emails_sent ?? 0} />
                                            </span>
                                            <span className="w-14 text-right font-mono text-[12px] text-emerald-600 font-medium tabular-nums">
                                                <AnimatedNumber value={s.opens ?? 0} />
                                            </span>
                                            <span className="w-14 text-right font-mono text-[12px] text-stone-600 tabular-nums hidden md:block">
                                                <AnimatedNumber value={s.clicks ?? 0} />
                                            </span>
                                            <span className="w-14 text-right font-mono text-[12px] text-amber-700 font-medium tabular-nums">
                                                <AnimatedNumber value={s.replies ?? 0} />
                                            </span>
                                            <span className="w-16 text-right font-mono text-[12px] text-rose-600 tabular-nums hidden md:block">
                                                <AnimatedNumber value={s.bounces ?? 0} />
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </motion.div>
                    )}

                    {showAudience && (
                        <>
                            <EngagementAudience breakdown={analytics.data?.engagement ?? null} loading={loading} />
                            <CampaignFormsPanel campaignId={id} />
                        </>
                    )}

                    {/* quick breakdown strip below sequence table, mobile-friendly summary */}
                    <div className="rounded-2xl border border-stone-200/90 overflow-hidden bg-white lg:hidden">
                        <div className="px-5 py-3 border-b border-stone-200/80">
                            <span className="text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                Totals
                            </span>
                        </div>
                        <div className="divide-y divide-stone-100">
                            {breakdown.map((q) => (
                                <div key={q.label} className="h-10 px-5 flex items-center gap-2.5 hover:bg-[#FAF9F5] transition-colors">
                                    <span className={`size-1.5 rounded-full ${q.dot}`} />
                                    <span className="text-[12.5px] text-stone-700">{q.label}</span>
                                    {q.note && (
                                        <span
                                            className="text-[10px] text-stone-400 font-mono"
                                            title={q.noteTitle}
                                        >
                                            {q.note}
                                        </span>
                                    )}
                                    <span className="ml-auto font-mono text-[12px] text-stone-900 font-semibold tabular-nums">
                                        {loading ? "—" : <AnimatedNumber value={q.value ?? 0} />}
                                    </span>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>

                {/* Live panel */}
                <aside className="space-y-5">
                    <TaskPreview campaignId={campaign.id} campaignStatus={campaign.status} idle={!!campaign.idle_since} />

                    <div className="rounded-2xl border border-stone-200/90 overflow-hidden bg-white hidden lg:block">
                        <div className="px-5 py-3 border-b border-stone-200/80">
                            <span className="text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                                Totals
                            </span>
                        </div>
                        <div className="divide-y divide-stone-100">
                            {breakdown.map((q) => (
                                <div key={q.label} className="h-10 px-5 flex items-center gap-2.5 hover:bg-[#FAF9F5] transition-colors">
                                    <span className={`size-1.5 rounded-full ${q.dot}`} />
                                    <span className="text-[12.5px] text-stone-700">{q.label}</span>
                                    {q.note && (
                                        <span
                                            className="text-[10px] text-stone-400 font-mono"
                                            title={q.noteTitle}
                                        >
                                            {q.note}
                                        </span>
                                    )}
                                    <span className="ml-auto font-mono text-[12px] text-stone-900 font-semibold tabular-nums">
                                        {loading ? "—" : <AnimatedNumber value={q.value ?? 0} />}
                                    </span>
                                </div>
                            ))}
                        </div>
                    </div>
                </aside>
            </div>
        </div>
    );
}

// Country names from the browser's own locale data; the code stays as the
// fallback for anything it does not know.
const REGION_NAMES = (() => {
    try {
        return new Intl.DisplayNames(undefined, { type: "region" });
    } catch {
        return null;
    }
})();

function countryName(code: string): string {
    if (!code) return "Unknown";
    try {
        return REGION_NAMES?.of(code.toUpperCase()) ?? code;
    } catch {
        return code;
    }
}

function bucketLabel(kind: "countries" | "clients" | "devices", key: string): string {
    if (kind === "countries") return countryName(key);
    if (!key) return "Unknown";
    if (kind === "devices") return key.charAt(0).toUpperCase() + key.slice(1);
    return key;
}

// Where and on what people opened and clicked: the busiest countries, mail
// clients and devices, from the per-event logs (human events only, so a
// security scanner's data centre never leads the list).
function EngagementAudience({
    breakdown,
    loading,
}: {
    breakdown: CampaignEngagementBreakdown | null;
    loading: boolean;
}) {
    const columns: { kind: "countries" | "clients" | "devices"; label: string; rows: EngagementBucket[] }[] = [
        { kind: "countries", label: "Country", rows: breakdown?.countries ?? [] },
        { kind: "clients", label: "Mail client", rows: breakdown?.clients ?? [] },
        { kind: "devices", label: "Device", rows: breakdown?.devices ?? [] },
    ];
    const empty = columns.every((c) => c.rows.length === 0);
    return (
        <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.25 }}
            className="rounded-2xl border border-stone-200/90 overflow-hidden bg-white"
        >
            <div className="px-5 py-3 border-b border-stone-200/80">
                <span className="text-[10.5px] uppercase tracking-[0.14em] text-stone-500 font-semibold">
                    Audience breakdown
                </span>
            </div>
            {loading ? (
                <div className="h-24 animate-pulse bg-stone-50" />
            ) : empty ? (
                <div className="px-5 py-8 text-center">
                    <p className="text-[13px] text-stone-800 font-medium mb-1">No opens or clicks yet</p>
                    <p className="text-[12px] text-stone-500 max-w-[36ch] mx-auto leading-relaxed">
                        Once people open and click, this shows which countries, mail clients and devices they did it from.
                    </p>
                </div>
            ) : (
                <div className="grid md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-stone-200/70">
                    {columns.map((c) => (
                        <div key={c.kind} className="min-w-0">
                            <div className="h-8 px-5 bg-[#FAF9F5]/70 border-b border-stone-100 flex items-center gap-3 text-[10px] uppercase tracking-[0.14em] text-stone-400 font-semibold">
                                <span className="flex-1 min-w-0">{c.label}</span>
                                <span className="w-12 text-right">Opens</span>
                                <span className="w-12 text-right">Clicks</span>
                            </div>
                            {c.rows.length === 0 ? (
                                <div className="px-5 py-3 text-[12px] text-stone-400">Nothing yet</div>
                            ) : (
                                <div className="divide-y divide-stone-100">
                                    {c.rows.map((r) => (
                                        <div key={r.key || "unknown"} className="h-9 px-5 flex items-center gap-3 hover:bg-[#FAF9F5] transition-colors">
                                            <span className="flex-1 min-w-0 text-[12.5px] text-stone-800 truncate" title={r.key || undefined}>
                                                {bucketLabel(c.kind, r.key)}
                                            </span>
                                            <span className="w-12 text-right font-mono text-[11.5px] text-emerald-600 font-medium tabular-nums">
                                                {r.opens}
                                            </span>
                                            <span className="w-12 text-right font-mono text-[11.5px] text-stone-600 tabular-nums">
                                                {r.clicks}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </motion.div>
    );
}
