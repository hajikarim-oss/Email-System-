import React, { useState, useEffect, useCallback, useRef } from "react";
import { motion } from "framer-motion";
import {
    GitForkIcon,
    PlayIcon,
    PauseIcon,
    RefreshCcwIcon,
    DownloadIcon,
    SendIcon,
    ExternalLinkIcon,
    CopyIcon,
    MailIcon,
    PhoneIcon,
    GlobeIcon,
    SparklesIcon,
    CheckCircle2Icon,
    ClockIcon,
    AlertCircleIcon,
    SearchIcon,
    EyeIcon,
    RotateCcwIcon,
    Link2Icon,
    Building2Icon,
    CheckIcon,
    VideoIcon,
    MapPinIcon,
    MessageSquareIcon,
    TableIcon,
    NetworkIcon,
    HeartIcon,
    MessageCircleIcon,
} from "lucide-react";
import toast from "react-hot-toast";
import { useNavigate } from "react-router-dom";
import { authHeaders } from "@/lib/api/standaloneMock";
import CreatorDetailDrawer from "@/components/app/creators/CreatorDetailDrawer";
import HarvestFamilyTree from "@/components/app/creators/HarvestFamilyTree";

const TARGET_CATEGORIES = [
    "All Categories",
    "Skincare",
    "Beauty",
    "Fashion",
    "Lifestyle",
    "Tech",
    "Food Blogger",
    "Fitness",
    "Finance",
    "Health",
    "Traveller",
    "Comedy",
    "Gaming",
    "Education",
    "Business & Startup",
    "Family & Parenting",
    "Automotive (Cars)",
    "Infotainment",
];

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
    expiresAtIso: string | null;
    daysRemaining: number | null;
    neverExpires: boolean;
}

interface HarvestStatus {
    pending: number;
    processing: number;
    completed: number;
    skipped: number;
    failed: number;
    completedWithEmail: number;
    expandedSeeds: number;
    dbTotalCreators: number;
    dbVerifiedIndian: number;
    dbEmailReady: number;
    activeMetaTokens: number;
    dailyFreeCapacity: number;
    metaTokens?: MetaTokenTelemetry[];
    lookalikeProvider: string;
}

interface TreeBranch {
    seedHandle: string;
    minDepth: number;
    maxDepth: number;
    totalQueued: number;
    completed: number;
    pending: number;
    processing: number;
    withEmail: number;
    skipped: number;
    failed: number;
    provider: string;
    expandedAt: string;
}

interface HarvestItem {
    queueId: string;
    id: string;
    creatorId: string | null;
    handle: string;
    cleanHandle: string;
    seedHandle: string;
    depth: number;
    queueStatus: string;
    errorMsg: string | null;
    name: string;
    avatarUrl: string | null;
    profileUrl: string;
    followersCount: number;
    followingCount?: number;
    postsCount?: number;
    engagementRatePct?: number;
    latestReelUrl?: string | null;
    recentReelsCount?: number;
    isVerified?: boolean;
    collabHandle?: string | null;
    tier: string | null;
    category: string;
    subGenres: string[];
    languages: string[];
    indiaSignal: boolean | null;
    city: string | null;
    state?: string | null;
    contentDescription?: string | null;
    primaryEmail: string | null;
    secondaryEmails: string[];
    whatsappNumber: string | null;
    phoneNumber: string | null;
    intakeToken: string | null;
    intakeUrl: string | null;
    status: string;
    bio: string | null;
    website: string | null;
    avgLikes: number;
    avgComments: number;
    agencyName: string | null;
    fitScore: number;
    instagramInsights: any;
    queuedAt: string;
    updatedAt: string;
}

function formatNumber(n: number): string {
    if (!n || n <= 0) return "—";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
    return String(n);
}

