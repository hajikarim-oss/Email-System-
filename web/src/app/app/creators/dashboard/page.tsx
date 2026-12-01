import React, { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
    ActivityIcon,
    ArrowUpRightIcon,
    CalendarIcon,
    CheckCircle2Icon,
    ClockIcon,
    ExternalLinkIcon,
    FilterIcon,
    GitForkIcon,
    InboxIcon,
    LayersIcon,
    MailIcon,
    MapPinIcon,
    PhoneIcon,
    PlusIcon,
    RefreshCwIcon,
    ReplyIcon,
    SendIcon,
    ShieldCheckIcon,
    SparklesIcon,
    TrendingUpIcon,
    UsersIcon,
    VideoIcon,
    ZapIcon,
} from "lucide-react";
import { authHeaders } from "@/lib/api/standaloneMock";
import { Page, PageBody, PageTopbar, TopbarAction } from "@/components/layout/Page";

interface MetaTokenTelemetry {
    label: string;
    igBusinessId: string;
    igUsername: string | null;
    isValid: boolean;
    status: "active" | "cooldown" | "expired";
    callsLastHour: number;
    hourlyLimit: number;
    callsLast24h: number;
    dailyLimit: number;
    cooldownRemainingSec: number;
    daysRemaining: number | null;
    neverExpires: boolean;
}

interface DailyProgressPayload {
    dailyQuota: number;
    hydrated24h: number;
    new24h: number;
    newRange?: number;
    indiaNewToday?: number;
    indiaNewRange?: number;
    hydrated1h: number;
    emails24h: number;
    yt24h: number;
    india24h: number;
    queue: {
        pending: number;
        processing: number;
        completed: number;
        skipped: number;
        failed: number;
        lookalikeProvider: string;
    };
    metaTokens: MetaTokenTelemetry[];
    hourlySeries: { hour_label: string; count: number }[];
    categories: { category: string; count: number; email_ready: number; yt_linked: number }[];
    recentCreators: {
        id: string;
        handle: string;
        fullName: string;
        avatarUrl: string | null;
        profileUrl: string;
        followersCount: number;
        followersRaw: string | null;
        category: string;
        city: string | null;
        primaryEmail: string | null;
        whatsappNumber: string | null;
        indiaSignal: boolean;
        youtubeUrl: string | null;
        youtubeSubs: string | null;
        erPct: string | null;
        updatedAt: string;
    }[];
    activeSeeds: {
        seedHandle: string;
        total: number;
        completed: number;
        pending: number;
        skipped: number;
        last_active: string;
    }[];
    tiers?: { tier: string; count: number; email_ready: number }[];
    cities?: { city: string; count: number; email_ready: number }[];
    languages?: { language: string; count: number }[];
    agencies?: { agency: string; count: number }[];
    outreachAndForm?: {
        sentToday: number;
        sentRange: number;
        sentLifetime: number;
        openedToday: number;
        openedRange: number;
        openRatePct: number;
        bouncedToday: number;
        bouncedRange: number;
        bounceRatePct: number;
        repliedToday: number;
        repliedRange: number;
        replyRatePct: number;
        invitesSent: number;
        formOpenedTotal: number;
        formPartialTotal: number;
        formFilledTotal: number;
        formOpenedToday: number;
        formOpenedRange?: number;
        formPartialToday: number;
        formPartialRange?: number;
        formFilledToday: number;
        formFilledRange?: number;
        formConversionPct: number;
    };
    dbTotals: {
        totalAll: number;
        verifiedIndian: number;
        emailReady: number;
        whatsappReady: number;
        ytApiV3: number;
        withCity?: number;
        withAiSummary?: number;
        enriched100: number;
        outreachSent?: number;
        outreachOpened?: number;
        outreachReplied?: number;
    };
    generatedAt: string;
}

const TEN_SAMPLE_SEEDS = [
    { handle: "rahulkumarkhurana01", niche: "Tech", tier: "Micro 31K" },
    { handle: "thestylepoint.in", niche: "Fashion", tier: "Micro 28K" },
    { handle: "studybuddyts", niche: "Education", tier: "Micro 40K" },
    { handle: "meenakshiuphar", niche: "Traveller", tier: "Micro 69K" },
    { handle: "theskintellectualgirl", niche: "Skincare", tier: "Macro 206K" },
    { handle: "javi_show_", niche: "Fitness", tier: "Macro 225K" },
    { handle: "kannav_bhardwaj", niche: "Gaming", tier: "Macro 370K" },
    { handle: "the.finance.engineer", niche: "Finance", tier: "Macro 375K" },
    { handle: "riseandshinefamily", niche: "Home Decor", tier: "Macro 379K" },
    { handle: "cookingwithreshu_", niche: "Food Blogger", tier: "Macro 453K" },
];

function fmtCompact(n?: number | null): string {
    if (!n || n <= 0) return "0";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
    return n.toLocaleString("en-IN");
}

function timeAgo(iso?: string): string {
    if (!iso) return "";
    const sec = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (sec < 60) return `${sec}s ago`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
}

