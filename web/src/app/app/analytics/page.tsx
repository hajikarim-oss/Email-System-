import { NoAccess } from "@/components/layout/NoAccess";
import { usePermission } from "@/hooks/usePermission";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import {
    ActivityIcon,
    AlertTriangleIcon,
    ArrowUpRightIcon,
    Loader2Icon,
    MailCheckIcon,
    MousePointerClickIcon,
    RefreshCcwIcon,
    ReplyIcon,
    SendIcon,
    TriangleAlertIcon,
} from "lucide-react";
import { EmptyBlock } from "@/components/layout/Page";
import { MultiTrend, type TrendSeries } from "@/components/ui/charts";
import { TONE_DOT } from "@/components/ui/tones";
import type { DitherTone } from "@/components/ui/dither";
import AnalyticsShareButton from "@/components/app/analytics/AnalyticsShareButton";
import useDashboard from "@/lib/api/hooks/app/analytics/useDashboard";

const AUTO_OPENS_TIP = "Auto-opens: pixel fetches from privacy proxies (e.g. Apple Mail) or within seconds of sending, not a person reading";
const AUTO_CLICKS_TIP = "Auto-clicks: links followed by a security gateway scanning the email, not a person; not counted as clicks";

type Range = "7d" | "30d" | "90d";
type Metric = "sent" | "opens" | "clicks" | "replies";

const RANGE_LABEL: Record<Range, string> = {
    "7d": "Last 7 days",
    "30d": "Last 30 days",
    "90d": "Last 90 days",
};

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

