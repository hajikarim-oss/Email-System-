import React, { useMemo, useState } from "react";
import {
    GitForkIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ExternalLinkIcon,
    MailIcon,
    PhoneIcon,
    SparklesIcon,
    CheckCircle2Icon,
    ClockIcon,
    AlertCircleIcon,
    VideoIcon,
    MapPinIcon,
    CopyIcon,
    CheckIcon,
    EyeIcon,
    Building2Icon,
    MessageSquareIcon,
    Link2Icon,
    UsersIcon,
    Maximize2Icon,
    Minimize2Icon,
} from "lucide-react";

export interface FamilyTreeBranch {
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

export interface FamilyTreeItem {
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

interface TreeNode {
    handle: string;
    item: FamilyTreeItem | null;
    branchMeta: FamilyTreeBranch | null;
    depth: number;
    children: TreeNode[];
    totalDescendants: number;
    hydratedDescendants: number;
    emailDescendants: number;
}

interface HarvestFamilyTreeProps {
    allItems: FamilyTreeItem[];
    filteredItems: FamilyTreeItem[];
    branches: FamilyTreeBranch[];
    selectedBranch: string;
    selectedIds: Set<string>;
    copiedKey: string | null;
    expandingHandle: string | null;
    isRunning: boolean;
    onToggleSelect: (creatorId: string, e: React.MouseEvent) => void;
    onOpenDrawer: (item: FamilyTreeItem) => void;
    onCopy: (text: string, key: string, label: string) => void;
    onExpandBranch: (cleanHandle: string, currentDepth: number) => void;
    onSelectSeedInput: (url: string) => void;
}

const DEPTH_THEMES = [
    {
        label: "ROOT · L0",
        badge: "bg-[#FFE600] text-slate-950 border border-black/15",
        rail: "border-slate-900 dark:border-[#FFE600]",
        connector: "bg-slate-400 dark:bg-zinc-600",
        headerBg: "bg-[#18181B] text-white",
        accentText: "text-slate-900 dark:text-[#FFE600]",
    },
    {
        label: "L1 · Direct Lookalikes",
        badge: "bg-[#5E43EC]/10 text-[#5E43EC] dark:bg-[#5E43EC]/25 dark:text-violet-300 border border-[#5E43EC]/25",
        rail: "border-[#5E43EC]/40 dark:border-violet-500/40",
        connector: "bg-[#5E43EC]/40 dark:bg-violet-500/40",
        headerBg: "bg-[#5E43EC]/10 text-[#5E43EC] dark:text-violet-300",
        accentText: "text-[#5E43EC] dark:text-violet-300",
    },
    {
        label: "L2 · Sub-Branch",
        badge: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800",
        rail: "border-emerald-400/60 dark:border-emerald-600/50",
        connector: "bg-emerald-400/60 dark:bg-emerald-600/50",
        headerBg: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300",
        accentText: "text-emerald-700 dark:text-emerald-400",
    },
    {
        label: "L3 · Deep Branch",
        badge: "bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 border border-amber-200 dark:border-amber-800",
        rail: "border-amber-400/60 dark:border-amber-600/50",
        connector: "bg-amber-400/60 dark:bg-amber-600/50",
        headerBg: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
        accentText: "text-amber-700 dark:text-amber-400",
    },
];

function getDepthTheme(depth: number) {
    return DEPTH_THEMES[Math.min(Math.max(0, depth), DEPTH_THEMES.length - 1)];
}

function formatNumber(n: number): string {
    if (!n || n <= 0) return "—";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
    return String(n);
}

export default function HarvestFamilyTree({
    allItems,
    filteredItems,
    branches,
    selectedBranch,
    selectedIds,
    copiedKey,
    expandingHandle,
    isRunning,
    onToggleSelect,
    onOpenDrawer,
    onCopy,
    onExpandBranch,
    onSelectSeedInput,
}: HarvestFamilyTreeProps) {
    const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(new Set());
    const [branchPageSizes, setBranchPageSizes] = useState<Record<string, number>>({});

    const toggleCollapse = (handle: string) => {
        setCollapsedNodes((prev) => {
            const next = new Set(prev);
            if (next.has(handle)) next.delete(handle);
            else next.add(handle);
            return next;
        });
    };

    const showMoreChildren = (handle: string) => {
        setBranchPageSizes((prev) => ({
            ...prev,
            [handle]: (prev[handle] || 24) + 24,
        }));
    };

    // Build real parent -> children genealogy forest from filteredItems & allItems
    const { roots, allParentHandles } = useMemo(() => {
        const itemByHandle = new Map<string, FamilyTreeItem>();
        for (const it of allItems) {
            const key = it.cleanHandle.toLowerCase();
            const existing = itemByHandle.get(key);
            if (!existing || (existing.queueStatus !== "COMPLETED" && it.queueStatus === "COMPLETED")) {
                itemByHandle.set(key, it);
            }
        }

        const branchBySeed = new Map<string, FamilyTreeBranch>();
        for (const b of branches) {
            branchBySeed.set(b.seedHandle.toLowerCase(), b);
        }

        const childrenMap = new Map<string, FamilyTreeItem[]>();
        const childHandleSet = new Set<string>();

        for (const item of filteredItems) {
            const self = item.cleanHandle.toLowerCase();
            const parent = (item.seedHandle || "").toLowerCase();
            if (parent && parent !== self) {
                const list = childrenMap.get(parent) || [];
                list.push(item);
                childrenMap.set(parent, list);
                childHandleSet.add(self);
            }
        }

        // Determine root handles
        const rootHandlesSet = new Set<string>();
        if (selectedBranch !== "all") {
            rootHandlesSet.add(selectedBranch.toLowerCase());
        } else {
            // Any parent handle that is not itself a child of another visible node is a Root
            for (const parent of childrenMap.keys()) {
                if (!childHandleSet.has(parent)) {
                    rootHandlesSet.add(parent);
                }
            }
            // Also include depth === 0 items that may not have children yet
            for (const item of filteredItems) {
                if (item.depth === 0) {
                    rootHandlesSet.add(item.cleanHandle.toLowerCase());
                }
            }
            // Fallback: if everything formed a cycle or flat list, pick lowest-depth seeds
            if (rootHandlesSet.size === 0 && filteredItems.length > 0) {
                const minDepth = Math.min(...filteredItems.map((i) => i.depth));
                for (const item of filteredItems) {
                    if (item.depth === minDepth) {
                        const key = (item.seedHandle || item.cleanHandle).toLowerCase();
                        rootHandlesSet.add(key);
                    }
                }
            }
        }

        const parentsWithChildren = new Set<string>();

        const buildNode = (handle: string, depth: number, visited: Set<string>): TreeNode => {
            const nextVisited = new Set(visited);
            nextVisited.add(handle);

            const rawChildren = childrenMap.get(handle) || [];
            // Sort children: branched parents first, then Hydrated with Email, then Hydrated, then Processing/Pending, then by Followers desc
            const sortedChildren = [...rawChildren].sort((a, b) => {
                const aHasKids = (childrenMap.get(a.cleanHandle.toLowerCase())?.length || 0) > 0 ? 1 : 0;
                const bHasKids = (childrenMap.get(b.cleanHandle.toLowerCase())?.length || 0) > 0 ? 1 : 0;
                if (aHasKids !== bHasKids) return bHasKids - aHasKids;

                const scoreStatus = (it: FamilyTreeItem) => {
                    if (it.queueStatus === "COMPLETED" && it.primaryEmail) return 4;
                    if (it.queueStatus === "COMPLETED") return 3;
                    if (it.queueStatus === "PROCESSING") return 2;
                    if (it.queueStatus === "PENDING") return 1;
                    return 0;
                };
                const diff = scoreStatus(b) - scoreStatus(a);
                if (diff !== 0) return diff;
                return (b.followersCount || 0) - (a.followersCount || 0);
            });

            const childNodes: TreeNode[] = [];
            for (const childItem of sortedChildren) {
                const ch = childItem.cleanHandle.toLowerCase();
                if (nextVisited.has(ch)) continue;
                childNodes.push(buildNode(ch, depth + 1, nextVisited));
            }

            if (childNodes.length > 0) {
                parentsWithChildren.add(handle);
            }

            let totalDescendants = childNodes.length;
            let hydratedDescendants = childNodes.filter((c) => c.item?.queueStatus === "COMPLETED").length;
            let emailDescendants = childNodes.filter((c) => Boolean(c.item?.primaryEmail)).length;

            for (const c of childNodes) {
                totalDescendants += c.totalDescendants;
                hydratedDescendants += c.hydratedDescendants;
                emailDescendants += c.emailDescendants;
            }

            return {
                handle,
                item: itemByHandle.get(handle) || null,
                branchMeta: branchBySeed.get(handle) || null,
                depth,
                children: childNodes,
                totalDescendants,
                hydratedDescendants,
                emailDescendants,
            };
        };

        const builtRoots = Array.from(rootHandlesSet)
            .map((rh) => buildNode(rh, 0, new Set()))
            .filter((r) => r.children.length > 0 || r.item !== null)
            .sort((a, b) => b.totalDescendants - a.totalDescendants);

        return { roots: builtRoots, allParentHandles: parentsWithChildren };
    }, [allItems, filteredItems, branches, selectedBranch]);

    const expandAll = () => setCollapsedNodes(new Set());
    const collapseAll = () => setCollapsedNodes(new Set(allParentHandles));

    if (roots.length === 0) {
        return (
            <div className="py-16 px-6 text-center max-w-md mx-auto">
                <div className="w-12 h-12 rounded-2xl bg-[#FAF9F5] dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 mx-auto flex items-center justify-center mb-3 shadow-2xs">
                    <GitForkIcon className="w-5 h-5 text-slate-800 dark:text-zinc-200" />
                </div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">Your Creator Family Tree is Empty</h3>
                <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                    Paste any seed Instagram URL like{" "}
                    <button
                        type="button"
                        onClick={() => onSelectSeedInput("https://www.instagram.com/nature/")}
                        className="underline text-slate-800 dark:text-zinc-200 font-semibold cursor-pointer"
                    >
                        @nature
                    </button>{" "}
                    above and click <strong>Start Tree Harvest</strong> to watch the Root Seed branch into L1 lookalikes and L2 sub-families live.
                </p>
            </div>
        );
    }

    const renderLeafCard = (node: TreeNode, isSubParent: boolean) => {
        const item = node.item;
        if (!item) return null;

        const isCompleted = item.queueStatus === "COMPLETED";
        const isProcessing = item.queueStatus === "PROCESSING";
        const isPending = item.queueStatus === "PENDING";
        const isSkipped = item.queueStatus.startsWith("SKIPPED") || item.queueStatus === "FAILED";
        const er = Number(item.engagementRatePct || 0);
        const depthTheme = getDepthTheme(node.depth);
        const isSelected = Boolean(item.creatorId && selectedIds.has(item.creatorId));
        const isCollapsed = collapsedNodes.has(node.handle);

        return (
            <div
                onClick={() => {
                    if (item.creatorId) onOpenDrawer(item);
                }}
                className={`group relative rounded-xl border transition-all bg-white dark:bg-zinc-900 p-3 flex flex-col gap-2 ${
                    item.creatorId ? "cursor-pointer" : ""
                } ${
                    isSubParent
                        ? "border-[#5E43EC]/50 dark:border-violet-500/50 ring-1 ring-[#5E43EC]/15 shadow-sm"
                        : isSelected
                          ? "border-slate-900 dark:border-[#FFE600] ring-1 ring-slate-900/15 shadow-xs"
                          : isProcessing
                            ? "border-amber-400 dark:border-amber-600 shadow-xs"
                            : "border-slate-200/90 dark:border-zinc-800 hover:border-slate-400 dark:hover:border-zinc-600 hover:shadow-xs"
                }`}
            >
                {/* Header: Checkbox + Avatar + Identity + Depth/Status */}
                <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                        {item.creatorId && (
                            <input
                                type="checkbox"
                                checked={isSelected}
                                onClick={(e) => onToggleSelect(item.creatorId!, e)}
                                onChange={() => {}}
                                className="rounded border-slate-300 mt-1 cursor-pointer shrink-0"
                            />
                        )}
                        <div className="size-9 rounded-full bg-gradient-to-tr from-amber-500 via-rose-500 to-[#5E43EC] p-0.5 shrink-0">
                            <div className="size-full bg-white dark:bg-zinc-900 rounded-full flex items-center justify-center font-bold text-xs text-slate-900 dark:text-white overflow-hidden relative">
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
                        </div>
                        <div className="min-w-0">
                            <div className="flex items-center gap-1">
                                <span className="font-bold text-xs text-slate-900 dark:text-white truncate">
                                    {item.name || item.handle}
                                </span>
                                {item.isVerified && (
                                    <span className="size-1.5 rounded-full bg-sky-500 shrink-0" title="Verified" />
                                )}
                            </div>
                            <a
                                href={item.profileUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-0.5 truncate max-w-full"
                            >
                                <span className="truncate">{item.handle}</span>
                                <ExternalLinkIcon className="w-2.5 h-2.5 shrink-0" />
                            </a>
                        </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                        <span className={`text-[9.5px] font-bold px-1.5 py-0.5 rounded-md ${depthTheme.badge}`}>
                            L{node.depth}
                        </span>
                        {isCompleted && (
                            <span title="Hydrated & Verified">
                                <CheckCircle2Icon className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                            </span>
                        )}
                        {isProcessing && (
                            <span className="w-2.5 h-2.5 rounded-full bg-amber-500 animate-ping" title="Hydrating live..." />
                        )}
                        {isPending && (
                            <span title="Queued">
                                <ClockIcon className="w-3.5 h-3.5 text-slate-400" />
                            </span>
                        )}
                        {isSkipped && (
                            <span title={item.errorMsg || item.queueStatus}>
                                <AlertCircleIcon className="w-3.5 h-3.5 text-rose-500" />
                            </span>
                        )}
                    </div>
                </div>

                {/* Metrics Row: Followers + ER + Reel + YouTube */}
                <div className="flex items-center flex-wrap gap-1.5 text-[11px]">
                    <span className="font-bold text-slate-900 dark:text-white tabular-nums">
                        {formatNumber(item.followersCount)}
                    </span>
                    {er > 0 && (
                        <span
                            className={`text-[10px] font-semibold px-1.5 py-0.2 rounded-full ${
                                er >= 4
                                    ? "bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300"
                                    : "bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300"
                            }`}
                        >
                            {er}% ER
                        </span>
                    )}
                    {item.latestReelUrl && (
                        <a
                            href={item.latestReelUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-300 border border-rose-200/80 text-[10px] font-medium hover:bg-rose-100"
                        >
                            <VideoIcon className="w-2.5 h-2.5" />
                            <span>Reel</span>
                        </a>
                    )}
                    {item.instagramInsights?.youtubeChannelUrl && (
                        <a
                            href={item.instagramInsights.youtubeChannelUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200/80 text-[10px] font-semibold hover:bg-red-100"
                            title={item.instagramInsights.youtubeChannelTitle || "YouTube Channel"}
                        >
                            <span>YT</span>
                            {item.instagramInsights.youtubeSubscribersRaw && (
                                <span className="text-[9px] opacity-80">
                                    · {String(item.instagramInsights.youtubeSubscribersRaw).replace(/\s*subscribers?/i, "")}
                                </span>
                            )}
                        </a>
                    )}
                </div>

                {/* Part 2: Dynamic AI Category, Niches, Language & City */}
                <div className="flex flex-wrap items-center gap-1">
                    {item.category && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-zinc-800 text-slate-800 dark:text-zinc-200 border border-slate-200/80 dark:border-zinc-700">
                            {item.category}
                        </span>
                    )}
                    {(item.subGenres || []).slice(0, 2).map((sg) => (
                        <span
                            key={sg}
                            className="px-1.5 py-0.5 rounded text-[9.5px] font-medium bg-[#FAF9F5] dark:bg-zinc-800/70 text-slate-600 dark:text-zinc-300 border border-slate-200/60 dark:border-zinc-700/60 truncate max-w-[125px]"
                        >
                            {sg}
                        </span>
                    ))}
                    {(item.languages || []).slice(0, 2).map((lang) => (
                        <span
                            key={lang}
                            className="px-1.5 py-0.5 rounded text-[9.5px] font-medium bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 border border-amber-200/60"
                        >
                            {lang}
                        </span>
                    ))}
                    {item.city && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9.5px] font-medium bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300 border border-emerald-200/60">
                            <MapPinIcon className="w-2.5 h-2.5 text-emerald-600" />
                            {item.city}
                        </span>
                    )}
                </div>

                {/* Part 1: Contact Strip */}
                <div className="pt-1.5 border-t border-slate-100 dark:border-zinc-800/80 flex flex-col gap-1">
                    {item.primaryEmail ? (
                        <div className="flex items-center justify-between gap-1">
                            <a
                                href={`mailto:${item.primaryEmail}`}
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-800 dark:text-zinc-200 hover:underline truncate"
                            >
                                <MailIcon className="w-3 h-3 text-emerald-600 shrink-0" />
                                <span className="truncate">{item.primaryEmail}</span>
                            </a>
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onCopy(item.primaryEmail!, `tree-email-${item.queueId}`, "email");
                                }}
                                className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer shrink-0"
                                title="Copy email"
                            >
                                {copiedKey === `tree-email-${item.queueId}` ? (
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
                            className="inline-flex items-center gap-1 text-[10.5px] font-medium text-amber-700 dark:text-amber-300 hover:underline truncate"
                        >
                            <MessageSquareIcon className="w-3 h-3 shrink-0" />
                            <span className="truncate">Rep: {item.collabHandle}</span>
                        </a>
                    ) : (
                        <span className="text-[10.5px] text-slate-400">
                            {isPending || isProcessing ? "Hydrating contact..." : "IG DM Only"}
                        </span>
                    )}

                    {(item.whatsappNumber || item.phoneNumber || item.agencyName) && (
                        <div className="flex items-center flex-wrap gap-2 text-[10px] text-slate-500 dark:text-zinc-400">
                            {(item.whatsappNumber || item.phoneNumber) && (
                                <span className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400 font-medium">
                                    <PhoneIcon className="w-2.5 h-2.5" />
                                    {item.whatsappNumber || item.phoneNumber}
                                </span>
                            )}
                            {item.agencyName && (
                                <span className="inline-flex items-center gap-0.5 text-indigo-700 dark:text-indigo-300 truncate max-w-[140px]">
                                    <Building2Icon className="w-2.5 h-2.5 shrink-0" />
                                    <span className="truncate">{item.agencyName}</span>
                                </span>
                            )}
                        </div>
                    )}
                </div>

                {/* Action Footer: Branch into Sub-Family + Intake Link + Drawer */}
                <div className="pt-1.5 mt-auto flex items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1">
                        {isSubParent ? (
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    toggleCollapse(node.handle);
                                }}
                                className="h-6 px-2 rounded-md bg-[#5E43EC]/10 hover:bg-[#5E43EC]/20 text-[#5E43EC] dark:text-violet-300 text-[10.5px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                                {isCollapsed ? (
                                    <ChevronRightIcon className="w-3 h-3" />
                                ) : (
                                    <ChevronDownIcon className="w-3 h-3" />
                                )}
                                <span>
                                    {node.children.length} L{node.depth + 1} kids
                                </span>
                            </button>
                        ) : (
                            <button
                                type="button"
                                disabled={expandingHandle === item.cleanHandle}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onExpandBranch(item.cleanHandle, node.depth);
                                }}
                                className="h-6 px-2 rounded-md border border-slate-200 dark:border-zinc-700 bg-[#FAF9F5] dark:bg-zinc-800 hover:bg-[#FFE600] hover:text-slate-950 hover:border-black/15 text-[10.5px] font-semibold text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                                title={`Spawn L${node.depth + 1} lookalike sub-family under @${item.cleanHandle}`}
                            >
                                <SparklesIcon className="w-2.5 h-2.5 text-amber-500" />
                                <span>{expandingHandle === item.cleanHandle ? "Branching..." : `Branch → L${node.depth + 1}`}</span>
                            </button>
                        )}
                    </div>

                    <div className="flex items-center gap-1">
                        {item.intakeUrl && (
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onCopy(item.intakeUrl!, `tree-form-${item.queueId}`, "intake form link");
                                }}
                                className="h-6 px-1.5 rounded border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-500 dark:text-zinc-400 inline-flex items-center gap-0.5 text-[10px] cursor-pointer"
                                title="Copy {{form_link}}"
                            >
                                {copiedKey === `tree-form-${item.queueId}` ? (
                                    <CheckIcon className="w-3 h-3 text-emerald-600" />
                                ) : (
                                    <Link2Icon className="w-3 h-3" />
                                )}
                            </button>
                        )}
                        {item.creatorId && (
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenDrawer(item);
                                }}
                                className="h-6 px-1.5 rounded border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-600 dark:text-zinc-300 inline-flex items-center gap-0.5 text-[10px] font-medium cursor-pointer"
                                title="Inspect full AI Dossier"
                            >
                                <EyeIcon className="w-3 h-3" />
                            </button>
                        )}
                    </div>
                </div>
            </div>
        );
    };

    const renderChildrenBranch = (parentNode: TreeNode) => {
        const isCollapsed = collapsedNodes.has(parentNode.handle);
        if (isCollapsed || parentNode.children.length === 0) return null;

        const childDepth = parentNode.depth + 1;
        const theme = getDepthTheme(childDepth);
        const pageSize = branchPageSizes[parentNode.handle] || 24;

        // Separate children that have their OWN sub-branches vs leaf children so sub-families flow cleanly!
        const branchedChildren = parentNode.children.filter((c) => c.children.length > 0);
        const leafChildren = parentNode.children.filter((c) => c.children.length === 0);
        const visibleLeaves = leafChildren.slice(0, pageSize);
        const remainingLeaves = Math.max(0, leafChildren.length - visibleLeaves.length);

        return (
            <div className="relative pl-5 md:pl-8 mt-3">
                {/* Vertical Family Connector Trunk */}
                <div className={`absolute left-2 md:left-3.5 top-0 bottom-3 w-[2px] rounded-full ${theme.connector}`} />

                {/* Generation Header Pill */}
                <div className="relative flex items-center gap-2 mb-3">
                    <div className={`absolute -left-3 md:-left-4.5 top-1/2 -translate-y-1/2 w-3 md:w-4.5 h-[2px] ${theme.connector}`} />
                    <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10.5px] font-bold ${theme.badge}`}>
                        <GitForkIcon className="w-3 h-3" />
                        <span>{theme.label}</span>
                        <span className="opacity-75 font-semibold">
                            · {parentNode.children.length} from @{parentNode.handle}
                        </span>
                    </span>
                </div>

                {/* 1. Branched Sub-Families First (Each expands recursively into its own nested tree!) */}
                {branchedChildren.length > 0 && (
                    <div className="space-y-4 mb-4">
                        {branchedChildren.map((child) => (
                            <div key={child.handle} className="relative">
                                {/* Horizontal Elbow Connector to Sub-Parent */}
                                <div className={`absolute -left-3 md:-left-4.5 top-7 w-3 md:w-4.5 h-[2px] ${theme.connector}`} />
                                <div className="max-w-md">{renderLeafCard(child, true)}</div>
                                {renderChildrenBranch(child)}
                            </div>
                        ))}
                    </div>
                )}

                {/* 2. Leaf Sibling Nodes Grid */}
                {visibleLeaves.length > 0 && (
                    <div className="relative">
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                            {visibleLeaves.map((leaf) => (
                                <div key={leaf.item?.queueId || leaf.handle} className="relative">
                                    {/* Subtle top branch notch */}
                                    <div className={`hidden sm:block absolute -top-1.5 left-6 w-2 h-1.5 rounded-t-sm ${theme.connector} opacity-60`} />
                                    {renderLeafCard(leaf, false)}
                                </div>
                            ))}
                        </div>

                        {remainingLeaves > 0 && (
                            <div className="mt-3 flex items-center">
                                <button
                                    type="button"
                                    onClick={() => showMoreChildren(parentNode.handle)}
                                    className="h-8 px-3.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-[#FAF9F5] dark:hover:bg-zinc-800 text-xs font-semibold text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1.5 shadow-2xs cursor-pointer"
                                >
                                    <span>+ Show {Math.min(24, remainingLeaves)} more L{childDepth} lookalikes</span>
                                    <span className="text-slate-400">({remainingLeaves} remaining)</span>
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>
        );
    };

    return (
        <div
            className="flex-1 overflow-auto p-4 md:p-5 bg-[#FAF9F5]/70 dark:bg-[#0e0e10]"
            style={{
                backgroundImage: "radial-gradient(rgba(148, 163, 184, 0.22) 1px, transparent 1px)",
                backgroundSize: "18px 18px",
            }}
        >
            {/* Family Map Legend & Tree Controls */}
            <div className="flex items-center justify-between flex-wrap gap-2 mb-4 px-3 py-2 rounded-xl bg-white/95 dark:bg-zinc-900/95 border border-slate-200/80 dark:border-zinc-800 shadow-2xs backdrop-blur">
                <div className="flex items-center flex-wrap gap-2 text-[11px]">
                    <span className="font-bold text-slate-800 dark:text-zinc-200 flex items-center gap-1.5">
                        <GitForkIcon className="w-3.5 h-3.5 text-[#5E43EC]" />
                        Genealogy Flow:
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-[#FFE600] text-slate-950 font-bold text-[10px]">
                        L0 Root Seed
                    </span>
                    <span className="text-slate-400">→</span>
                    <span className="px-2 py-0.5 rounded-full bg-[#5E43EC]/10 text-[#5E43EC] dark:text-violet-300 font-semibold text-[10px]">
                        L1 Lookalikes
                    </span>
                    <span className="text-slate-400">→</span>
                    <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 font-semibold text-[10px]">
                        L2 Sub-Family
                    </span>
                    <span className="text-slate-400">→</span>
                    <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 font-semibold text-[10px]">
                        L3 Deep
                    </span>
                    {isRunning && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-semibold">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-ping" />
                            Growing Live
                        </span>
                    )}
                </div>

                <div className="flex items-center gap-1.5">
                    <button
                        type="button"
                        onClick={expandAll}
                        className="h-7 px-2.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 text-[11px] font-medium text-slate-600 dark:text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                        <Maximize2Icon className="w-3 h-3" />
                        <span>Expand All</span>
                    </button>
                    <button
                        type="button"
                        onClick={collapseAll}
                        className="h-7 px-2.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 text-[11px] font-medium text-slate-600 dark:text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                        <Minimize2Icon className="w-3 h-3" />
                        <span>Collapse All</span>
                    </button>
                </div>
            </div>

            {/* Root Family Trees */}
            <div className="space-y-6">
                {roots.map((root) => {
                    const isCollapsed = collapsedNodes.has(root.handle);
                    const rootItem = root.item;
                    const meta = root.branchMeta;
                    const totalHydrated = meta ? meta.completed : root.hydratedDescendants;
                    const totalEmails = meta ? meta.withEmail : root.emailDescendants;
                    const totalQueued = meta ? meta.totalQueued : root.totalDescendants;

                    return (
                        <div
                            key={root.handle}
                            className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white/80 dark:bg-zinc-950/70 p-4 shadow-xs backdrop-blur-xs"
                        >
                            {/* L0 Root Seed Hero Card */}
                            <div
                                onClick={() => {
                                    if (rootItem?.creatorId) onOpenDrawer(rootItem);
                                }}
                                className={`rounded-xl border-2 border-slate-900 dark:border-[#FFE600]/80 bg-slate-900 text-white p-3.5 flex items-center justify-between flex-wrap gap-3 shadow-sm ${
                                    rootItem?.creatorId ? "cursor-pointer hover:bg-slate-800/95 transition-colors" : ""
                                }`}
                            >
                                <div className="flex items-center gap-3 min-w-0">
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            toggleCollapse(root.handle);
                                        }}
                                        className="size-7 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center shrink-0 cursor-pointer"
                                        title={isCollapsed ? "Expand family branch" : "Collapse family branch"}
                                    >
                                        {isCollapsed ? (
                                            <ChevronRightIcon className="w-4 h-4 text-[#FFE600]" />
                                        ) : (
                                            <ChevronDownIcon className="w-4 h-4 text-[#FFE600]" />
                                        )}
                                    </button>

                                    <div className="size-11 rounded-full bg-gradient-to-tr from-[#FFE600] via-amber-400 to-[#5E43EC] p-0.5 shrink-0">
                                        <div className="size-full bg-slate-900 rounded-full flex items-center justify-center font-bold text-sm text-white overflow-hidden relative">
                                            <span>{(rootItem?.name || root.handle)[0]?.toUpperCase() || "R"}</span>
                                            {rootItem?.avatarUrl && (
                                                <img
                                                    src={rootItem.avatarUrl}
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
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className="px-2 py-0.5 rounded-md bg-[#FFE600] text-slate-950 text-[10px] font-extrabold tracking-wide">
                                                ROOT · L0
                                            </span>
                                            <span className="font-bold text-sm text-white truncate">
                                                {rootItem?.name || `@${root.handle}`}
                                            </span>
                                            <a
                                                href={`https://www.instagram.com/${root.handle}/`}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                onClick={(e) => e.stopPropagation()}
                                                className="text-xs text-slate-300 hover:text-[#FFE600] inline-flex items-center gap-0.5"
                                            >
                                                <span>@{root.handle}</span>
                                                <ExternalLinkIcon className="w-3 h-3" />
                                            </a>
                                            {rootItem?.category && (
                                                <span className="px-2 py-0.5 rounded-full bg-white/10 text-slate-200 text-[10px] font-semibold">
                                                    {rootItem.category}
                                                </span>
                                            )}
                                        </div>

                                        <div className="flex items-center flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-300 mt-1">
                                            {rootItem?.followersCount ? (
                                                <span className="font-semibold text-white">
                                                    {formatNumber(rootItem.followersCount)} followers
                                                </span>
                                            ) : null}
                                            <span className="inline-flex items-center gap-1">
                                                <UsersIcon className="w-3 h-3 text-[#FFE600]" />
                                                <strong className="text-white">{root.children.length}</strong> visible children
                                                {totalQueued > root.children.length ? ` (${totalQueued} total discovered)` : ""}
                                            </span>
                                            <span className="text-emerald-400 font-semibold">
                                                {totalHydrated} hydrated · {totalEmails} emails
                                            </span>
                                            {meta?.provider && (
                                                <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.2 rounded bg-white/10 text-slate-300">
                                                    via {meta.provider}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </div>

                                <div className="flex items-center gap-2">
                                    {rootItem?.creatorId && (
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onOpenDrawer(rootItem);
                                            }}
                                            className="h-7 px-2.5 rounded-md bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                                        >
                                            <EyeIcon className="w-3 h-3" />
                                            <span>Inspect Root</span>
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Recursive Family Branches (L1 -> L2 -> L3) */}
                            {renderChildrenBranch(root)}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