export default function CreatorTreeHarvestPage() {
    const navigate = useNavigate();

    // Seed & Run Config
    const [seedInput, setSeedInput] = useState("");
    const [targetCategory, setTargetCategory] = useState("All Categories");
    const [targetLimitInput, setTargetLimitInput] = useState("500");
    const targetLimit = Math.max(1, parseInt(targetLimitInput, 10) || 500);

    // Live Tree Data
    const [status, setStatus] = useState<HarvestStatus | null>(null);
    const [branches, setBranches] = useState<TreeBranch[]>([]);
    const [items, setItems] = useState<HarvestItem[]>([]);
    const [isLoading, setIsLoading] = useState(false);

    // Interactive Auto-Runner State
    const [isRunning, setIsRunning] = useState(false);
    const [activeStage, setActiveStage] = useState<"idle" | "seed" | "expand" | "hydrate" | "done">("idle");
    const [liveMessage, setLiveMessage] = useState("Paste any Instagram URL or @username above to start a 500-creator BFS tree run.");
    const runningRef = useRef(false);

    // View Mode & Table Filters (default to "tree" Family Map view + "hydrated" creators)
    const [viewMode, setViewMode] = useState<"tree" | "table">("tree");
    const [selectedBranch, setSelectedBranch] = useState<string>("all");
    const [statusFilter, setStatusFilter] = useState<"all" | "hydrated" | "email" | "pending" | "skipped">("hydrated");
    const [tableSearch, setTableSearch] = useState("");
    const [visibleCount, setVisibleCount] = useState(50);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [selectedCreator, setSelectedCreator] = useState<any | null>(null);
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const [expandingHandle, setExpandingHandle] = useState<string | null>(null);

    useEffect(() => {
        setVisibleCount(50);
    }, [selectedBranch, statusFilter, tableSearch]);

    const fetchTreeData = useCallback(async (silent = false) => {
        if (!silent) setIsLoading(true);
        try {
            const res = await fetch("/api/creators/harvest/tree?limit=500", { headers: authHeaders() });
            if (res.ok) {
                const data = await res.json();
                setStatus(data.status || null);
                setBranches(data.branches || []);
                setItems(data.items || []);
                return data;
            }
        } catch {} finally {
            if (!silent) setIsLoading(false);
        }
        return null;
    }, []);

    useEffect(() => {
        fetchTreeData();
        return () => {
            runningRef.current = false;
        };
    }, [fetchTreeData]);

    const copyText = (text: string, key: string, label: string) => {
        navigator.clipboard.writeText(text);
        setCopiedKey(key);
        toast.success(`Copied ${label}`);
        setTimeout(() => setCopiedKey(null), 1500);
    };

    // Core Auto-Harvest Loop (tracks targetLimit for the active branch or current run so previous runs never block a new 50-creator run!)
    const runHarvestLoop = useCallback(
        async (limitCap: number, categoryOpt?: string, focusSeedHandle?: string) => {
            runningRef.current = true;
            setIsRunning(true);

            let consecutiveEmpty = 0;
            const initialData = await fetchTreeData(true);
            const initialBranches: TreeBranch[] = initialData?.branches || [];
            const activeSeed = focusSeedHandle && focusSeedHandle !== "all" ? focusSeedHandle : null;
            const initialBranchObj = activeSeed ? initialBranches.find((b) => b.seedHandle === activeSeed) : null;
            // If user already had e.g. 103 completed globally and asks for targetLimit=50, baseline from current completed so we hydrate +50 more!
            const globalInitCompleted = initialData?.status?.completed || 0;
            const branchInitCompleted = initialBranchObj?.completed || 0;
            const useBranchProgress = Boolean(activeSeed);
            const baselineCompleted = useBranchProgress
                ? branchInitCompleted >= limitCap
                    ? branchInitCompleted
                    : 0
                : globalInitCompleted >= limitCap
                  ? globalInitCompleted
                  : 0;

            while (runningRef.current) {
                // 1. Check current status
                const latest = await fetchTreeData(true);
                const st: HarvestStatus | null = latest?.status || null;
                const latestBranches: TreeBranch[] = latest?.branches || [];
                const curBranch = activeSeed ? latestBranches.find((b) => b.seedHandle === activeSeed) : null;

                const rawCompleted = useBranchProgress ? (curBranch?.completed || 0) : (st?.completed || 0);
                const runCompleted = Math.max(0, rawCompleted - baselineCompleted);
                const pendingCount = useBranchProgress ? (curBranch?.pending || st?.pending || 0) : (st?.pending || 0);

                if (runCompleted >= limitCap) {
                    setActiveStage("done");
                    setLiveMessage(
                        `Target reached: ${runCompleted} / ${limitCap} creators hydrated${activeSeed ? ` for @${activeSeed}` : ""} (${st?.completedWithEmail || 0} total emails)!`
                    );
                    toast.success(`Tree harvest reached target of ${limitCap} creators!`);
                    break;
                }

                // 2. If pending queue is empty, auto-expand the next verified seed branch in the BFS tree
                if ((st?.pending || 0) === 0) {
                    setActiveStage("expand");
                    setLiveMessage("Pending queue empty — expanding next verified creator branch in the BFS tree...");
                    try {
                        const expRes = await fetch("/api/creators/harvest/expand-next", {
                            method: "POST",
                            headers: { "Content-Type": "application/json", ...authHeaders() },
                            body: JSON.stringify({
                                category: categoryOpt && categoryOpt !== "All Categories" ? categoryOpt : undefined,
                            }),
                        });
                        const expData = await expRes.json();
                        if (!expRes.ok || !expData.expanded || (expData.newlyQueued || 0) === 0) {
                            consecutiveEmpty++;
                            if (consecutiveEmpty >= 2) {
                                setActiveStage("done");
                                setLiveMessage("No more expandable seeds available. Paste a new seed handle to grow another branch.");
                                break;
                            }
                        } else {
                            consecutiveEmpty = 0;
                            setLiveMessage(
                                `Expanded branch @${expData.seedHandle} → queued ${expData.newlyQueued} new lookalikes via ${expData.provider || "provider"}.`
                            );
                            await fetchTreeData(true);
                        }
                    } catch {
                        consecutiveEmpty++;
                        if (consecutiveEmpty >= 2) break;
                    }
                    continue;
                }

                // 3. Hydrate next batch of 4 via free Meta Graph + 4-Layer Email Waterfall + gpt-4o-mini
                const remaining = Math.max(1, limitCap - runCompleted);
                const batchSize = Math.min(4, remaining);
                setActiveStage("hydrate");
                setLiveMessage(
                    `Hydrating next ${batchSize} queued creators${activeSeed && (curBranch?.pending || 0) > 0 ? ` from @${activeSeed}` : ""} via Meta Graph ($0) + Email Waterfall + AI (${runCompleted}/${limitCap})...`
                );

                try {
                    const tickRes = await fetch("/api/creators/harvest/tick", {
                        method: "POST",
                        headers: { "Content-Type": "application/json", ...authHeaders() },
                        body: JSON.stringify({
                            batchSize,
                            seedHandle: activeSeed && (curBranch?.pending || 0) > 0 ? activeSeed : undefined,
                        }),
                    });
                    const tickData = await tickRes.json();
                    if (!tickRes.ok) {
                        setLiveMessage(tickData.message || "Batch hydration paused due to API response.");
                        break;
                    }
                    if ((tickData.processed || 0) === 0) {
                        consecutiveEmpty++;
                        if (consecutiveEmpty >= 2) break;
                    } else {
                        consecutiveEmpty = 0;
                        setLiveMessage(
                            `Hydrated +${tickData.stored || 0} creators (${tickData.withEmail || 0} with email, ${tickData.skipped || 0} filtered out).`
                        );
                    }
                    await fetchTreeData(true);
                } catch {
                    setLiveMessage("Network hiccup during hydration — paused safely. Click Resume to continue.");
                    break;
                }

                // Small breather so UI stays snappy and Meta rate limit stays safe
                await new Promise((r) => setTimeout(r, 900));
            }

            runningRef.current = false;
            setIsRunning(false);
        },
        [fetchTreeData]
    );

    const handleStartTree = async () => {
        const cleanLimit = Math.max(1, parseInt(targetLimitInput, 10) || 500);
        setTargetLimitInput(String(cleanLimit));
        let focusBranch = selectedBranch !== "all" ? selectedBranch : undefined;

        const rawSeed = seedInput.trim();
        if (rawSeed) {
            setActiveStage("seed");
            setLiveMessage(`Clearing previous queue & seeding ${rawSeed} (~55 fresh lookalikes)...`);
            const toastId = toast.loading(`Starting clean tree from ${rawSeed}...`);
            try {
                // Always clear old temporary queue when launching a fresh seed (saved DB creators stay 100% safe!)
                await fetch("/api/creators/harvest/reset", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", ...authHeaders() },
                    body: JSON.stringify({}),
                }).catch(() => {});
                setSelectedIds(new Set());

                const res = await fetch("/api/creators/harvest/seed", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", ...authHeaders() },
                    body: JSON.stringify({
                        seed: rawSeed,
                        category: targetCategory !== "All Categories" ? targetCategory : undefined,
                        depth: 1,
                        limit: 55,
                    }),
                });
                const data = await res.json();
                if (!res.ok) {
                    toast.error(data.message || "Failed to seed tree", { id: toastId });
                    setActiveStage("idle");
                    return;
                }
                if (data.seedHandle) {
                    const cleanSeed = String(data.seedHandle).replace(/^@+/, "").toLowerCase();
                    focusBranch = cleanSeed;
                    setSelectedBranch(cleanSeed);
                }
                toast.success(
                    `Seeded @${data.seedHandle}: +${data.newlyQueued || 0} lookalikes queued via ${data.provider || "provider"}`,
                    { id: toastId }
                );
                setSeedInput("");
                await fetchTreeData(true);
            } catch {
                toast.error("Could not reach harvest API", { id: toastId });
                setActiveStage("idle");
                return;
            }
        } else if (!status || (status.pending === 0 && status.completed === 0)) {
            toast.error("Paste an Instagram URL or @username to start the tree");
            return;
        }

        runHarvestLoop(cleanLimit, targetCategory, focusBranch);
    };

    const handlePause = () => {
        runningRef.current = false;
        setIsRunning(false);
        setLiveMessage("Paused safely — all progress is saved in PostgreSQL. Click Resume anytime.");
        toast("Tree harvester paused");
    };

    const handleResetQueue = async () => {
        if (isRunning) handlePause();
        const toastId = toast.loading("Clearing harvest queue (saved DB creators stay safe)...");
        try {
            const res = await fetch("/api/creators/harvest/reset", {
                method: "POST",
                headers: { "Content-Type": "application/json", ...authHeaders() },
                body: JSON.stringify({}),
            });
            if (res.ok) {
                setSelectedBranch("all");
                setSelectedIds(new Set());
                setActiveStage("idle");
                setLiveMessage("Queue cleared. Paste any Instagram URL or @username to launch a fresh 500-creator tree.");
                await fetchTreeData(true);
                toast.success("Harvest queue cleared", { id: toastId });
            } else {
                toast.error("Failed to reset queue", { id: toastId });
            }
        } catch {
            toast.error("Reset request failed", { id: toastId });
        }
    };

    const handleDeleteBranch = async (seedHandle: string, e: React.MouseEvent) => {
        e.stopPropagation();
        const toastId = toast.loading(`Removing branch @${seedHandle}...`);
        try {
            const res = await fetch("/api/creators/harvest/delete-branch", {
                method: "POST",
                headers: { "Content-Type": "application/json", ...authHeaders() },
                body: JSON.stringify({ seedHandle }),
            });
            if (res.ok) {
                if (selectedBranch === seedHandle) setSelectedBranch("all");
                await fetchTreeData(true);
                toast.success(`Removed branch @${seedHandle}`, { id: toastId });
            } else {
                toast.error("Failed to remove branch", { id: toastId });
            }
        } catch {
            toast.error("Failed to remove branch", { id: toastId });
        }
    };

    const handleExpandSingleBranch = async (handle: string, currentDepth: number) => {
        setExpandingHandle(handle);
        const toastId = toast.loading(`Expanding lookalike branch from @${handle}...`);
        try {
            const res = await fetch("/api/creators/harvest/seed", {
                method: "POST",
                headers: { "Content-Type": "application/json", ...authHeaders() },
                body: JSON.stringify({
                    seed: handle,
                    depth: currentDepth + 1,
                    limit: 55,
                }),
            });
            const data = await res.json();
            if (!res.ok) {
                toast.error(data.message || "Failed to expand branch", { id: toastId });
                return;
            }
            toast.success(`Expanded @${data.seedHandle} → +${data.newlyQueued || 0} new lookalikes queued`, { id: toastId });
            await fetchTreeData(true);
        } catch {
            toast.error("Branch expansion failed", { id: toastId });
        } finally {
            setExpandingHandle(null);
        }
    };

    // Filtered items for table (if "hydrated" is selected on a brand-new branch with 0 hydrated yet, show its pending rows until the first batch completes)
    const branchHasHydrated = items.some(
        (i) => (selectedBranch === "all" || i.seedHandle === selectedBranch) && i.queueStatus === "COMPLETED"
    );
    const filteredItems = items.filter((item) => {
        if (selectedBranch !== "all" && item.seedHandle !== selectedBranch) return false;
        if (statusFilter === "hydrated" && branchHasHydrated && item.queueStatus !== "COMPLETED") return false;
        if (statusFilter === "email" && !item.primaryEmail) return false;
        if (statusFilter === "pending" && item.queueStatus !== "PENDING" && item.queueStatus !== "PROCESSING") return false;
        if (statusFilter === "skipped" && !item.queueStatus.startsWith("SKIPPED") && item.queueStatus !== "FAILED") return false;
        if (tableSearch.trim()) {
            const q = tableSearch.toLowerCase();
            const hay = [
                item.name,
                item.handle,
                item.seedHandle,
                item.category,
                item.primaryEmail,
                item.agencyName,
                item.bio,
                ...(item.subGenres || []),
                ...(item.languages || []),
            ]
                .filter(Boolean)
                .join(" ")
                .toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    const toggleSelect = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        const next = new Set(selectedIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setSelectedIds(next);
    };

    const toggleSelectAll = () => {
        const selectable = filteredItems.filter((i) => i.creatorId).map((i) => i.creatorId!);
        if (selectedIds.size === selectable.length && selectable.length > 0) {
            setSelectedIds(new Set());
        } else {
            setSelectedIds(new Set(selectable));
        }
    };

    const launchCampaign = () => {
        const ids = Array.from(selectedIds);
        if (ids.length > 0) {
            sessionStorage.setItem("tbm_campaign_creator_ids", JSON.stringify(ids));
        } else {
            const emailReadyIds = filteredItems.filter((i) => i.creatorId && i.primaryEmail).map((i) => i.creatorId!);
            if (emailReadyIds.length > 0) {
                sessionStorage.setItem("tbm_campaign_creator_ids", JSON.stringify(emailReadyIds));
            }
        }
        navigate("/app/creators/campaigns?enroll=1");
    };

    const exportCsv = () => {
        const headers = [
            "Name",
            "Handle",
            "Instagram URL",
            "Tree Depth",
            "Parent Seed",
            "Queue Status",
            "Followers",
            "Tier",
            "Avg Likes",
            "Avg Comments",
            "Category",
            "Sub-Genres",
            "Languages",
            "India Verified",
            "Primary Email",
            "Secondary Emails",
            "WhatsApp",
            "Phone",
            "Agency",
            "Website / Linktree",
            "Bio",
            "Intake Form Link",
        ];
        const rows = filteredItems.map((c) => [
            c.name,
            c.handle,
            c.profileUrl,
            `L${c.depth}`,
            `@${c.seedHandle}`,
            c.queueStatus,
            c.followersCount || "",
            c.tier || "",
            c.avgLikes || "",
            c.avgComments || "",
            c.category || "",
            (c.subGenres || []).join(" | "),
            (c.languages || []).join(" | "),
            c.indiaSignal ? "Yes" : "No",
            c.primaryEmail || "",
            (c.secondaryEmails || []).join(" | "),
            c.whatsappNumber || "",
            c.phoneNumber || "",
            c.agencyName || "",
            c.website || "",
            (c.bio || "").replace(/[\r\n]+/g, " "),
            c.intakeUrl || "",
        ]);
        const csv = [headers, ...rows]
            .map((r) => r.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(","))
            .join("\n");
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `tbm_tree_harvest_${filteredItems.length}_creators.csv`;
        a.click();
        URL.revokeObjectURL(url);
        toast.success(`Exported ${filteredItems.length} rows with all fields & links`);
    };

    const activeBranchObj = selectedBranch !== "all" ? branches.find((b) => b.seedHandle === selectedBranch) : null;
    const completedCount = activeBranchObj ? activeBranchObj.completed : (status?.completed || 0);
    const emailCount = activeBranchObj ? activeBranchObj.withEmail : (status?.completedWithEmail || 0);
    const progressPct = Math.min(100, Math.round((completedCount / Math.max(1, targetLimit)) * 100));
    const emailHitRate = completedCount > 0 ? Math.round((emailCount / completedCount) * 100) : 0;

    return (
        <div className="flex-1 flex flex-col min-h-0 bg-[#FAF9F5]">
            {/* Obsidian Live Engine Status Header + Seed Command + Queue KPI Strip */}
            <div className="px-5 pt-4 pb-3 space-y-3.5 border-b border-stone-200/90 bg-[#FAF9F5]">
                {/* 1. Obsidian Live Engine Status Header */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, ease: "easeOut" }}
                    className="relative overflow-hidden rounded-2xl bg-[#111113] border border-white/10 text-white p-5 space-y-4"
                >
                    <div
                        className="pointer-events-none absolute -top-24 -right-12 h-64 w-64 rounded-full blur-3xl"
                        style={{ background: "radial-gradient(circle, rgba(255,230,0,0.12) 0%, rgba(17,17,19,0) 72%)" }}
                    />

                    {/* Top Row: Title + Live Status + Actions (Single #FFE600 Primary CTA) */}
                    <div className="relative flex items-start justify-between flex-wrap gap-3">
                        <div>
                            <div className="flex items-center gap-2.5 flex-wrap">
                                <h1 className="font-editorial text-[24px] md:text-[26px] font-normal tracking-tight text-white leading-none">
                                    BFS Tree Harvester
                                </h1>
                                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border border-white/15 bg-white/[0.05] text-zinc-200">
                                    <span
                                        className={`size-1.5 rounded-full ${
                                            isRunning ? "bg-[#FFE600] animate-pulse" : "bg-emerald-400"
                                        }`}
                                    />
                                    {isRunning ? `Active · ${activeStage}` : "Engine Ready"}
                                </span>
                                <span className="text-[11px] text-zinc-400 tabular-nums">
                                    {(status?.dailyFreeCapacity || 4320).toLocaleString()}/day free Meta Graph
                                </span>
                            </div>
                            <p className="text-[12px] text-zinc-400 mt-1">
                                Drop 1 Instagram URL or @username to recursively discover lookalikes, hydrate full profiles for $0 via Meta Graph, extract emails &amp; auto-generate intake links.
                            </p>
                        </div>

                        <div className="flex items-center gap-2 flex-wrap">
                            <button
                                type="button"
                                onClick={() => fetchTreeData()}
                                className="h-8 px-2.5 rounded-md border border-white/15 bg-white/[0.04] hover:bg-white/[0.09] text-zinc-200 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                            >
                                <RefreshCcwIcon className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
                                <span>Refresh</span>
                            </button>

                            <button
                                type="button"
                                onClick={handleResetQueue}
                                className="h-8 px-2.5 rounded-md border border-white/15 bg-white/[0.04] hover:bg-white/[0.09] text-zinc-200 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                                title="Clear queue for a fresh tree test (saved creators in DB are never deleted)"
                            >
                                <RotateCcwIcon className="w-3.5 h-3.5" />
                                <span>Reset Queue</span>
                            </button>

                            <button
                                type="button"
                                onClick={exportCsv}
                                disabled={filteredItems.length === 0}
                                className="h-8 px-3 rounded-md border border-white/15 bg-white/[0.04] hover:bg-white/[0.09] text-zinc-200 text-xs font-medium flex items-center gap-1.5 disabled:opacity-40 transition-colors cursor-pointer tabular-nums"
                            >
                                <DownloadIcon className="w-3.5 h-3.5" />
                                <span>Export CSV ({filteredItems.length})</span>
                            </button>

                            <button
                                type="button"
                                onClick={launchCampaign}
                                className="h-8 px-3 rounded-md bg-[#FFE600] hover:bg-[#F2DC00] text-slate-950 border border-black/10 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer tabular-nums"
                            >
                                <SendIcon className="w-3.5 h-3.5" />
                                <span>{selectedIds.size > 0 ? `Campaign (${selectedIds.size})` : "Launch Campaign"}</span>
                            </button>
                        </div>
                    </div>

                    {/* Seed Command Controls */}
                    <div className="relative p-3.5 rounded-xl border border-white/10 bg-white/[0.04] grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                        <div className="md:col-span-5">
                            <label className="block text-[11px] font-medium text-zinc-300 mb-1">
                                Seed Instagram URL or @Username
                            </label>
                            <input
                                type="text"
                                value={seedInput}
                                onChange={(e) => setSeedInput(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter" && !isRunning) handleStartTree();
                                }}
                                placeholder="https://www.instagram.com/navyaaaaa_____/ or @aww_diti_"
                                className="w-full h-9 px-3 rounded-md border border-white/15 bg-[#111113] text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#FFE600]/60"
                            />
                        </div>

                        <div className="md:col-span-2">
                            <label className="block text-[11px] font-medium text-zinc-300 mb-1">
                                Category Hint
                            </label>
                            <select
                                value={targetCategory}
                                onChange={(e) => setTargetCategory(e.target.value)}
                                className="w-full h-9 px-2.5 rounded-md border border-white/15 bg-[#111113] text-xs text-zinc-100 focus:outline-none focus:border-[#FFE600]/60"
                            >
                                {TARGET_CATEGORIES.map((c) => (
                                    <option key={c} value={c}>
                                        {c}
                                    </option>
                                ))}
                            </select>
                        </div>

                        <div className="md:col-span-2">
                            <label className="block text-[11px] font-medium text-zinc-300 mb-1">
                                Tree Target Limit
                            </label>
                            <input
                                type="text"
                                inputMode="numeric"
                                value={targetLimitInput}
                                onChange={(e) => {
                                    const digitsOnly = e.target.value.replace(/[^0-9]/g, "");
                                    setTargetLimitInput(digitsOnly);
                                }}
                                onBlur={() => {
                                    if (!targetLimitInput || Number(targetLimitInput) < 1) {
                                        setTargetLimitInput("500");
                                    }
                                }}
                                placeholder="e.g. 200, 500, 2000"
                                className="w-full h-9 px-3 rounded-md border border-white/15 bg-[#111113] text-xs font-semibold text-white tabular-nums focus:outline-none focus:border-[#FFE600]/60"
                            />
                        </div>

                        <div className="md:col-span-3 flex items-center gap-2">
                            {!isRunning ? (
                                <button
                                    type="button"
                                    onClick={handleStartTree}
                                    className="flex-1 h-9 px-4 rounded-md bg-white hover:bg-zinc-100 text-slate-950 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                >
                                    <PlayIcon className="w-3.5 h-3.5 fill-current" />
                                    <span>{completedCount > 0 && !seedInput.trim() ? "Resume Tree" : "Start Tree Harvest"}</span>
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    onClick={handlePause}
                                    className="flex-1 h-9 px-4 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                >
                                    <PauseIcon className="w-3.5 h-3.5 fill-current" />
                                    <span>Pause Safely</span>
                                </button>
                            )}
                        </div>
                    </div>

                    {/* Meta Token Pool Telemetry + Live Progress Rail */}
                    <div className="relative space-y-2.5">
                        {status?.metaTokens && status.metaTokens.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2">
                                <span
                                    className="text-[11px] font-medium uppercase tracking-[0.08em] text-zinc-400 tabular-nums"
                                    title="Calls are load-balanced 1-by-1 across tokens (each creator uses only 1 call, never both tokens)"
                                >
                                    Meta Pool ({status.metaTokens.reduce((s, t) => s + t.callsLastHour, 0)}/
                                    {status.metaTokens.reduce((s, t) => s + t.hourlyLimit, 0)}/hr)
                                </span>
                                {status.metaTokens.map((tok, idx) => {
                                    const hrPct = Math.min(100, Math.round((tok.callsLastHour / Math.max(1, tok.hourlyLimit)) * 100));
                                    const cooldownMin = Math.ceil(tok.cooldownRemainingSec / 60);
                                    const isCooling = tok.status === "cooldown";
                                    const isExpired = tok.status === "expired";
                                    return (
                                        <div
                                            key={tok.label}
                                            className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border border-white/10 bg-white/[0.04] text-[11px] tabular-nums"
                                            title={`IG Business ID: ${tok.igBusinessId} · ${tok.callsLast24h}/${tok.dailyLimit} calls in 24h${tok.expiresAtIso ? ` · Expires ${new Date(tok.expiresAtIso).toLocaleDateString()}` : ""}`}
                                        >
                                            <span
                                                className={`size-1.5 rounded-full shrink-0 ${
                                                    isExpired
                                                        ? "bg-rose-400"
                                                        : isCooling
                                                          ? "bg-amber-400 animate-pulse"
                                                          : "bg-emerald-400"
                                                }`}
                                            />
                                            <span className="font-medium text-white">
                                                T{idx + 1}
                                                {tok.igUsername ? ` · @${tok.igUsername}` : ""}
                                            </span>
                                            <div className="w-12 h-1 rounded-full bg-white/10 overflow-hidden">
                                                <div
                                                    className={`h-full rounded-full transition-all ${
                                                        hrPct >= 90 ? "bg-rose-400" : hrPct >= 70 ? "bg-amber-400" : "bg-[#FFE600]"
                                                    }`}
                                                    style={{ width: `${Math.max(4, hrPct)}%` }}
                                                />
                                            </div>
                                            <span className="text-zinc-300">
                                                {tok.callsLastHour}/{tok.hourlyLimit}/hr
                                            </span>
                                            <span className="text-zinc-500">
                                                ({tok.callsLast24h}/{tok.dailyLimit} 24h)
                                            </span>
                                            <span
                                                className={`text-[10.5px] font-medium ${
                                                    isExpired ? "text-rose-400" : isCooling ? "text-amber-300" : "text-emerald-400"
                                                }`}
                                            >
                                                {isExpired
                                                    ? "Expired"
                                                    : isCooling
                                                      ? `Cooldown ${cooldownMin}m`
                                                      : tok.neverExpires
                                                        ? "Never expires"
                                                        : tok.daysRemaining !== null
                                                          ? `${tok.daysRemaining}d left`
                                                          : "Active"}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}

                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2 text-[11.5px]">
                                <span className="text-zinc-300 flex items-center gap-1.5 truncate">
                                    <span className={`size-1.5 rounded-full shrink-0 ${isRunning ? "bg-[#FFE600] animate-pulse" : "bg-zinc-500"}`} />
                                    <span className="truncate">{liveMessage}</span>
                                </span>
                                <span className="font-semibold text-white tabular-nums shrink-0">
                                    {completedCount.toLocaleString()} / {targetLimit.toLocaleString()}{" "}
                                    <span className="text-[#FFE600]">({progressPct}%)</span>
                                </span>
                            </div>
                            <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                                <motion.div
                                    initial={{ width: 0 }}
                                    animate={{ width: `${Math.max(progressPct > 0 ? 2 : 0, progressPct)}%` }}
                                    transition={{ duration: 0.5, ease: "easeOut" }}
                                    className="h-full rounded-full bg-[#FFE600]"
                                />
                            </div>
                        </div>
                    </div>
                </motion.section>

                {/* 2. Unified Hairline Queue KPI Strip */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, delay: 0.05, ease: "easeOut" }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-stone-200/70"
                >
                    {[
                        {
                            key: "hydrated" as const,
                            label: "Hydrated Creators",
                            value: completedCount,
                            sub: `Seed: ${activeBranchObj ? `@${activeBranchObj.seedHandle}` : branches[0] ? `@${branches[0].seedHandle}` : "All"}`,
                        },
                        {
                            key: "email" as const,
                            label: "Email Extracted",
                            value: emailCount,
                            sub: `${emailHitRate}% hit rate`,
                            tone: "text-emerald-700",
                        },
                        {
                            key: "pending" as const,
                            label: "In Queue",
                            value: status?.pending || 0,
                            sub: `${(status?.lookalikeProvider || "socialcrawl").toUpperCase()} lookalikes`,
                        },
                        {
                            key: "skipped" as const,
                            label: "Auto-Filtered",
                            value: (status?.skipped || 0) + (status?.failed || 0),
                            sub: "Non-Indian / brands excluded",
                        },
                        {
                            key: "all" as const,
                            label: "DB Verified Indian",
                            value: status?.dbVerifiedIndian || 0,
                            sub: `${(status?.dbEmailReady || 0).toLocaleString()} email-ready total`,
                        },
                    ].map((kpi) => {
                        const isActive = statusFilter === kpi.key;
                        return (
                            <button
                                key={kpi.key}
                                type="button"
                                onClick={() => setStatusFilter(kpi.key)}
                                className={`text-left px-4 py-3 transition-colors cursor-pointer relative ${
                                    isActive ? "bg-[#FAF9F5]" : "hover:bg-[#FAF9F5]/70"
                                }`}
                            >
                                {isActive && (
                                    <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-[#18181B]" />
                                )}
                                <span className="text-[11px] font-medium text-slate-500 block">{kpi.label}</span>
                                <span className={`text-[20px] font-semibold tracking-tight tabular-nums leading-tight block mt-0.5 ${kpi.tone || "text-slate-950"}`}>
                                    {kpi.value.toLocaleString("en-IN")}
                                </span>
                                <span className="text-[10.5px] text-slate-400 truncate block mt-0.5 tabular-nums">
                                    {kpi.sub}
                                </span>
                            </button>
                        );
                    })}
                </motion.section>

                {/* 3. Compact 2-Part Architecture Hairline Strip */}
                <div className="rounded-xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-stone-200/70 text-[11.5px]">
                    <div className="px-4 py-2.5 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                            <span className="font-semibold text-slate-900">Part 1 · Meta Graph + Contacts ($0)</span>
                            <span className="text-slate-500 ml-2 hidden sm:inline">
                                Bio → Linktree → 60 Agencies → WhatsApp
                            </span>
                        </div>
                        <span className="text-[11px] text-slate-500 tabular-nums shrink-0">
                            {status?.activeMetaTokens || 1} token{(status?.activeMetaTokens || 1) === 1 ? "" : "s"}
                        </span>
                    </div>
                    <div className="px-4 py-2.5 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                            <span className="font-semibold text-slate-900">Part 2 · AI Niche, City &amp; YouTube</span>
                            <span className="text-slate-500 ml-2 hidden sm:inline">
                                35-Reel Viral Ranking + gpt-4o-mini
                            </span>
                        </div>
                        <span className="text-[11px] text-emerald-700 font-medium shrink-0">
                            Auto-Stored + {"{{form_link}}"}
                        </span>
                    </div>
                </div>

                {/* 4. Interactive Tree Branch Explorer (Only shown when >1 active branch exists) */}
                {branches.length > 1 && (
                    <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                        <span className="text-[11px] font-medium text-slate-500 shrink-0 flex items-center gap-1 mr-1">
                            <GitForkIcon className="w-3.5 h-3.5 text-slate-400" />
                            Branches:
                        </span>
                        <button
                            type="button"
                            onClick={() => setSelectedBranch("all")}
                            className={`px-2.5 py-1 rounded-full text-[11px] font-medium shrink-0 border transition-colors cursor-pointer tabular-nums ${
                                selectedBranch === "all"
                                    ? "bg-[#18181B] text-white border-[#18181B]"
                                    : "bg-white text-slate-600 border-stone-200/90 hover:border-stone-300"
                            }`}
                        >
                            All Branches ({items.length})
                        </button>
                        {branches.map((b) => {
                            const active = selectedBranch === b.seedHandle;
                            return (
                                <div
                                    key={b.seedHandle}
                                    onClick={() => setSelectedBranch(active ? "all" : b.seedHandle)}
                                    className={`px-2.5 py-1 rounded-full text-[11px] font-medium shrink-0 border transition-colors inline-flex items-center gap-1.5 cursor-pointer tabular-nums ${
                                        active
                                            ? "bg-[#18181B] text-white border-[#18181B]"
                                            : "bg-white text-slate-700 border-stone-200/90 hover:border-stone-300"
                                    }`}
                                >
                                    <span className={`text-[10px] font-mono ${active ? "text-[#FFE600]" : "text-slate-400"}`}>
                                        L{b.minDepth}
                                    </span>
                                    <span>@{b.seedHandle}</span>
                                    <span className={`text-[10px] ${active ? "text-zinc-300" : "text-slate-400"}`}>
                                        {b.completed}/{b.totalQueued}
                                        {b.withEmail > 0 ? ` · ${b.withEmail} email` : ""}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={(e) => handleDeleteBranch(b.seedHandle, e)}
                                        className={`ml-0.5 font-bold leading-none cursor-pointer ${
                                            active ? "text-zinc-400 hover:text-white" : "text-slate-400 hover:text-rose-600"
                                        }`}
                                        title={`Remove @${b.seedHandle} branch from queue`}
                                    >
                                        ×
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                )}

                {/* 5. Streamlined Filter & View Toolbar */}
                <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-white border border-stone-200/90 flex-wrap">
                        {[
                            { id: "hydrated" as const, label: `Hydrated (${status?.completed || 0})` },
                            { id: "email" as const, label: `With Email (${status?.completedWithEmail || 0})` },
                            { id: "pending" as const, label: `In Queue (${status?.pending || 0})` },
                            { id: "skipped" as const, label: `Auto-Filtered (${(status?.skipped || 0) + (status?.failed || 0)})` },
                            { id: "all" as const, label: `All Nodes (${items.length})` },
                        ].map((tab) => {
                            const active = statusFilter === tab.id;
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    onClick={() => setStatusFilter(tab.id)}
                                    className={`relative px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer tabular-nums ${
                                        active ? "text-white" : "text-slate-600 hover:text-slate-950"
                                    }`}
                                >
                                    {active && (
                                        <motion.span
                                            layoutId="harvestStatusTabPill"
                                            transition={{ type: "spring", stiffness: 420, damping: 32 }}
                                            className="absolute inset-0 rounded-md bg-[#18181B]"
                                        />
                                    )}
                                    <span className="relative z-10">{tab.label}</span>
                                </button>
                            );
                        })}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                        {/* View Switcher: Family Tree Map vs Table */}
                        <div className="inline-flex items-center p-0.5 rounded-lg bg-white border border-stone-200/90">
                            {(
                                [
                                    { id: "tree", label: "Family Map", Icon: NetworkIcon },
                                    { id: "table", label: "Table", Icon: TableIcon },
                                ] as const
                            ).map((mode) => {
                                const active = viewMode === mode.id;
                                return (
                                    <button
                                        key={mode.id}
                                        type="button"
                                        onClick={() => setViewMode(mode.id)}
                                        className={`relative h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                                            active ? "text-slate-950" : "text-slate-500 hover:text-slate-900"
                                        }`}
                                    >
                                        {active && (
                                            <motion.span
                                                layoutId="harvestViewModePill"
                                                transition={{ type: "spring", stiffness: 420, damping: 32 }}
                                                className="absolute inset-0 rounded-md bg-[#FAF9F5] border border-stone-200/80"
                                            />
                                        )}
                                        <mode.Icon className="w-3.5 h-3.5 relative z-10" />
                                        <span className="relative z-10">{mode.label}</span>
                                    </button>
                                );
                            })}
                        </div>

                        <div className="relative w-60">
                            <SearchIcon className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                            <input
                                type="text"
                                value={tableSearch}
                                onChange={(e) => setTableSearch(e.target.value)}
                                placeholder="Filter @handle, email, niche, bio..."
                                className="w-full h-8 pl-8 pr-3 rounded-md border border-stone-200/90 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-stone-400"
                            />
                        </div>
                    </div>
                </div>
            </div>

            {/* Interactive Family Tree Map View OR All-Fields Data Table */}
            {viewMode === "tree" ? (
                <HarvestFamilyTree
                    allItems={items}
                    filteredItems={filteredItems}
                    branches={branches}
                    selectedBranch={selectedBranch}
                    selectedIds={selectedIds}
                    copiedKey={copiedKey}
                    expandingHandle={expandingHandle}
                    isRunning={isRunning}
                    onToggleSelect={toggleSelect}
                    onOpenDrawer={(item) => setSelectedCreator(item)}
                    onCopy={copyText}
                    onExpandBranch={handleExpandSingleBranch}
                    onSelectSeedInput={(url) => setSeedInput(url)}
                />
            ) : (
            <div className="flex-1 overflow-auto bg-white">
                {filteredItems.length === 0 ? (
                    <div className="py-16 px-6 text-center max-w-md mx-auto">
                        <GitForkIcon className="w-6 h-6 text-slate-400 mx-auto mb-3" />
                        <h3 className="text-sm font-semibold text-slate-950">No tree nodes yet</h3>
                        <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                            Paste an Instagram URL like{" "}
                            <button
                                type="button"
                                onClick={() => setSeedInput("https://www.instagram.com/navyaaaaa_____/?hl=en")}
                                className="underline text-slate-900 font-medium cursor-pointer"
                            >
                                https://www.instagram.com/navyaaaaa_____/?hl=en
                            </button>{" "}
                            above and click <strong>Start Tree Harvest</strong> to watch lookalikes, emails, languages, and intake links populate live.
                        </p>
                    </div>
                ) : (
                    <table className="w-full text-left border-collapse min-w-[1180px]">
                        <thead className="sticky top-0 z-10 bg-[#FAF9F5]/95 backdrop-blur border-b border-stone-200/90 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-slate-500">
                            <tr>
                                <th className="py-2.5 pl-4 pr-2 w-9">
                                    <input
                                        type="checkbox"
                                        checked={
                                            filteredItems.filter((i) => i.creatorId).length > 0 &&
                                            selectedIds.size === filteredItems.filter((i) => i.creatorId).length
                                        }
                                        onChange={toggleSelectAll}
                                        className="rounded border-stone-300 cursor-pointer"
                                    />
                                </th>
                                <th className="py-2.5 px-3">Creator &amp; Tree Lineage</th>
                                <th className="py-2.5 px-3">Followers &amp; Reach</th>
                                <th className="py-2.5 px-3">Category, Niches &amp; Languages</th>
                                <th className="py-2.5 px-3">Bio &amp; Website</th>
                                <th className="py-2.5 px-3">Email, Phone &amp; Agency</th>
                                <th className="py-2.5 px-3">Intake Link</th>
                                <th className="py-2.5 px-3 text-right">Actions</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-stone-100 text-xs">
                            {filteredItems.slice(0, visibleCount).map((item) => {
                                const isCompleted = item.queueStatus === "COMPLETED";
                                const isPending = item.queueStatus === "PENDING" || item.queueStatus === "PROCESSING";
                                const isSkipped = item.queueStatus.startsWith("SKIPPED") || item.queueStatus === "FAILED";
                                const er = Number(item.engagementRatePct || 0);

                                return (
                                    <tr
                                        key={item.queueId}
                                        onClick={() => {
                                            if (item.creatorId) setSelectedCreator(item);
                                        }}
                                        className={`hover:bg-[#FAF9F5] transition-colors ${
                                            item.creatorId ? "cursor-pointer" : ""
                                        }`}
                                    >
                                        <td className="py-3 pl-4 pr-2 align-top">
                                            {item.creatorId ? (
                                                <input
                                                    type="checkbox"
                                                    checked={selectedIds.has(item.creatorId)}
                                                    onClick={(e) => toggleSelect(item.creatorId!, e)}
                                                    onChange={() => {}}
                                                    className="rounded border-stone-300 mt-1 cursor-pointer"
                                                />
                                            ) : (
                                                <span className="inline-block w-3.5 h-3.5" />
                                            )}
                                        </td>

                                        {/* 1. Creator & Tree Lineage */}
                                        <td className="py-3 px-3 align-top max-w-[250px]">
                                            <div className="flex items-start gap-2.5">
                                                <div className="size-8 rounded-full border border-stone-200/90 bg-stone-100 flex items-center justify-center font-semibold text-[11px] text-slate-700 overflow-hidden relative shrink-0 mt-0.5">
                                                    <span>{(item.name || item.cleanHandle).replace(/^@/, "")[0]?.toUpperCase() || "C"}</span>
                                                    {item.avatarUrl && (
                                                        <img
                                                            src={item.avatarUrl}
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
                                                <div className="min-w-0">
                                                    <div className="flex items-center gap-1.5">
                                                        <span className="font-semibold text-slate-950 truncate">{item.name}</span>
                                                        {item.isVerified && (
                                                            <span className="size-1.5 rounded-full bg-sky-500 shrink-0" title="Verified" />
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                                                        <a
                                                            href={item.profileUrl}
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            onClick={(e) => e.stopPropagation()}
                                                            className="text-[11px] text-slate-500 hover:text-slate-950 hover:underline inline-flex items-center gap-0.5 truncate"
                                                        >
                                                            <span>{item.handle}</span>
                                                            <ExternalLinkIcon className="w-2.5 h-2.5 shrink-0" />
                                                        </a>
                                                        {item.latestReelUrl && (
                                                            <a
                                                                href={item.latestReelUrl}
                                                                target="_blank"
                                                                rel="noopener noreferrer"
                                                                onClick={(e) => e.stopPropagation()}
                                                                className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-[#FAF9F5] text-slate-700 border border-stone-200/90 text-[10px] font-medium hover:border-stone-400"
                                                                title="Watch latest Reel"
                                                            >
                                                                <VideoIcon className="w-2.5 h-2.5 text-slate-500" />
                                                                <span>Reel</span>
                                                            </a>
                                                        )}
                                                        {item.instagramInsights?.youtubeChannelUrl && (
                                                            <a
                                                                href={item.instagramInsights.youtubeChannelUrl}
                                                                target="_blank"
                                                                rel="noopener noreferrer"
                                                                onClick={(e) => e.stopPropagation()}
                                                                className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-[#FAF9F5] text-slate-700 border border-stone-200/90 text-[10px] font-medium hover:border-stone-400"
                                                                title={`${item.instagramInsights.youtubeChannelTitle || "YouTube"} (${item.instagramInsights.youtubeSubscribersRaw || ""})`}
                                                            >
                                                                <span>YT</span>
                                                                {item.instagramInsights.youtubeSubscribersRaw && (
                                                                    <span className="text-[9.5px] text-slate-400 tabular-nums">
                                                                        · {String(item.instagramInsights.youtubeSubscribersRaw).replace(/\s*subscribers?/i, "")}
                                                                    </span>
                                                                )}
                                                            </a>
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                                                        <span className="text-[10px] font-mono font-medium px-1.5 py-0.2 rounded bg-[#FAF9F5] border border-stone-200/80 text-slate-600">
                                                            {item.depth === 0 ? "Root" : `L${item.depth}`}
                                                        </span>
                                                        {item.seedHandle && item.seedHandle !== item.cleanHandle && (
                                                            <span className="text-[10px] text-slate-400 truncate max-w-[125px]">
                                                                from @{item.seedHandle}
                                                            </span>
                                                        )}
                                                        {isCompleted && (
                                                            <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-700">
                                                                <CheckCircle2Icon className="w-2.5 h-2.5" /> Hydrated
                                                            </span>
                                                        )}
                                                        {isPending && (
                                                            <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-amber-700">
                                                                <ClockIcon className="w-2.5 h-2.5" /> {item.queueStatus === "PROCESSING" ? "Hydrating" : "Queued"}
                                                            </span>
                                                        )}
                                                        {isSkipped && (
                                                            <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-rose-600" title={item.errorMsg || item.queueStatus}>
                                                                <AlertCircleIcon className="w-2.5 h-2.5" /> {item.queueStatus.replace("SKIPPED_", "").toLowerCase()}
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>
                                        </td>

                                        {/* 2. Followers & Reach */}
                                        <td className="py-3 px-3 align-top whitespace-nowrap tabular-nums">
                                            <div className="flex items-center gap-1.5">
                                                <span className="font-semibold text-slate-950 text-[12.5px]">
                                                    {formatNumber(item.followersCount)}
                                                </span>
                                                {er > 0 && (
                                                    <span
                                                        className={`text-[10.5px] font-medium ${
                                                            er >= 4 ? "text-emerald-700" : "text-slate-500"
                                                        }`}
                                                        title="Engagement Rate (Avg Likes + Comments / Followers)"
                                                    >
                                                        {er}% ER
                                                    </span>
                                                )}
                                            </div>
                                            <div className="text-[10.5px] text-slate-500 capitalize mt-0.5">
                                                {item.tier || "—"}
                                                {item.postsCount ? ` · ${formatNumber(item.postsCount)} posts` : ""}
                                            </div>
                                            {(item.avgLikes > 0 || item.avgComments > 0) && (
                                                <div className="flex items-center gap-2 text-[10.5px] text-slate-400 mt-1">
                                                    <span className="inline-flex items-center gap-0.5">
                                                        <HeartIcon className="w-2.5 h-2.5" />
                                                        {formatNumber(item.avgLikes)}
                                                    </span>
                                                    <span className="inline-flex items-center gap-0.5">
                                                        <MessageCircleIcon className="w-2.5 h-2.5" />
                                                        {formatNumber(item.avgComments)}
                                                    </span>
                                                </div>
                                            )}
                                        </td>

                                        {/* 3. Category, Niches & Languages */}
                                        <td className="py-3 px-3 align-top max-w-[235px]">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="px-2 py-0.5 rounded-md text-[10.5px] font-medium border border-stone-200/90 bg-[#FAF9F5] text-slate-800">
                                                    {item.category}
                                                </span>
                                                {item.indiaSignal && (
                                                    <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700">
                                                        <span className="size-1.5 rounded-full bg-emerald-500" />
                                                        IN
                                                    </span>
                                                )}
                                            </div>
                                            {item.subGenres && item.subGenres.length > 0 && (
                                                <div className="flex flex-wrap gap-1 mt-1">
                                                    {item.subGenres.slice(0, 4).map((sg) => (
                                                        <span key={sg} className="text-[10px] px-1.5 py-0.2 rounded bg-stone-100 text-slate-600 font-medium">
                                                            {sg}
                                                        </span>
                                                    ))}
                                                </div>
                                            )}
                                            <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[10px] text-slate-500">
                                                {(item.languages || []).slice(0, 3).map((lang) => (
                                                    <span key={lang} className="px-1.5 py-0.2 rounded border border-stone-200/80 bg-white text-slate-600 font-medium">
                                                        {lang}
                                                    </span>
                                                ))}
                                                {item.city && (
                                                    <span className="inline-flex items-center gap-0.5 text-slate-500">
                                                        <MapPinIcon className="w-2.5 h-2.5 text-slate-400" />
                                                        {item.city}{item.state ? `, ${item.state}` : ""}
                                                    </span>
                                                )}
                                            </div>
                                        </td>

                                        {/* 4. Bio, Content Type Summary & Website / Linktree */}
                                        <td className="py-3 px-3 align-top max-w-[260px]">
                                            {item.bio ? (
                                                <p className="text-[11px] text-slate-600 line-clamp-2 leading-relaxed">
                                                    {item.bio}
                                                </p>
                                            ) : (
                                                <span className="text-[11px] text-slate-400">
                                                    {isPending ? "Waiting for Meta Graph..." : "No bio"}
                                                </span>
                                            )}
                                            {item.contentDescription && (
                                                <p
                                                    className="text-[10.5px] text-slate-500 line-clamp-2 mt-1"
                                                    title={item.contentDescription}
                                                >
                                                    {item.contentDescription}
                                                </p>
                                            )}
                                            {item.website && (
                                                <a
                                                    href={item.website.startsWith("http") ? item.website : `https://${item.website}`}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    onClick={(e) => e.stopPropagation()}
                                                    className="mt-1 inline-flex items-center gap-1 text-[10.5px] text-slate-600 hover:text-slate-950 hover:underline max-w-[220px] truncate"
                                                >
                                                    <GlobeIcon className="w-3 h-3 shrink-0 text-slate-400" />
                                                    <span className="truncate">{item.website.replace(/^https?:\/\//, "")}</span>
                                                </a>
                                            )}
                                        </td>

                                        {/* 5. Email, Phone & Agency */}
                                        <td className="py-3 px-3 align-top max-w-[225px]">
                                            {item.primaryEmail ? (
                                                <div className="flex items-center gap-1">
                                                    <a
                                                        href={`mailto:${item.primaryEmail}`}
                                                        onClick={(e) => e.stopPropagation()}
                                                        className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-900 hover:underline truncate max-w-[180px]"
                                                    >
                                                        <MailIcon className="w-3 h-3 text-emerald-600 shrink-0" />
                                                        <span className="truncate">{item.primaryEmail}</span>
                                                    </a>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            copyText(item.primaryEmail!, `email-${item.queueId}`, "email");
                                                        }}
                                                        className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                                                        title="Copy email"
                                                    >
                                                        {copiedKey === `email-${item.queueId}` ? (
                                                            <CheckIcon className="w-3 h-3 text-emerald-600" />
                                                        ) : (
                                                            <CopyIcon className="w-3 h-3" />
                                                        )}
                                                    </button>
                                                </div>
                                            ) : item.collabHandle ? (
                                                <a
                                                    href={`https://www.instagram.com/${item.collabHandle.replace(/^@/, "")}/`}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    onClick={(e) => e.stopPropagation()}
                                                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:underline"
                                                >
                                                    <MessageSquareIcon className="w-3 h-3 text-slate-400 shrink-0" />
                                                    <span>Rep: {item.collabHandle}</span>
                                                </a>
                                            ) : (
                                                <span className="text-[11px] text-slate-400">
                                                    {isPending ? "Pending..." : "IG DM Only"}
                                                </span>
                                            )}
                                            {(item.whatsappNumber || item.phoneNumber) && (
                                                <div className="flex items-center gap-1 text-[10.5px] text-slate-600 mt-1 tabular-nums">
                                                    <PhoneIcon className="w-3 h-3 text-emerald-600 shrink-0" />
                                                    <span>{item.whatsappNumber || item.phoneNumber}</span>
                                                </div>
                                            )}
                                            {item.agencyName && (
                                                <div className="inline-flex items-center gap-1 text-[10.5px] text-slate-500 mt-1">
                                                    <Building2Icon className="w-2.5 h-2.5 shrink-0 text-slate-400" />
                                                    <span className="truncate max-w-[165px]">{item.agencyName}</span>
                                                </div>
                                            )}
                                        </td>

                                        {/* 6. Intake Link ({{form_link}}) */}
                                        <td className="py-3 px-3 align-top whitespace-nowrap">
                                            {item.intakeUrl ? (
                                                <div className="flex items-center gap-1.5">
                                                    <a
                                                        href={item.intakeUrl}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        onClick={(e) => e.stopPropagation()}
                                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#FAF9F5] border border-stone-200/90 text-[10.5px] font-medium text-slate-800 hover:border-stone-400 transition-colors"
                                                    >
                                                        <Link2Icon className="w-3 h-3 text-slate-500" />
                                                        <span>Open Form</span>
                                                    </a>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            copyText(item.intakeUrl!, `form-${item.queueId}`, "intake form link");
                                                        }}
                                                        className="p-1 rounded hover:bg-stone-100 text-slate-500 hover:text-slate-900 cursor-pointer"
                                                        title="Copy {{form_link}}"
                                                    >
                                                        {copiedKey === `form-${item.queueId}` ? (
                                                            <CheckIcon className="w-3.5 h-3.5 text-emerald-600" />
                                                        ) : (
                                                            <CopyIcon className="w-3.5 h-3.5" />
                                                        )}
                                                    </button>
                                                </div>
                                            ) : (
                                                <span className="text-[11px] text-slate-400">—</span>
                                            )}
                                        </td>

                                        {/* 7. Actions */}
                                        <td className="py-3 px-3 align-top text-right whitespace-nowrap">
                                            <div className="inline-flex items-center gap-1">
                                                <button
                                                    type="button"
                                                    disabled={expandingHandle === item.cleanHandle}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        handleExpandSingleBranch(item.cleanHandle, item.depth);
                                                    }}
                                                    className="h-7 px-2 rounded border border-stone-200/90 bg-white hover:border-stone-400 text-[11px] font-medium text-slate-700 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 transition-colors"
                                                    title="Expand ~55 lookalikes from this creator into the tree"
                                                >
                                                    <SparklesIcon className="w-3 h-3 text-slate-500" />
                                                    <span>{expandingHandle === item.cleanHandle ? "..." : "Branch"}</span>
                                                </button>
                                                {item.creatorId && (
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setSelectedCreator(item);
                                                        }}
                                                        className="h-7 px-2 rounded border border-stone-200/90 bg-white hover:border-stone-400 text-[11px] font-medium text-slate-700 inline-flex items-center gap-1 cursor-pointer transition-colors"
                                                        title="Open full creator insights drawer"
                                                    >
                                                        <EyeIcon className="w-3 h-3" />
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}

                {/* Centered "+ Load more · X of Y" Pagination Footer */}
                {filteredItems.length > 0 && (
                    <div className="py-4 px-5 border-t border-stone-200/80 flex items-center justify-center bg-[#FAF9F5]">
                        {visibleCount < filteredItems.length ? (
                            <button
                                type="button"
                                onClick={() => setVisibleCount((prev) => prev + 50)}
                                className="h-8 px-4 rounded-lg border border-stone-200/90 bg-white hover:border-stone-400 text-xs font-medium text-slate-700 inline-flex items-center gap-2 transition-colors cursor-pointer"
                            >
                                <span className="text-sm leading-none text-slate-500">+</span>
                                <span>Load more</span>
                                <span className="text-slate-400">·</span>
                                <span className="text-slate-500 tabular-nums">
                                    {Math.min(visibleCount, filteredItems.length).toLocaleString()} of {filteredItems.length.toLocaleString()}
                                </span>
                            </button>
                        ) : (
                            <span className="text-xs text-slate-400 tabular-nums">
                                Showing all {filteredItems.length.toLocaleString()} of {filteredItems.length.toLocaleString()} tree nodes
                            </span>
                        )}
                    </div>
                )}
            </div>
            )}

            {/* Slide-Over Full Creator Detail Drawer */}
            {selectedCreator && (
                <CreatorDetailDrawer
                    creator={selectedCreator}
                    onClose={() => setSelectedCreator(null)}
                    onUpdate={() => fetchTreeData(true)}
                />
            )}
        </div>
    );
}