export default function AnalyticsPage() {
    const canView = usePermission("VIEW_ANALYTICS");
    const [range, setRange] = useState<Range>("7d");
    // Legend toggles: every metric charts together; hidden ones drop out.
    const [hiddenMetrics, setHiddenMetrics] = useState<Metric[]>([]);
    const dash = useDashboard(range);
    const d = dash.data;
    const os = d?.overall_stats;

    const toggleMetric = (k: Metric) =>
        setHiddenMetrics((cur) => {
            if (cur.includes(k)) return cur.filter((x) => x !== k);
            // Keep at least one series on the graph.
            if (cur.length >= METRICS.length - 1) return cur;
            return [...cur, k];
        });

    const trend = useMemo(() => {
        const rows = d?.daily_trend ?? [];
        const series: TrendSeries[] = METRICS.filter((m) => !hiddenMetrics.includes(m.key)).map((m) => ({
            key: m.key,
            label: m.label,
            tone: m.tone,
            values: rows.map((p) => p[m.key] ?? 0),
        }));
        return { labels: rows.map((p) => p.date), series };
    }, [d?.daily_trend, hiddenMetrics]);

    const breakdown = [
        { label: "Sent", value: os?.total_emails_sent, icon: SendIcon, dot: "bg-slate-400" },
        {
            label: "Opens",
            value: os?.total_opens,
            icon: MailCheckIcon,
            dot: "bg-emerald-500",
            note: os?.machine_opens ? `${num(os.machine_opens)} auto` : undefined,
            noteTitle: AUTO_OPENS_TIP,
        },
        {
            label: "Clicks",
            value: os?.total_clicks,
            icon: MousePointerClickIcon,
            dot: "bg-violet-500",
            note: os?.machine_clicks ? `${num(os.machine_clicks)} auto` : undefined,
            noteTitle: AUTO_CLICKS_TIP,
        },
        { label: "Replies", value: os?.total_replies, icon: ReplyIcon, dot: "bg-amber-500" },
        { label: "Bounces", value: os?.total_bounces, icon: TriangleAlertIcon, dot: "bg-rose-500" },
    ];

    const shareData = {
        title: "Workspace performance",
        subtitle: RANGE_LABEL[range],
        metrics: [
            { label: "Sent", value: num(os?.total_emails_sent), sub: "emails" },
            { label: "Open rate", value: pct(os?.open_rate) },
            { label: "Reply rate", value: pct(os?.reply_rate) },
            { label: "Bounce rate", value: pct(os?.bounce_rate) },
        ],
        daily: (d?.daily_trend ?? []).map((p) => ({ label: p.date, value: p.sent })),
    };

    if (!canView) return <NoAccess feature="analytics" permissionLabel="View analytics" />;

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
                            Analytics
                        </h1>
                        <p className="text-[13px] text-slate-600 mt-1.5">
                            Deliverability and engagement across the workspace
                        </p>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                        <RangeTabs value={range} onChange={setRange} />
                        <AnalyticsShareButton data={shareData} filename={`warmbly-analytics-${range}.png`} />
                    </div>
                </motion.header>

                {/* Obsidian Hero Performance Summary */}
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
                    <div className="relative z-10 grid lg:grid-cols-[1.2fr_1fr] gap-6 items-center">
                        <div>
                            <div className="inline-flex items-center gap-2 text-[11px] uppercase tracking-[0.14em] text-white/60 font-semibold">
                                <span
                                    className={`size-1.5 rounded-full ${
                                        os && os.total_emails_sent > 0 ? "bg-[#FFE600]" : "bg-white/30"
                                    }`}
                                />
                                {RANGE_LABEL[range]} · Workspace throughput
                            </div>
                            <div className="mt-3 flex items-baseline gap-3 flex-wrap">
                                <span className="font-editorial text-[40px] sm:text-[46px] font-normal tracking-tight leading-none text-white tabular-nums">
                                    {dash.isPending ? "—" : num(os?.total_emails_sent)}
                                </span>
                                <span className="text-[13px] text-white/60">emails sent</span>
                            </div>
                            <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px] text-white/70 tabular-nums">
                                <span>
                                    <strong className="font-semibold text-white">
                                        {dash.isPending ? "—" : num(os?.total_opens)}
                                    </strong>{" "}
                                    opens
                                </span>
                                <span>
                                    <strong className="font-semibold text-[#FFE600]">
                                        {dash.isPending ? "—" : num(os?.total_replies)}
                                    </strong>{" "}
                                    replies
                                </span>
                                <span>
                                    <strong className="font-semibold text-white">
                                        {dash.isPending ? "—" : num(os?.total_clicks)}
                                    </strong>{" "}
                                    clicks
                                </span>
                            </div>
                        </div>

                        <div className="grid grid-cols-3 divide-x divide-white/10 rounded-xl border border-white/10 bg-white/[0.03]">
                            <div className="px-4 py-3.5">
                                <div className="text-[10px] uppercase tracking-[0.12em] text-white/55 font-semibold">
                                    Open rate
                                </div>
                                <div className="text-[22px] sm:text-[24px] font-semibold tracking-tight text-white tabular-nums leading-none mt-2">
                                    {dash.isPending ? "—" : pct(os?.open_rate)}
                                </div>
                                <div className="text-[10.5px] text-white/45 mt-1.5 truncate">after delivery</div>
                            </div>
                            <div className="px-4 py-3.5">
                                <div className="text-[10px] uppercase tracking-[0.12em] text-white/55 font-semibold">
                                    Reply rate
                                </div>
                                <div className="text-[22px] sm:text-[24px] font-semibold tracking-tight text-[#FFE600] tabular-nums leading-none mt-2">
                                    {dash.isPending ? "—" : pct(os?.reply_rate)}
                                </div>
                                <div className="text-[10.5px] text-white/45 mt-1.5 truncate">incl. positive</div>
                            </div>
                            <div className="px-4 py-3.5">
                                <div className="text-[10px] uppercase tracking-[0.12em] text-white/55 font-semibold">
                                    Bounce rate
                                </div>
                                <div className="text-[22px] sm:text-[24px] font-semibold tracking-tight text-white tabular-nums leading-none mt-2">
                                    {dash.isPending ? "—" : pct(os?.bounce_rate)}
                                </div>
                                <div className="text-[10.5px] text-white/45 mt-1.5 truncate">hard + soft</div>
                            </div>
                        </div>
                    </div>
                </motion.section>

                {/* Unified Hairline KPI Strip */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.3, delay: 0.08, ease: [0.16, 1, 0.3, 1] }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 divide-y sm:divide-y-0 divide-x divide-stone-200/70"
                >
                    {breakdown.map((item) => {
                        const Icon = item.icon;
                        return (
                            <div key={item.label} className="px-5 py-4">
                                <div className="flex items-center gap-2">
                                    <Icon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                    <span className="text-[10.5px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                        {item.label}
                                    </span>
                                    <span className={`ml-auto size-1.5 rounded-full ${item.dot}`} />
                                </div>
                                <div className="text-[22px] font-semibold tracking-tight text-[#111113] tabular-nums leading-none mt-2">
                                    {dash.isPending ? "—" : num(item.value)}
                                </div>
                                <div className="text-[11px] text-slate-500 mt-1.5 min-h-[16px] truncate">
                                    {"note" in item && item.note ? (
                                        <span title={item.noteTitle} className="underline decoration-dotted decoration-stone-300 underline-offset-2 cursor-help">
                                            {item.note}
                                        </span>
                                    ) : (
                                        RANGE_LABEL[range].toLowerCase()
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </motion.section>

                {dash.isError ? (
                    <div className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden">
                        <ErrorState onRetry={() => dash.refetch()} isRefetching={dash.isFetching} />
                    </div>
                ) : (
                    <>
                        {/* Chart + Health Grid */}
                        <motion.div
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.32, delay: 0.12, ease: [0.16, 1, 0.3, 1] }}
                            className="grid lg:grid-cols-[1fr_320px] gap-5 items-start"
                        >
                            {/* Primary Trend Chart Card */}
                            <section className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden">
                                <div className="px-5 py-3.5 border-b border-stone-200/80 flex flex-wrap items-center justify-between gap-2.5">
                                    <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                        Email performance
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
                                    {dash.isPending ? (
                                        <div className="h-[280px] rounded-xl bg-stone-100/80 animate-pulse" />
                                    ) : (
                                        <MultiTrend
                                            labels={trend.labels}
                                            series={trend.series}
                                            height={280}
                                            emptyLabel="No sends in this window yet"
                                        />
                                    )}
                                </div>
                            </section>

                            {/* Side Rail: Breakdown + Account Health */}
                            <aside className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden">
                                <div className="px-5 py-3.5 border-b border-stone-200/80">
                                    <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                        Signal ledger
                                    </span>
                                </div>
                                <div className="divide-y divide-stone-100">
                                    {breakdown.map((q) => (
                                        <div key={q.label} className="h-10 px-5 flex items-center gap-2.5 hover:bg-[#FAF9F5] transition-colors">
                                            <span className={`size-1.5 rounded-full ${q.dot}`} />
                                            <span className="text-[12.5px] text-slate-700">{q.label}</span>
                                            {"note" in q && q.note && (
                                                <span
                                                    className="text-[10px] text-slate-400 font-mono"
                                                    title={q.noteTitle}
                                                >
                                                    {q.note}
                                                </span>
                                            )}
                                            <span className="ml-auto text-[12.5px] font-semibold text-[#111113] tabular-nums tracking-tight">
                                                {dash.isPending ? "—" : num(q.value)}
                                            </span>
                                        </div>
                                    ))}
                                </div>

                                {d?.account_health && (
                                    <div className="border-t border-stone-200/80">
                                        <div className="px-5 py-3 border-b border-stone-100 bg-[#FAF9F5]/60">
                                            <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                                Account health
                                            </span>
                                        </div>
                                        <div className="grid grid-cols-3 divide-x divide-stone-200/70 text-center">
                                            <HealthCell n={d.account_health.healthy_accounts} label="Healthy" tone="text-emerald-600" />
                                            <HealthCell n={d.account_health.warning_accounts} label="At risk" tone="text-amber-600" />
                                            <HealthCell n={d.account_health.error_accounts} label="Issues" tone="text-rose-600" />
                                        </div>
                                    </div>
                                )}
                            </aside>
                        </motion.div>

                        {/* Top Campaigns Ledger */}
                        <motion.section
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.34, delay: 0.16, ease: [0.16, 1, 0.3, 1] }}
                            className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
                        >
                            <div className="px-5 py-3.5 border-b border-stone-200/80 flex items-center justify-between gap-3">
                                <div className="flex items-center gap-2">
                                    <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                        Top campaigns
                                    </span>
                                    {d?.top_campaigns?.length ? (
                                        <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                                            {d.top_campaigns.length}
                                        </span>
                                    ) : null}
                                </div>
                                <Link
                                    to="/app/campaigns"
                                    className="inline-flex items-center gap-1 text-[12px] font-medium text-slate-600 hover:text-[#111113] transition-colors"
                                >
                                    All campaigns
                                    <ArrowUpRightIcon className="w-3.5 h-3.5" />
                                </Link>
                            </div>

                            {dash.isPending ? (
                                <div className="divide-y divide-stone-100">
                                    {Array.from({ length: 3 }).map((_, i) => (
                                        <div key={i} className="h-12 px-5 flex items-center gap-3">
                                            <div className="size-1.5 rounded-full bg-stone-200" />
                                            <div className="h-3 w-44 bg-stone-100 rounded animate-pulse" />
                                            <div className="ml-auto h-3 w-28 bg-stone-100 rounded animate-pulse" />
                                        </div>
                                    ))}
                                </div>
                            ) : (d?.top_campaigns?.length ?? 0) === 0 ? (
                                <EmptyBlock title="No campaign sends yet" body="Once a campaign starts sending, your best performers show up here." />
                            ) : (
                                <div className="divide-y divide-stone-100">
                                    {d!.top_campaigns.map((c) => {
                                        const dot =
                                            c.status === "active"
                                                ? "bg-emerald-500"
                                                : c.status === "paused"
                                                  ? "bg-amber-500"
                                                  : "bg-stone-300";
                                        return (
                                            <Link
                                                key={c.campaign_id}
                                                to={`/app/campaigns/${c.campaign_id}`}
                                                className="group h-12 px-5 flex items-center gap-3 hover:bg-[#FAF9F5] transition-colors"
                                            >
                                                <span className={`size-1.5 rounded-full shrink-0 ${dot}`} />
                                                <span className="text-[13px] font-medium text-[#111113] truncate max-w-[45%]">
                                                    {c.name}
                                                </span>
                                                <span className="ml-auto flex items-center gap-3 md:gap-5 text-[12px] text-slate-600 tabular-nums shrink-0">
                                                    <span title="Emails sent" className="font-medium text-[#111113]">
                                                        {num(c.emails_sent)} <span className="font-normal text-slate-400">sent</span>
                                                    </span>
                                                    <span title="Open rate" className="hidden md:inline font-semibold text-emerald-600">
                                                        {pct(c.open_rate)} <span className="font-normal text-slate-400">open</span>
                                                    </span>
                                                    <span title="Reply rate" className="font-semibold text-amber-700">
                                                        {pct(c.reply_rate)} <span className="font-normal text-slate-400">reply</span>
                                                    </span>
                                                </span>
                                            </Link>
                                        );
                                    })}
                                </div>
                            )}
                        </motion.section>

                        {/* Recent Activity Ledger */}
                        <motion.section
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.36, delay: 0.2, ease: [0.16, 1, 0.3, 1] }}
                            className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
                        >
                            <div className="px-5 py-3.5 border-b border-stone-200/80 flex items-center gap-2">
                                <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                    Recent activity
                                </span>
                                {d?.recent_activity?.length ? (
                                    <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                                        {d.recent_activity.length}
                                    </span>
                                ) : null}
                            </div>

                            {dash.isPending ? (
                                <div className="divide-y divide-stone-100">
                                    {Array.from({ length: 4 }).map((_, i) => (
                                        <div key={i} className="h-11 px-5 flex items-center gap-3">
                                            <div className="size-3.5 rounded-full bg-stone-100" />
                                            <div className="h-3 w-64 bg-stone-100 rounded animate-pulse" />
                                        </div>
                                    ))}
                                </div>
                            ) : (d?.recent_activity?.length ?? 0) === 0 ? (
                                <EmptyBlock title="Nothing yet" body="Opens, clicks, replies and bounces will stream in here as your campaigns send." />
                            ) : (
                                <div className="divide-y divide-stone-100">
                                    {d!.recent_activity.map((a, i) => (
                                        <ActivityRow key={i} a={a} />
                                    ))}
                                </div>
                            )}
                        </motion.section>
                    </>
                )}
            </div>
        </div>
    );
}