export default function CreatorDashboardPage() {
    const navigate = useNavigate();
    const [rangeDays, setRangeDays] = useState<"1" | "7" | "30" | "90">("7");
    const [selectedCategory, setSelectedCategory] = useState<string>("");
    const [data, setData] = useState<DailyProgressPayload | null>(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);

    const fetchProgress = useCallback(async (silent = false) => {
        if (!silent) setRefreshing(true);
        try {
            const params = new URLSearchParams({ days: rangeDays });
            if (selectedCategory) params.set("category", selectedCategory);
            const res = await fetch(`/api/creators/harvest/daily-progress?${params.toString()}`, { headers: authHeaders() });
            if (res.ok) {
                const json = await res.json();
                setData(json);
            }
        } catch {
            // keep last snapshot
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, [rangeDays, selectedCategory]);

    useEffect(() => {
        fetchProgress();
        const timer = setInterval(() => fetchProgress(true), 15_000);
        return () => clearInterval(timer);
    }, [fetchProgress]);

    const quota = data?.dailyQuota || 8640;
    const hydrated24h = data?.hydrated24h || 0;
    const hydrated1h = data?.hydrated1h || 0;
    const quotaPct = Math.min(100, Math.round((hydrated24h / Math.max(1, quota)) * 100));
    const isActivelyHarvesting = Boolean(
        hydrated1h > 0 || (data?.queue?.processing || 0) > 0 || (data?.queue?.pending || 0) > 0
    );

    // Outreach & Form Funnel metrics strictly scoped to Troops Outreach (tbmtroop.com)
    const of = data?.outreachAndForm;
    const rangeLabel = rangeDays === "1" ? "Today" : `${rangeDays}d`;
    const sentCount = Number((rangeDays === "1" ? of?.sentToday : of?.sentRange) ?? 0);
    const openedCount = Number((rangeDays === "1" ? of?.openedToday : of?.openedRange) ?? 0);
    const bouncedCount = Number((rangeDays === "1" ? of?.bouncedToday : of?.bouncedRange) ?? 0);
    const repliesCount = Number((rangeDays === "1" ? of?.repliedToday : of?.repliedRange) ?? 0);
    const openRate = sentCount > 0 ? Math.min(100, Number(((openedCount / sentCount) * 100).toFixed(1))) : Number(of?.openRatePct || 0);
    const replyRate = sentCount > 0 ? Math.min(100, Number(((repliesCount / sentCount) * 100).toFixed(1))) : Number(of?.replyRatePct || 0);
    const bounceRate = sentCount > 0 ? Math.min(100, Number(((bouncedCount / sentCount) * 100).toFixed(1))) : Number(of?.bounceRatePct || 0);

    const handleExportCsv = () => {
        if (!data) return;
        const rows = [
            ["Metric", "Today (24h)", `Range (${rangeLabel})`, "Total / Lifetime"],
            ["Verified Indian Creators", String(data.india24h || 0), "-", String(data.dbTotals.verifiedIndian || 0)],
            ["Daily Harvest Quota", String(hydrated24h), `${quotaPct}%`, String(quota)],
            ["Emails Sent", String(of?.sentToday || 0), String(of?.sentRange || 0), String(of?.sentLifetime || 0)],
            ["Emails Opened", String(of?.openedToday || 0), String(of?.openedRange || 0), `${openRate}%`],
            ["Emails Bounced", String(of?.bouncedToday || 0), String(of?.bouncedRange || 0), `${bounceRate}%`],
            ["Emails Replied", String(of?.repliedToday || 0), String(of?.repliedRange || 0), `${replyRate}%`],
            ["Intake Form Opened", String(of?.formOpenedToday || 0), "-", String(of?.formOpenedTotal || 0)],
            ["Intake Form Partial", String(of?.formPartialToday || 0), "-", String(of?.formPartialTotal || 0)],
            ["Intake Form Filled (100%)", String(of?.formFilledToday || 0), "-", String(of?.formFilledTotal || 0)],
        ];
        const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `tbm-creator-dashboard-${rangeLabel}-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    // Hourly series with capped outlier scale so normal 40–100/hr bars remain clearly visible alongside a 2K batch spike
    const hourlySeries = data?.hourlySeries || [];
    const sortedCounts = [...hourlySeries].map((h) => h.count).sort((a, b) => a - b);
    const p85Max = sortedCounts.length > 0 ? sortedCounts[Math.min(sortedCounts.length - 1, Math.floor(sortedCounts.length * 0.85))] : 100;
    const visualCap = Math.max(50, p85Max * 1.4);
    const peakHour = Math.max(0, ...hourlySeries.map((h) => h.count));

    const seedByHandle = new Map(
        (data?.activeSeeds || []).map((s) => [s.seedHandle.toLowerCase().replace(/^@+/, ""), s])
    );

    const formTotalEngaged = Math.max(
        1,
        (of?.invitesSent || 0) + (of?.formOpenedTotal || 0) + (of?.formPartialTotal || 0) + (of?.formFilledTotal || 0)
    );

    return (
        <Page>
            {/* Native TBM PageTopbar — single clean header, no duplicate hero block */}
            <PageTopbar
                eyebrow="Creator Dashboard"
                badges={
                    <div className="flex items-center gap-1.5">
                        <span
                            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                                isActivelyHarvesting
                                    ? "bg-emerald-50 text-emerald-700 border border-emerald-200/80"
                                    : "bg-slate-100 text-slate-600 border border-slate-200"
                            }`}
                        >
                            <span
                                className={`w-1.5 h-1.5 rounded-full ${
                                    isActivelyHarvesting ? "bg-emerald-500 animate-pulse" : "bg-slate-400"
                                }`}
                            />
                            {isActivelyHarvesting ? "8K/Day Live" : "Standby"}
                        </span>
                        {selectedCategory && (
                            <button
                                type="button"
                                onClick={() => setSelectedCategory("")}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-[#FFF9DB] text-slate-900 border border-amber-300 cursor-pointer hover:bg-amber-100"
                            >
                                <span>{selectedCategory}</span>
                                <span>×</span>
                            </button>
                        )}
                    </div>
                }
            >
                {/* Niche / Category Filter */}
                <div className="relative inline-flex items-center shrink-0">
                    <FilterIcon className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 pointer-events-none" />
                    <select
                        value={selectedCategory}
                        onChange={(e) => setSelectedCategory(e.target.value)}
                        aria-label="Filter by Creator Niche"
                        className={`h-7 pl-7 pr-6 rounded-md border text-[12px] font-medium cursor-pointer transition-colors appearance-none shadow-2xs ${
                            selectedCategory
                                ? "border-amber-300 bg-[#FFF9DB]/80 text-slate-900 font-semibold"
                                : "border-slate-200 bg-white hover:bg-slate-50 text-slate-700"
                        }`}
                    >
                        <option value="">All Niches ({(data?.categories || []).length || 16})</option>
                        {(data?.categories || []).map((c) => (
                            <option key={c.category} value={c.category}>
                                {c.category} ({c.count})
                            </option>
                        ))}
                    </select>
                </div>

                {/* Date Range Segmented Filter: Today / 7d / 30d / 90d */}
                <div className="inline-flex items-center gap-0.5 rounded-lg border border-slate-200/80 bg-slate-100/90 p-0.5 shadow-2xs shrink-0">
                    {(
                        [
                            { id: "1", label: "Today" },
                            { id: "7", label: "7 Days" },
                            { id: "30", label: "30 Days" },
                            { id: "90", label: "90 Days" },
                        ] as const
                    ).map((opt) => (
                        <button
                            key={opt.id}
                            type="button"
                            onClick={() => setRangeDays(opt.id)}
                            className={`h-6 px-2.5 rounded-md text-[12px] font-medium transition-all cursor-pointer shrink-0 ${
                                rangeDays === opt.id
                                    ? "bg-white text-slate-900 shadow-xs font-semibold"
                                    : "text-slate-500 hover:text-slate-800 hover:bg-slate-200/50"
                            }`}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>

                <button
                    type="button"
                    onClick={() => fetchProgress(false)}
                    disabled={refreshing}
                    className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-[12px] font-medium text-slate-700 transition-colors cursor-pointer disabled:opacity-50 shadow-2xs whitespace-nowrap shrink-0"
                    title="Sync Telemetry"
                >
                    <RefreshCwIcon className={`w-3.5 h-3.5 text-slate-500 shrink-0 ${refreshing ? "animate-spin text-slate-900" : ""}`} />
                    <span>Sync</span>
                </button>

                <button
                    type="button"
                    onClick={handleExportCsv}
                    className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-stone-200/90 bg-white hover:bg-stone-50 text-[12px] font-medium text-slate-700 transition-colors cursor-pointer shadow-2xs whitespace-nowrap shrink-0"
                    title="Export Report (CSV)"
                >
                    <CalendarIcon className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    <span>Export CSV</span>
                </button>

                <TopbarAction
                    href="/app/creators/campaigns"
                    icon={<PlusIcon className="w-3.5 h-3.5 shrink-0" />}
                    className="whitespace-nowrap shrink-0"
                >
                    New Campaign
                </TopbarAction>
            </PageTopbar>

            <PageBody className="px-6 py-5 space-y-5 bg-[#FAF9F5] dark:bg-[#121212]">

                {/* Row 1: 6-Card Executive KPI Strip (ALL 6 respect Today / 7d / 30d / 90d!) */}
                <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
                    <button
                        type="button"
                        onClick={() => navigate("/app/creators")}
                        className="text-left p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 transition-all shadow-2xs cursor-pointer flex flex-col justify-between"
                    >
                        <div className="flex items-center justify-between text-slate-400 mb-2">
                            <span className="text-[11px] font-medium text-slate-500">New Indian ({rangeLabel})</span>
                            <UsersIcon className="w-3.5 h-3.5" />
                        </div>
                        <div className="text-2xl font-bold text-slate-900 dark:text-white tabular-nums leading-none">
                            {loading ? "…" : `+${(rangeDays === "1" ? (data?.indiaNewToday || 0) : (data?.indiaNewRange || 0)).toLocaleString()}`}
                        </div>
                        <div className="text-[10.5px] text-slate-500 mt-2 flex items-center justify-between">
                            <span className="truncate">{(data?.dbTotals.verifiedIndian || 0).toLocaleString()} total in DB</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/harvest")}
                        className="text-left p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 transition-all shadow-2xs cursor-pointer flex flex-col justify-between"
                    >
                        <div className="flex items-center justify-between text-slate-400 mb-2">
                            <span className="text-[11px] font-medium text-slate-500">Scouted Today (IST)</span>
                            <ZapIcon className="w-3.5 h-3.5 text-amber-500" />
                        </div>
                        <div className="text-2xl font-bold text-slate-900 dark:text-white tabular-nums leading-none">
                            {hydrated24h.toLocaleString()}{" "}
                            <span className="text-xs font-medium text-slate-400">/ {quota.toLocaleString()}</span>
                        </div>
                        <div className="text-[10.5px] text-emerald-700 dark:text-emerald-400 font-medium mt-2 flex items-center justify-between">
                            <span>+{data?.new24h || 0} new · +{hydrated1h}/hr ({quotaPct}%)</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/campaigns")}
                        className="text-left p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 transition-all shadow-2xs cursor-pointer flex flex-col justify-between"
                    >
                        <div className="flex items-center justify-between text-slate-400 mb-2">
                            <span className="text-[11px] font-medium text-slate-500">Emails Sent ({rangeLabel})</span>
                            <SendIcon className="w-3.5 h-3.5" />
                        </div>
                        <div className="text-2xl font-bold text-slate-900 dark:text-white tabular-nums leading-none">
                            {sentCount.toLocaleString()}
                        </div>
                        <div className="text-[10.5px] text-slate-500 mt-2 flex items-center justify-between">
                            <span className="truncate">{(of?.sentToday || 0).toLocaleString()} today · {fmtCompact(of?.sentLifetime)} all</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/campaigns")}
                        className="text-left p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 transition-all shadow-2xs cursor-pointer flex flex-col justify-between"
                    >
                        <div className="flex items-center justify-between text-slate-400 mb-2">
                            <span className="text-[11px] font-medium text-slate-500">Open Rate ({rangeLabel})</span>
                            <MailIcon className="w-3.5 h-3.5 text-blue-600" />
                        </div>
                        <div className="text-2xl font-bold text-slate-900 dark:text-white tabular-nums leading-none">
                            {openRate.toFixed(1)}%
                        </div>
                        <div className="text-[10.5px] text-slate-500 mt-2 flex items-center justify-between">
                            <span>{rangeDays === "1" ? `${openedCount.toLocaleString()} unique opens today` : `${(of?.openedToday || 0).toLocaleString()} today · ${openedCount.toLocaleString()} in ${rangeLabel}`}</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/inbox")}
                        className="text-left p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 transition-all shadow-2xs cursor-pointer flex flex-col justify-between"
                    >
                        <div className="flex items-center justify-between text-slate-400 mb-2">
                            <span className="text-[11px] font-medium text-slate-500">Replies &amp; Bounce</span>
                            <ReplyIcon className="w-3.5 h-3.5 text-emerald-600" />
                        </div>
                        <div className="text-2xl font-bold text-slate-900 dark:text-white tabular-nums leading-none">
                            {repliesCount.toLocaleString()}{" "}
                            <span className="text-xs font-semibold text-emerald-700">({replyRate.toFixed(1)}%)</span>
                        </div>
                        <div className={`text-[10.5px] font-medium mt-2 flex items-center justify-between ${bounceRate > 5 ? "text-rose-600" : "text-emerald-700"}`}>
                            <span>Bounce: {bounceRate.toFixed(1)}% ({bouncedCount} {rangeLabel})</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators")}
                        className="text-left p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 transition-all shadow-2xs cursor-pointer flex flex-col justify-between"
                    >
                        <div className="flex items-center justify-between text-slate-400 mb-2">
                            <span className="text-[11px] font-medium text-slate-500">Intake Forms ({rangeLabel})</span>
                            <CheckCircle2Icon className="w-3.5 h-3.5 text-[#5E43EC]" />
                        </div>
                        <div className="text-2xl font-bold text-slate-900 dark:text-white tabular-nums leading-none">
                            {(rangeDays === "1" ? (of?.formFilledToday || 0) : (of?.formFilledRange ?? of?.formFilledTotal ?? 0)).toLocaleString()}{" "}
                            <span className="text-xs font-semibold text-[#5E43EC]">filled</span>
                        </div>
                        <div className="text-[10.5px] text-slate-500 mt-2 flex items-center justify-between">
                            <span>{(of?.formFilledTotal || 0).toLocaleString()} all-time · {of?.formConversionPct || 0}% conv</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400" />
                        </div>
                    </button>
                </div>

                {/* Row 1b: Two Clear Side-by-Side Panels — Email Outreach (Left) + Creator Intake Form Funnel (Right) */}
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
                    {/* Left Panel (7 cols): Troops Email Outreach — consistent timeframe across all 4 metrics */}
                    <div className="xl:col-span-7 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs flex flex-col justify-between gap-4">
                        <div className="flex items-start justify-between flex-wrap gap-2">
                            <div>
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                                    <span>Troops Email Outreach</span>
                                    <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-[#FFF9DB] border border-amber-200 text-slate-900">
                                        tbmtroop.com
                                    </span>
                                    <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-[#FAF9F5] border border-slate-200 text-slate-600">
                                        {rangeDays === "1" ? "Today (24h)" : `Last ${rangeDays} Days`}
                                    </span>
                                </h2>
                                <p className="text-[11.5px] text-slate-500 mt-0.5">
                                    All big numbers reflect {rangeDays === "1" ? "the last 24 hours" : `the last ${rangeDays} days`} — with today&apos;s delta shown below
                                </p>
                            </div>
                            <span className="text-xs text-slate-500">
                                All-time sent: <strong className="text-slate-900 dark:text-white tabular-nums">{(of?.sentLifetime || 0).toLocaleString()}</strong>
                            </span>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                            {[
                                {
                                    label: "Sent",
                                    value: sentCount,
                                    sub: rangeDays === "1" ? `${(of?.sentLifetime || 0).toLocaleString()} all-time` : `+${(of?.sentToday || 0).toLocaleString()} today`,
                                    tone: "text-slate-900 dark:text-white",
                                    accent: "bg-slate-900",
                                    badge: rangeLabel,
                                },
                                {
                                    label: "Opened",
                                    value: openedCount,
                                    sub: rangeDays === "1" ? "incl. prior sends" : `+${(of?.openedToday || 0).toLocaleString()} today`,
                                    tone: "text-blue-700 dark:text-blue-400",
                                    accent: "bg-blue-600",
                                    badge: `${openRate.toFixed(1)}%`,
                                },
                                {
                                    label: "Replied",
                                    value: repliesCount,
                                    sub: rangeDays === "1" ? "inbound today" : `+${(of?.repliedToday || 0).toLocaleString()} today`,
                                    tone: "text-emerald-700 dark:text-emerald-400",
                                    accent: "bg-emerald-600",
                                    badge: `${replyRate.toFixed(1)}%`,
                                },
                                {
                                    label: "Bounced",
                                    value: bouncedCount,
                                    sub: rangeDays === "1" ? "0–3% is optimal" : `+${(of?.bouncedToday || 0).toLocaleString()} today`,
                                    tone: bounceRate > 5 ? "text-rose-600" : "text-slate-700 dark:text-zinc-300",
                                    accent: bounceRate > 5 ? "bg-rose-500" : "bg-slate-400",
                                    badge: bounceRate <= 3 ? "Optimal" : `${bounceRate.toFixed(1)}%`,
                                },
                            ].map((m) => (
                                <div
                                    key={m.label}
                                    className="relative overflow-hidden p-3.5 rounded-xl bg-[#FAF9F5] dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800 space-y-1.5"
                                >
                                    <div className={`absolute top-0 left-0 right-0 h-0.5 ${m.accent}`} />
                                    <div className="flex items-center justify-between gap-1">
                                        <span className="text-[11px] font-medium text-slate-500">{m.label}</span>
                                        <span className="text-[9.5px] font-semibold px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200/70 text-slate-600 dark:text-zinc-300 shrink-0 tabular-nums">
                                            {m.badge}
                                        </span>
                                    </div>
                                    <div className={`text-2xl font-bold tabular-nums leading-none ${m.tone}`}>
                                        {m.value.toLocaleString("en-IN")}
                                    </div>
                                    <div className="text-[10.5px] text-slate-500 truncate tabular-nums">{m.sub}</div>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* Right Panel (5 cols): Creator Intake Form Funnel — separate, clear conversion flow */}
                    <div className="xl:col-span-5 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs flex flex-col justify-between gap-4">
                        <div className="flex items-start justify-between flex-wrap gap-2">
                            <div>
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                                    <span>Creator Intake Form Funnel</span>
                                    <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-[#FAF9F5] border border-slate-200 text-slate-600">
                                        {rangeDays === "1" ? "Today (24h)" : `Last ${rangeDays} Days`}
                                    </span>
                                </h2>
                                <p className="text-[11.5px] text-slate-500 mt-0.5">
                                    Creators opening &amp; completing their rate-card intake form
                                </p>
                            </div>
                            <span className="text-xs text-slate-500">
                                Conversion: <strong className="text-emerald-700 dark:text-emerald-400 tabular-nums">{of?.formConversionPct || 0}%</strong>
                            </span>
                        </div>

                        <div className="grid grid-cols-3 gap-2.5">
                            {[
                                {
                                    label: "Form Opened",
                                    value: rangeDays === "1" ? (of?.formOpenedToday || 0) : (of?.formOpenedRange ?? of?.formOpenedTotal ?? 0),
                                    sub: `${(of?.formOpenedTotal || 0).toLocaleString()} all-time`,
                                    tone: "text-amber-700 dark:text-amber-400",
                                    accent: "bg-amber-500",
                                    badge: `+${of?.formOpenedToday || 0} 24h`,
                                },
                                {
                                    label: "Partial",
                                    value: rangeDays === "1" ? (of?.formPartialToday || 0) : (of?.formPartialRange ?? of?.formPartialTotal ?? 0),
                                    sub: `${(of?.formPartialTotal || 0).toLocaleString()} all-time`,
                                    tone: "text-blue-700 dark:text-blue-400",
                                    accent: "bg-blue-500",
                                    badge: `+${of?.formPartialToday || 0} 24h`,
                                },
                                {
                                    label: "100% Filled",
                                    value: rangeDays === "1" ? (of?.formFilledToday || 0) : (of?.formFilledRange ?? of?.formFilledTotal ?? 0),
                                    sub: `${(of?.formFilledTotal || 0).toLocaleString()} all-time`,
                                    tone: "text-[#5E43EC] dark:text-violet-400",
                                    accent: "bg-[#5E43EC]",
                                    badge: `+${of?.formFilledToday || 0} 24h`,
                                },
                            ].map((m) => (
                                <div
                                    key={m.label}
                                    className="relative overflow-hidden p-3.5 rounded-xl bg-[#FAF9F5] dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800 space-y-1.5"
                                >
                                    <div className={`absolute top-0 left-0 right-0 h-0.5 ${m.accent}`} />
                                    <div className="flex items-center justify-between gap-1">
                                        <span className="text-[11px] font-medium text-slate-500 truncate">{m.label}</span>
                                        <span className="text-[9.5px] font-semibold px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200/70 text-slate-600 dark:text-zinc-300 shrink-0 tabular-nums">
                                            {m.badge}
                                        </span>
                                    </div>
                                    <div className={`text-2xl font-bold tabular-nums leading-none ${m.tone}`}>
                                        {m.value.toLocaleString("en-IN")}
                                    </div>
                                    <div className="text-[10.5px] text-slate-500 truncate tabular-nums">{m.sub}</div>
                                </div>
                            ))}
                        </div>

                        {/* All-time Funnel Conversion Bar */}
                        <div className="pt-1 space-y-1">
                            <div className="flex items-center justify-between text-[10.5px] text-slate-500 tabular-nums">
                                <span>All-time funnel: <strong>{(of?.formOpenedTotal || 0).toLocaleString()}</strong> opened → <strong>{(of?.formPartialTotal || 0).toLocaleString()}</strong> partial → <strong className="text-[#5E43EC]">{(of?.formFilledTotal || 0).toLocaleString()}</strong> filled</span>
                            </div>
                            <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden flex">
                                <div className="h-full bg-amber-500" style={{ width: `${Math.round(((of?.formOpenedTotal || 0) / formTotalEngaged) * 100)}%` }} />
                                <div className="h-full bg-blue-500" style={{ width: `${Math.max(4, Math.round(((of?.formPartialTotal || 0) / formTotalEngaged) * 100))}%` }} />
                                <div className="h-full bg-[#5E43EC]" style={{ width: `${Math.max(6, Math.round(((of?.formFilledTotal || 0) / formTotalEngaged) * 100))}%` }} />
                            </div>
                        </div>
                    </div>
                </div>

                {/* Row 2: Native White Card — 8K/Day Autonomous Harvest Progress & 2-Token Meta Pool */}
                <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs space-y-4">
                    <div className="flex items-center justify-between flex-wrap gap-3">
                        <div className="flex items-center gap-2.5">
                            <div className="size-8 rounded-lg bg-[#FFE600] text-slate-950 flex items-center justify-center border border-black/10">
                                <ZapIcon className="w-4 h-4" />
                            </div>
                            <div>
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                                    <span>Daily 8K Creator Harvest Progress</span>
                                    <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-[#FAF9F5] dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-300 tabular-nums">
                                        {hydrated24h.toLocaleString()} / {quota.toLocaleString()} ({quotaPct}%)
                                    </span>
                                </h2>
                                <p className="text-[11.5px] text-slate-500">
                                    Round-robin across 2 Meta Graph tokens ($0) + YouTube API v3 + 10 Micro-to-Macro Indian niche seeds
                                </p>
                            </div>
                        </div>

                        <div className="flex items-center gap-4 text-xs flex-wrap">
                            <div>
                                <span className="text-slate-400 text-[10.5px] block">New (24h)</span>
                                <span className="font-bold text-slate-900 dark:text-white tabular-nums">
                                    +{(data?.new24h || 0).toLocaleString()}
                                </span>
                            </div>
                            <div>
                                <span className="text-slate-400 text-[10.5px] block">Emails (24h)</span>
                                <span className="font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                                    {(data?.emails24h || 0).toLocaleString()}
                                </span>
                            </div>
                            <div>
                                <span className="text-slate-400 text-[10.5px] block">YouTube (24h)</span>
                                <span className="font-bold text-rose-600 dark:text-rose-400 tabular-nums">
                                    {(data?.yt24h || 0).toLocaleString()}
                                </span>
                            </div>
                            <div>
                                <span className="text-slate-400 text-[10.5px] block">Queue Pending</span>
                                <span className="font-bold text-[#5E43EC] tabular-nums">
                                    {(data?.queue.pending || 0).toLocaleString()}
                                </span>
                            </div>
                            <Link
                                to="/app/creators/harvest"
                                className="text-xs font-semibold text-slate-800 dark:text-zinc-200 hover:underline inline-flex items-center gap-0.5"
                            >
                                <span>Tree Harvester</span>
                                <ArrowUpRightIcon className="w-3.5 h-3.5" />
                            </Link>
                        </div>
                    </div>

                    {/* Progress Bar */}
                    <div className="space-y-1">
                        <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                            <div
                                className="h-full rounded-full bg-slate-900 dark:bg-[#FFE600] transition-all duration-700"
                                style={{ width: `${Math.max(2, quotaPct)}%` }}
                            />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span>
                                Velocity: <strong className="text-slate-800 dark:text-zinc-200">+{hydrated1h} creators/hr</strong> · Verified Indian (24h):{" "}
                                <strong className="text-emerald-700 dark:text-emerald-400">{(data?.india24h || 0).toLocaleString()}</strong>
                            </span>
                            <span className="tabular-nums">
                                {Math.max(0, quota - hydrated24h).toLocaleString()} free Meta calls remaining today
                            </span>
                        </div>
                    </div>

                    {/* 2-Token Meta Pool Row (Uses real DB split when daemon runs in separate process) */}
                    {data?.metaTokens && data.metaTokens.length > 0 && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                            {data.metaTokens.map((tok, idx) => {
                                const poolCount = data.metaTokens.length || 1;
                                const estHr = Math.min(tok.hourlyLimit, Math.max(tok.callsLastHour, Math.round(hydrated1h / poolCount)));
                                const est24h = Math.max(tok.callsLast24h, Math.round(hydrated24h / poolCount));
                                const dailyPct = Math.min(100, Math.round((est24h / Math.max(1, tok.dailyLimit)) * 100));
                                return (
                                    <div
                                        key={tok.label}
                                        className="px-3.5 py-2.5 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-[#FAF9F5] dark:bg-zinc-950/60 flex items-center justify-between gap-3"
                                    >
                                        <div className="flex items-center gap-2.5 min-w-0">
                                            <span
                                                className={`w-2 h-2 rounded-full shrink-0 ${
                                                    tok.status === "expired"
                                                        ? "bg-rose-500"
                                                        : tok.status === "cooldown"
                                                          ? "bg-amber-500 animate-pulse"
                                                          : "bg-emerald-500"
                                                }`}
                                            />
                                            <div className="min-w-0">
                                                <div className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                                                    Token {idx + 1} · {tok.igUsername ? `@${tok.igUsername}` : tok.label}
                                                </div>
                                                <div className="text-[10.5px] text-slate-500 tabular-nums">
                                                    ~{est24h.toLocaleString()}/{tok.dailyLimit.toLocaleString()} (24h · {dailyPct}%) · ~{estHr}/{tok.hourlyLimit}/hr
                                                </div>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-2 shrink-0">
                                            <div className="w-20 h-1.5 rounded-full bg-slate-200 dark:bg-zinc-800 overflow-hidden">
                                                <div
                                                    className={`h-full rounded-full ${dailyPct >= 90 ? "bg-amber-500" : "bg-emerald-600 dark:bg-[#FFE600]"}`}
                                                    style={{ width: `${Math.max(4, dailyPct)}%` }}
                                                />
                                            </div>
                                            <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200/70">
                                                {tok.status === "cooldown"
                                                    ? `Cooldown ${Math.ceil(tok.cooldownRemainingSec / 60)}m`
                                                    : tok.daysRemaining !== null
                                                      ? `${tok.daysRemaining}d left`
                                                      : "Active"}
                                            </span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    {/* 10 Diverse Micro-to-Macro Indian Niche Seeds Strip */}
                    <div className="pt-2 border-t border-slate-100 dark:border-zinc-800 space-y-2">
                        <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-slate-700 dark:text-zinc-300 flex items-center gap-1.5">
                                <GitForkIcon className="w-3.5 h-3.5 text-[#5E43EC]" />
                                <span>10 Diverse Niche Sample Seeds (Micro 28K → Macro 453K)</span>
                            </span>
                            <span className="text-slate-400">
                                Provider: {(data?.queue.lookalikeProvider || "socialcrawl").toUpperCase()}
                            </span>
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2">
                            {TEN_SAMPLE_SEEDS.map((seed) => {
                                const live = seedByHandle.get(seed.handle.toLowerCase());
                                const pct = live ? Math.min(100, Math.round((live.completed / Math.max(1, live.total)) * 100)) : 0;
                                return (
                                    <Link
                                        key={seed.handle}
                                        to="/app/creators/harvest"
                                        className="p-2.5 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-[#FAF9F5] dark:bg-zinc-950/50 hover:border-slate-400 transition-colors space-y-1"
                                    >
                                        <div className="flex items-center justify-between gap-1">
                                            <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-white dark:bg-zinc-800 border border-slate-200/80 text-slate-700 dark:text-zinc-300 truncate">
                                                {seed.niche}
                                            </span>
                                            <span className="text-[9.5px] font-medium text-slate-400 shrink-0">
                                                {seed.tier}
                                            </span>
                                        </div>
                                        <div className="text-[11px] font-semibold text-slate-900 dark:text-white truncate">
                                            @{seed.handle}
                                        </div>
                                        <div className="w-full h-1 rounded-full bg-slate-200 dark:bg-zinc-800 overflow-hidden">
                                            <div
                                                className={`h-full rounded-full ${live ? "bg-emerald-500" : "bg-slate-300"}`}
                                                style={{ width: `${live ? Math.max(8, pct) : 0}%` }}
                                            />
                                        </div>
                                        <div className="text-[9.5px] text-slate-400 tabular-nums">
                                            {live ? `${live.completed}/${live.total} hydrated` : "Queued in rotation"}
                                        </div>
                                    </Link>
                                );
                            })}
                        </div>
                    </div>
                </div>

                {/* Row 3: 2-Column Live Operations Grid (Hourly Velocity + All-Time Roster | Live Harvest Feed) */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                    <div className="lg:col-span-7 space-y-5">
                        {/* Fixed Hourly Hydration Velocity Chart (explicit pixel heights!) */}
                        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs space-y-3">
                            <div className="flex items-center justify-between gap-2">
                                <div>
                                    <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                                        <TrendingUpIcon className="w-4 h-4 text-[#5E43EC]" />
                                        <span>Hourly Hydration Velocity (Last 18 Hours)</span>
                                    </h2>
                                    <p className="text-[11px] text-slate-500">
                                        Creators hydrated &amp; enriched in PostgreSQL per hour
                                    </p>
                                </div>
                                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#FAF9F5] border border-slate-200 text-slate-700 tabular-nums">
                                    Peak: {peakHour.toLocaleString()}/hr
                                </span>
                            </div>

                            {hourlySeries.length > 0 ? (
                                <div className="flex items-end gap-2 pt-3" style={{ height: "168px" }}>
                                    {hourlySeries.map((pt) => {
                                        const barPx = Math.max(10, Math.min(124, Math.round((pt.count / visualCap) * 124)));
                                        return (
                                            <div
                                                key={pt.hour_label}
                                                className="flex-1 flex flex-col items-center justify-end gap-1 min-w-0 group"
                                                title={`${pt.hour_label}: ${pt.count.toLocaleString()} creators`}
                                            >
                                                <span className="text-[10px] font-semibold text-slate-500 tabular-nums">
                                                    {pt.count >= 1000 ? `${(pt.count / 1000).toFixed(1)}K` : pt.count}
                                                </span>
                                                <div
                                                    className="w-full max-w-[34px] rounded-t-md bg-slate-900 dark:bg-[#FFE600] group-hover:bg-[#5E43EC] transition-colors"
                                                    style={{ height: `${barPx}px` }}
                                                />
                                                <span className="text-[10px] font-mono text-slate-400">
                                                    {pt.hour_label.slice(0, 2)}h
                                                </span>
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                <div className="h-36 flex items-center justify-center text-xs text-slate-400">
                                    Collecting hourly velocity data…
                                </div>
                            )}
                        </div>

                        {/* All-Time System Performance (Matching Original TBM Card) */}
                        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs space-y-3">
                            <div className="flex items-center justify-between">
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                                    <ShieldCheckIcon className="w-4 h-4 text-emerald-600" />
                                    <span>All-Time Creator Roster Health</span>
                                </h2>
                                <Link
                                    to="/app/creators"
                                    className="text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center gap-0.5"
                                >
                                    <span>All Creators</span>
                                    <ArrowUpRightIcon className="w-3.5 h-3.5" />
                                </Link>
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                                {[
                                    { label: "Total Scouted DB", value: data?.dbTotals.totalAll || 0, icon: UsersIcon },
                                    { label: "Verified Indian", value: data?.dbTotals.verifiedIndian || 0, icon: CheckCircle2Icon },
                                    { label: "Email-Ready", value: data?.dbTotals.emailReady || 0, icon: MailIcon },
                                    { label: "WhatsApp-Ready", value: data?.dbTotals.whatsappReady || 0, icon: PhoneIcon },
                                    { label: "YouTube API v3", value: data?.dbTotals.ytApiV3 || 0, icon: VideoIcon },
                                    { label: "100% Enriched", value: data?.dbTotals.enriched100 || 0, icon: SparklesIcon },
                                ].map((item) => (
                                    <div
                                        key={item.label}
                                        className="p-3 rounded-lg bg-[#FAF9F5] dark:bg-zinc-950/60 border border-slate-200/70 dark:border-zinc-800"
                                    >
                                        <div className="flex items-center justify-between text-[10.5px] text-slate-500">
                                            <span>{item.label}</span>
                                            <item.icon className="w-3 h-3 text-slate-400" />
                                        </div>
                                        <div className="text-lg font-bold text-slate-900 dark:text-white tabular-nums mt-1">
                                            {item.value.toLocaleString("en-IN")}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>

                    {/* RIGHT 5 COLS: Live Harvest Feed */}
                    <div className="lg:col-span-5 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs flex flex-col max-h-[540px]">
                        <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-zinc-800 shrink-0">
                            <div>
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                                    <ActivityIcon className="w-4 h-4 text-emerald-600" />
                                    <span>Live Harvest Feed</span>
                                </h2>
                                <p className="text-[11px] text-slate-500">
                                    Newest creators synced to PostgreSQL (auto-updates every 15s)
                                </p>
                            </div>
                            <span className="text-[10px] font-mono text-slate-400 flex items-center gap-1">
                                <ClockIcon className="w-3 h-3" />
                                {data?.generatedAt ? timeAgo(data.generatedAt) : "live"}
                            </span>
                        </div>

                        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800/70 mt-1">
                            {(data?.recentCreators || []).map((c) => (
                                <div
                                    key={c.id}
                                    className="py-2.5 flex items-center justify-between gap-2.5 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 px-1.5 rounded-lg transition-colors"
                                >
                                    <div className="flex items-center gap-2.5 min-w-0">
                                        <div className="size-8 rounded-full bg-gradient-to-tr from-amber-500 via-rose-500 to-[#5E43EC] p-0.5 shrink-0">
                                            <div className="size-full rounded-full bg-white dark:bg-zinc-900 flex items-center justify-center font-bold text-xs text-slate-900 dark:text-white overflow-hidden relative">
                                                <span>{(c.fullName || c.handle).replace(/^@/, "")[0]?.toUpperCase() || "C"}</span>
                                                {c.avatarUrl && (
                                                    <img
                                                        src={c.avatarUrl}
                                                        alt=""
                                                        loading="lazy"
                                                        referrerPolicy="no-referrer"
                                                        className="size-full object-cover absolute inset-0"
                                                        onError={(e) => {
                                                            (e.currentTarget as HTMLImageElement).style.display = "none";
                                                        }}
                                                    />
                                                )}
                                            </div>
                                        </div>
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-1.5">
                                                <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                                                    {c.fullName || c.handle}
                                                </span>
                                                <a
                                                    href={c.profileUrl}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="text-[10.5px] text-[#5E43EC] hover:underline inline-flex items-center gap-0.5 truncate"
                                                >
                                                    <span>{c.handle}</span>
                                                    <ExternalLinkIcon className="w-2.5 h-2.5 shrink-0" />
                                                </a>
                                            </div>
                                            <div className="flex items-center flex-wrap gap-1.5 mt-0.5 text-[10px]">
                                                <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-zinc-800 font-medium text-slate-700 dark:text-zinc-300">
                                                    {c.category}
                                                </span>
                                                {c.city && (
                                                    <span className="inline-flex items-center gap-0.5 text-slate-500">
                                                        <MapPinIcon className="w-2.5 h-2.5" />
                                                        {c.city}
                                                    </span>
                                                )}
                                                {c.primaryEmail && (
                                                    <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                                                        ✓ Email
                                                    </span>
                                                )}
                                                {c.youtubeUrl && (
                                                    <span className="px-1 py-0.2 rounded bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 font-semibold">
                                                        YT
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="text-right shrink-0">
                                        <div className="text-xs font-bold text-slate-900 dark:text-white tabular-nums">
                                            {c.followersRaw || fmtCompact(c.followersCount)}
                                        </div>
                                        <div className="text-[10px] text-slate-400 tabular-nums">
                                            {timeAgo(c.updatedAt)}
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>

                {/* Row 4: Refined 3-Column Audience & Roster Intelligence (Follower Tiers · Top Indian Cities · Languages & Agencies) */}
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    {/* 1. Follower Tier Distribution */}
                    <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs space-y-3">
                        <div className="flex items-center justify-between">
                            <div>
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white">Follower Tier Mix</h2>
                                <p className="text-[11px] text-slate-500">Verified Indian roster by creator size</p>
                            </div>
                            <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-[#FAF9F5] border border-slate-200 text-slate-600">
                                {(data?.dbTotals.verifiedIndian || 0).toLocaleString()} total
                            </span>
                        </div>
                        <div className="space-y-2.5 pt-1">
                            {(data?.tiers || []).map((t) => {
                                const share = data?.dbTotals.verifiedIndian
                                    ? Math.round((t.count / data.dbTotals.verifiedIndian) * 100)
                                    : 0;
                                const emailShare = t.count > 0 ? Math.round((t.email_ready / t.count) * 100) : 0;
                                return (
                                    <div key={t.tier} className="space-y-1">
                                        <div className="flex items-center justify-between text-xs">
                                            <span className="font-semibold text-slate-800 dark:text-zinc-200">{t.tier}</span>
                                            <span className="text-[11px] text-slate-500 tabular-nums">
                                                <strong className="text-slate-900 dark:text-white">{t.count.toLocaleString()}</strong> ({share}%) · {emailShare}% 📧
                                            </span>
                                        </div>
                                        <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                                            <div
                                                className="h-full rounded-full bg-slate-900 dark:bg-[#FFE600]"
                                                style={{ width: `${Math.max(3, share)}%` }}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    {/* 2. Top Indian Cities */}
                    <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs space-y-3">
                        <div className="flex items-center justify-between">
                            <div>
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white">Top Indian Cities</h2>
                                <p className="text-[11px] text-slate-500">Geo-verified creator density across metros</p>
                            </div>
                            <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700">
                                {(data?.dbTotals.withCity || 0).toLocaleString()} geo-tagged
                            </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 pt-0.5">
                            {(data?.cities || []).slice(0, 8).map((ct) => (
                                <button
                                    key={ct.city}
                                    type="button"
                                    onClick={() => navigate("/app/creators")}
                                    className="text-left p-2.5 rounded-lg border border-slate-200/75 dark:border-zinc-800 bg-[#FAF9F5] dark:bg-zinc-950/50 hover:border-slate-400 transition-colors cursor-pointer"
                                >
                                    <div className="flex items-center justify-between gap-1">
                                        <span className="text-xs font-semibold text-slate-900 dark:text-white truncate flex items-center gap-1">
                                            <MapPinIcon className="w-3 h-3 text-emerald-600 shrink-0" />
                                            <span className="truncate">{ct.city}</span>
                                        </span>
                                        <span className="text-xs font-bold text-slate-900 dark:text-white tabular-nums">
                                            {ct.count}
                                        </span>
                                    </div>
                                    <div className="text-[10px] text-slate-400 mt-0.5 tabular-nums">
                                        {ct.email_ready} email-ready
                                    </div>
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* 3. Languages, Agencies & Data Quality Scorecard */}
                    <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs space-y-3.5">
                        <div>
                            <h2 className="text-sm font-bold text-slate-900 dark:text-white">Languages &amp; Data Quality</h2>
                            <p className="text-[11px] text-slate-500">Regional coverage &amp; Part 2 AI completeness</p>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                            {(data?.languages || []).slice(0, 10).map((l) => (
                                <span
                                    key={l.language}
                                    className="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 text-[11px] font-medium text-amber-900 dark:text-amber-300 tabular-nums"
                                >
                                    {l.language} <span className="opacity-70">({l.count})</span>
                                </span>
                            ))}
                        </div>

                        {/* Data Quality Mini-Scorecard */}
                        <div className="pt-2 border-t border-slate-100 dark:border-zinc-800 space-y-2">
                            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400 block">
                                Enrichment Coverage
                            </span>
                            {[
                                {
                                    label: "AI Niche & Style Summary",
                                    pct: data?.dbTotals.verifiedIndian
                                        ? Math.min(100, Math.round(((data.dbTotals.withAiSummary || 0) / data.dbTotals.verifiedIndian) * 100))
                                        : 0,
                                },
                                {
                                    label: "YouTube API v3 Linked",
                                    pct: data?.dbTotals.verifiedIndian
                                        ? Math.min(100, Math.round(((data.dbTotals.ytApiV3 || 0) / data.dbTotals.verifiedIndian) * 100))
                                        : 0,
                                },
                                {
                                    label: "Direct Email Extracted",
                                    pct: data?.dbTotals.verifiedIndian
                                        ? Math.min(100, Math.round(((data.dbTotals.emailReady || 0) / data.dbTotals.verifiedIndian) * 100))
                                        : 0,
                                },
                            ].map((m) => (
                                <div key={m.label} className="space-y-1">
                                    <div className="flex items-center justify-between text-[11px]">
                                        <span className="text-slate-600 dark:text-zinc-300">{m.label}</span>
                                        <span className="font-bold text-slate-900 dark:text-white tabular-nums">{m.pct}%</span>
                                    </div>
                                    <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                                        <div className="h-full rounded-full bg-emerald-500" style={{ width: `${m.pct}%` }} />
                                    </div>
                                </div>
                            ))}
                        </div>

                        {data?.agencies && data.agencies.length > 0 && (
                            <div className="pt-2 border-t border-slate-100 dark:border-zinc-800">
                                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400 block mb-1.5">
                                    Top Talent Agencies
                                </span>
                                <div className="flex flex-wrap gap-1.5">
                                    {data.agencies.slice(0, 6).map((a) => (
                                        <span
                                            key={a.agency}
                                            className="px-2 py-0.5 rounded-md bg-purple-50 dark:bg-purple-950/40 border border-purple-200/70 text-[10.5px] font-medium text-purple-800 dark:text-purple-300"
                                        >
                                            {a.agency} ({a.count})
                                        </span>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Row 5: Outreach & Roster by Creator Category (Native Horizontal Cards) */}
                <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shadow-2xs space-y-3.5">
                    <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <LayersIcon className="w-4 h-4 text-slate-700 dark:text-zinc-300" />
                            <div>
                                <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                                    <span>Outreach by Creator Category</span>
                                    <span className="text-[10.5px] font-semibold px-2 py-0.2 rounded-full bg-[#FFE600]/40 text-slate-900">
                                        {(data?.categories || []).length} Top Verticals
                                    </span>
                                </h2>
                                <p className="text-[11px] text-slate-500">
                                    Verified Indian creators per vertical, email-ready coverage &amp; YouTube API v3 linkage
                                </p>
                            </div>
                        </div>
                        <Link
                            to="/app/creators"
                            className="text-xs font-semibold text-slate-700 dark:text-zinc-300 hover:underline inline-flex items-center gap-0.5"
                        >
                            <span>All Creators</span>
                            <ArrowUpRightIcon className="w-3.5 h-3.5" />
                        </Link>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 gap-2.5">
                        {(data?.categories || []).map((cat) => {
                            const emailPct = cat.count > 0 ? Math.round((cat.email_ready / cat.count) * 100) : 0;
                            return (
                                <button
                                    key={cat.category}
                                    type="button"
                                    onClick={() => navigate("/app/creators")}
                                    className="text-left p-3 rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-[#FAF9F5] dark:bg-zinc-950/50 hover:border-slate-400 transition-all cursor-pointer space-y-1.5"
                                >
                                    <div className="flex items-center justify-between gap-1">
                                        <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                            {cat.category}
                                        </span>
                                        <span className="text-[10px] font-semibold text-slate-500 shrink-0">
                                            {emailPct}% email
                                        </span>
                                    </div>
                                    <div className="text-lg font-bold text-slate-900 dark:text-white tabular-nums">
                                        {cat.count.toLocaleString()}{" "}
                                        <span className="text-[10.5px] font-normal text-slate-400">creators</span>
                                    </div>
                                    <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-zinc-800 overflow-hidden">
                                        <div
                                            className="h-full rounded-full bg-slate-900 dark:bg-[#FFE600]"
                                            style={{ width: `${emailPct}%` }}
                                        />
                                    </div>
                                    <div className="flex items-center justify-between text-[10px] text-slate-400">
                                        <span>{cat.email_ready} email-ready</span>
                                        <span>{cat.yt_linked} YT</span>
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                </div>
            </PageBody>
        </Page>
    );
}