function HealthCell({ n, label, tone }: { n: number; label: string; tone: string }) {
    return (
        <div className="py-3.5 px-2">
            <div className={`text-[20px] font-semibold tracking-tight tabular-nums leading-none ${tone}`}>{n}</div>
            <div className="text-[10px] uppercase tracking-[0.12em] text-slate-500 font-medium mt-1.5">{label}</div>
        </div>
    );
}

const ACTIVITY_TONE: Record<string, { tone: string; verb: string }> = {
    sent: { tone: "text-slate-500", verb: "Sent to" },
    opened: { tone: "text-emerald-600", verb: "Opened by" },
    clicked: { tone: "text-violet-600", verb: "Clicked by" },
    replied: { tone: "text-amber-700", verb: "Reply from" },
    bounced: { tone: "text-rose-600", verb: "Bounced" },
};

function ActivityRow({ a }: { a: { type: string; campaign_name: string; contact_email: string; timestamp: string } }) {
    const meta = ACTIVITY_TONE[a.type] ?? { tone: "text-slate-500", verb: a.type };
    return (
        <div className="h-11 px-5 flex items-center gap-3 hover:bg-[#FAF9F5] transition-colors">
            <ActivityIcon className={`w-3.5 h-3.5 shrink-0 ${meta.tone}`} />
            <span className="text-[12.5px] text-[#111113] truncate">
                <span className={`font-medium ${meta.tone}`}>{meta.verb}</span> {a.contact_email}
            </span>
            <span className="text-[12px] text-slate-400 truncate hidden md:inline">{a.campaign_name}</span>
            <span className="ml-auto font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                <span className="md:hidden">
                    {new Date(a.timestamp).toLocaleString("en-US", { month: "short", day: "numeric" })}
                </span>
                <span className="hidden md:inline">
                    {new Date(a.timestamp).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                </span>
            </span>
        </div>
    );
}

function RangeTabs({ value, onChange }: { value: Range; onChange: (v: Range) => void }) {
    const opts: Range[] = ["7d", "30d", "90d"];
    return (
        <div className="inline-flex items-center gap-0.5 rounded-xl bg-white border border-stone-200/90 p-0.5">
            {opts.map((o) => {
                const active = value === o;
                return (
                    <button
                        key={o}
                        type="button"
                        onClick={() => onChange(o)}
                        className={`relative h-7 px-3 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                            active ? "text-[#111113]" : "text-slate-500 hover:text-[#111113]"
                        }`}
                    >
                        {active && (
                            <motion.span
                                layoutId="analytics-range-pill"
                                transition={{ type: "spring", stiffness: 520, damping: 38 }}
                                className="absolute inset-0 rounded-lg bg-[#FAF9F5] border border-stone-200/90 shadow-2xs"
                            />
                        )}
                        <span className="relative z-10 tabular-nums">{o}</span>
                    </button>
                );
            })}
        </div>
    );
}

function ErrorState({ onRetry, isRefetching }: { onRetry: () => void; isRefetching: boolean }) {
    return (
        <div className="px-5 py-14 text-center">
            <AlertTriangleIcon className="w-5 h-5 text-rose-600 mx-auto mb-2.5" />
            <p className="text-[13px] text-[#111113] font-semibold">Couldn't load analytics</p>
            <p className="text-[12px] text-slate-500 mt-1 max-w-[44ch] mx-auto leading-relaxed">
                The request failed. The backend may be down or returning an error.
            </p>
            <button
                type="button"
                onClick={onRetry}
                disabled={isRefetching}
                className="mt-4 h-8 px-3.5 rounded-lg bg-[#FFE600] hover:bg-[#F2DC00] text-[#111113] border border-black/10 font-semibold text-[12px] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
            >
                {isRefetching ? <Loader2Icon className="w-3.5 h-3.5 animate-spin" /> : <RefreshCcwIcon className="w-3.5 h-3.5" />}
                Try again
            </button>
        </div>
    );
}
