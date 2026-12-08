import React, { useState, useEffect, useCallback, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
    SearchIcon,
    FilterIcon,
    DownloadIcon,
    UploadIcon,
    RefreshCcwIcon,
    ExternalLinkIcon,
    CopyIcon,
    MailIcon,
    PhoneIcon,
    CheckIcon,
    SparklesIcon,
    VideoIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    XIcon,
    MoreHorizontalIcon,
    CheckCircle2Icon,
    LayersIcon,
    MapPinIcon,
    EyeIcon,
    ClockIcon,
    SendIcon,
} from "lucide-react";
import toast from "react-hot-toast";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { authHeaders } from "@/lib/api/standaloneMock";
import { useAppStore } from "@/stores";
import CreatorDetailDrawer from "./CreatorDetailDrawer";

export default function CreatorsTable() {
    const { pathname } = useLocation();
    const currentOrganization = useAppStore((s) => s.currentOrganization);
    const isNoddMenWorkspace =
        currentOrganization?.id === "org_nodd_men" || pathname.startsWith("/app/nodd-men");
    const [creators, setCreators] = useState<any[]>([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [limit] = useState(50);
    const [loading, setLoading] = useState(true);

    const [searchParams] = useSearchParams();

    // Filters
    const [search, setSearch] = useState(searchParams.get("search") || "");
    const [debouncedSearch, setDebouncedSearch] = useState(searchParams.get("search") || "");
    const [category, setCategory] = useState(searchParams.get("category") || "all");
    const [subGenre, setSubGenre] = useState(searchParams.get("subGenre") || "all");
    const [languageFilter, setLanguageFilter] = useState(searchParams.get("language") || "all");
    const [cityFilter, setCityFilter] = useState(searchParams.get("city") || "all");
    const [agencyFilter, setAgencyFilter] = useState(searchParams.get("agency") || "all");
    const [brandFilter, setBrandFilter] = useState(searchParams.get("brand") || "all");
    const [tier, setTier] = useState<string>(searchParams.get("tier") || "all");
    const [intakeStatus, setIntakeStatus] = useState<string>(searchParams.get("intakeStatus") || "all");
    const [channel, setChannel] = useState<string>(searchParams.get("channel") || "all");
    const [source, setSource] = useState<string>(searchParams.get("source") || "all");
    const [discoveryChannel, setDiscoveryChannel] = useState<string>(searchParams.get("discoveryChannel") || "all");
    const [emailSource, setEmailSource] = useState<string>(searchParams.get("emailSource") || "all");
    const [sortBy, setSortBy] = useState<string>("default");
    const [reverse, setReverse] = useState(false);
    const [verifiedIndianOnly, setVerifiedIndianOnly] = useState<boolean>(true);
    const [moreFiltersOpen, setMoreFiltersOpen] = useState<boolean>(false);

    // Live Creator Scout Engine states
    const [scoutPanelOpen, setScoutPanelOpen] = useState(false);
    const [batchModalOpen, setBatchModalOpen] = useState(false);
    const [scoutInput, setScoutInput] = useState("");
    const [scoutBrand, setScoutBrand] = useState("");
    const [scoutCategory, setScoutCategory] = useState("all");
    const [scoutSearchEngine, setScoutSearchEngine] = useState<"both" | "instagram" | "google">("both");
    const [dbBrandSuggestions, setDbBrandSuggestions] = useState<Array<{ name: string; domain: string | null; categoryKey: string | null; totalContacts: number; creatorCount: number }>>([]);
    const [brandDropdownOpen, setBrandDropdownOpen] = useState(false);
    const [batchUrlsText, setBatchUrlsText] = useState("");
    const [isScouting, setIsScouting] = useState(false);
    const [scoutStepText, setScoutStepText] = useState("");
    const [syncingRowId, setSyncingRowId] = useState<string | null>(null);

    // Selected rows
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

    // Drawer state
    const [selectedCreator, setSelectedCreator] = useState<any | null>(null);

    // Facets / Aggregation counts
    const [facets, setFacets] = useState<any>({
        categories: [],
        brands: [],
        tiers: [],
        statuses: [],
        overview: { total: 6445, emailReady: 4111, whatsappReady: 488, enriched: 43, referredCount: 1, newSignupsCount: 1, insightsReadyCount: 4 },
    });

    // Debounce search (snappy 200ms)
    useEffect(() => {
        const handler = setTimeout(() => {
            setDebouncedSearch(search);
            setPage(1);
        }, 200);
        return () => clearTimeout(handler);
    }, [search]);

    // Fetch Facets once
    const fetchFacets = useCallback(async () => {
        try {
            const res = await fetch("/api/creators/facets", { headers: authHeaders() });
            if (res.ok) {
                const data = await res.json();
                setFacets(data);
            }
        } catch {
            // graceful fallback
        }
    }, []);

    useEffect(() => {
        fetchFacets();
    }, [fetchFacets]);

    // Fetch Paginated Creators (fast DB search: autoScout=false during typing)
    const fetchCreators = useCallback(async () => {
        setLoading(true);
        try {
            const params = new URLSearchParams({
                search: debouncedSearch,
                category: category === "all" ? "" : category,
                subGenre: subGenre === "all" ? "" : subGenre,
                language: languageFilter === "all" ? "" : languageFilter,
                city: cityFilter === "all" ? "" : cityFilter,
                agency: agencyFilter === "all" ? "" : agencyFilter,
                brand: brandFilter === "all" ? "" : brandFilter,
                tier: tier === "all" ? "" : tier,
                intakeStatus: intakeStatus === "all" ? "" : intakeStatus,
                channel: channel === "all" ? "" : channel,
                source: source === "all" ? "" : source,
                discoveryChannel: discoveryChannel === "all" ? "" : discoveryChannel,
                emailSource: emailSource === "all" ? "" : emailSource,
                sortBy,
                reverse: reverse ? "true" : "false",
                verifiedIndianOnly: verifiedIndianOnly ? "true" : "false",
                limit: String(limit),
                offset: String((page - 1) * limit),
            });

            const res = await fetch(`/api/creators?${params.toString()}`, {
                headers: authHeaders(),
            });
            if (res.ok) {
                const data = await res.json();
                setCreators(data.creators || []);
                setTotal(data.total || 0);
            }
        } catch (err: any) {
            toast.error("Failed to fetch creators database");
        } finally {
            setLoading(false);
        }
    }, [debouncedSearch, category, subGenre, languageFilter, cityFilter, agencyFilter, brandFilter, tier, intakeStatus, channel, source, discoveryChannel, emailSource, sortBy, reverse, verifiedIndianOnly, page, limit]);

    // Fetch Live Brand Suggestions from Contacts DB (15,117+ brands) + Creator DB
    useEffect(() => {
        if (!scoutPanelOpen && !brandDropdownOpen) return;
        const timer = setTimeout(async () => {
            try {
                const res = await fetch(`/api/creators/brands?q=${encodeURIComponent(scoutBrand)}&limit=15`, {
                    headers: authHeaders(),
                });
                if (res.ok) {
                    const data = await res.json();
                    setDbBrandSuggestions(data.brands || []);
                }
            } catch {
                // ignore
            }
        }, 160);
        return () => clearTimeout(timer);
    }, [scoutBrand, scoutPanelOpen, brandDropdownOpen]);

    // Live Scout & Auto-Store Handler (Single Handle/URL/Reel, Brand Discovery, or Batch URLs)
    const runLiveScout = async (opts?: { customInput?: string; customUrls?: string[]; customBrand?: string; customCategory?: string; customEngine?: "both" | "instagram" | "google" }) => {
        if (isScouting) return;
        const inputVal = (opts?.customInput ?? scoutInput).trim();
        const brandVal = (opts?.customBrand ?? scoutBrand).trim();
        const catVal = opts?.customCategory ?? (category !== "all" ? category : scoutCategory);
        const engineVal = opts?.customEngine ?? scoutSearchEngine;
        const urlsList = opts?.customUrls || [];

        if (!inputVal && !brandVal && urlsList.length === 0) {
            toast.error("Enter an @handle, Instagram Reel/Profile URL, or Brand name to scout.");
            return;
        }

        setIsScouting(true);
        const engineLabel = engineVal === "instagram" ? "Instagram Profile Search" : engineVal === "google" ? "Google Reel Video Search" : "Instagram + Google Search";
        setScoutStepText(`1/4 Running ${engineLabel} & resolving handles/Reel shortcodes...`);
        const stepTimer1 = setTimeout(() => setScoutStepText("2/4 Verifying Indian creator authenticity & filtering out brand store accounts..."), 1100);
        const stepTimer2 = setTimeout(() => setScoutStepText("3/4 Deep mining Bio, Linktree & Serper talent agency contacts..."), 2400);
        const stepTimer3 = setTimeout(() => setScoutStepText("4/4 Auto-storing creator & generating intake form link..."), 3600);

        try {
            const res = await fetch("/api/creators/scout", {
                method: "POST",
                headers: { ...authHeaders(), "Content-Type": "application/json" },
                body: JSON.stringify({
                    input: inputVal || undefined,
                    urls: urlsList.length > 0 ? urlsList : undefined,
                    brand: brandVal || undefined,
                    category: catVal && catVal !== "all" ? catVal : undefined,
                    searchEngine: engineVal,
                    limit: 15,
                }),
            });
            const data = await res.json();
            if (!res.ok || data.status === "error") {
                throw new Error(data.message || "Could not scout creator from provided input.");
            }
            const found: any[] = data.creators || [];
            if (found.length > 0) {
                toast.success(
                    `Scouted & auto-stored ${found.length} creator${found.length === 1 ? "" : "s"} (${data.emailReadyCount || 0} with verified email)!`
                );
                // Prepend newly scouted creators to current view and refresh facets
                setCreators((prev) => {
                    const existingIds = new Set(found.map((f) => f.id));
                    return [...found, ...prev.filter((p) => !existingIds.has(p.id))];
                });
                fetchFacets();
                if (found.length === 1) {
                    setSelectedCreator(found[0]);
                }
                setScoutInput("");
                setBatchModalOpen(false);
                setBatchUrlsText("");
            } else {
                toast.error("No new creators found for that query.");
            }
        } catch (err: any) {
            toast.error(err?.message || "Live scouting failed");
        } finally {
            clearTimeout(stepTimer1);
            clearTimeout(stepTimer2);
            clearTimeout(stepTimer3);
            setIsScouting(false);
            setScoutStepText("");
        }
    };

    // On-Demand Row Insights & Contact Sync (Post-Facebook Approval / When Required)
    const syncRowInsights = async (creator: any, e: React.MouseEvent) => {
        e.stopPropagation();
        if (syncingRowId) return;
        setSyncingRowId(creator.id);
        try {
            const res = await fetch(`/api/creators/${encodeURIComponent(creator.id)}/sync-instagram`, {
                method: "POST",
                headers: { ...authHeaders(), "Content-Type": "application/json" },
                body: JSON.stringify({ handle: creator.handle }),
            });
            if (!res.ok) throw new Error("Failed to fetch insights");
            const data = await res.json();
            const updated = data.creator;
            if (updated) {
                setCreators((prev) =>
                    prev.map((c) =>
                        c.id === creator.id
                            ? {
                                  ...c,
                                  ...updated,
                                  engagementRatePct: updated.instagramInsights?.engagementRatePct ?? c.engagementRatePct,
                                  avgLikes: updated.instagramInsights?.avgLikes ?? c.avgLikes,
                                  avgReelViews: updated.instagramInsights?.avgReelViews ?? c.avgReelViews,
                                  scoutFitScore: updated.instagramInsights?.scoutFitScore ?? c.scoutFitScore,
                              }
                            : c
                    )
                );
            }
            toast.success(`Fetched live insights & contacts for ${creator.handle}!`);
        } catch {
            toast.error(`Could not refresh insights for ${creator.handle}`);
        } finally {
            setSyncingRowId(null);
        }
    };

    useEffect(() => {
        fetchCreators();
    }, [fetchCreators]);

    // Selection handlers
    const toggleSelect = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        const next = new Set(selectedIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setSelectedIds(next);
    };

    const toggleSelectAll = () => {
        if (selectedIds.size === creators.length && creators.length > 0) {
            setSelectedIds(new Set());
        } else {
            setSelectedIds(new Set(creators.map((c) => c.id)));
        }
    };

    // Quick action: Copy intake link
    const copyIntakeLink = (creator: any, e: React.MouseEvent) => {
        e.stopPropagation();
        const url = `${window.location.origin}/creator/intake/${creator.intakeToken || creator.id}`;
        navigator.clipboard.writeText(url);
        toast.success(`Copied intake link for ${creator.handle}`);
    };

    // Export selected or all to CSV
    const exportCsv = () => {
        const rowsToExport = creators.filter((c) => selectedIds.has(c.id));
        const target = rowsToExport.length > 0 ? rowsToExport : creators;

        const headers = ["Handle", "Full Name", "Category", "Followers", "Email", "WhatsApp", "PIN Code", "City", "Intake Status", "Intake URL"];
        const csvContent = [
            headers.join(","),
            ...target.map((c) =>
                [
                    `"${c.handle}"`,
                    `"${(c.fullName || "").replace(/"/g, '""')}"`,
                    `"${c.category}"`,
                    `"${c.followersRaw}"`,
                    `"${c.primaryEmail || ""}"`,
                    `"${c.whatsappNumber || c.phone || ""}"`,
                    `"${c.pincode || ""}"`,
                    `"${c.city || ""}"`,
                    `"${c.intakeStatus}"`,
                    `"${window.location.origin}/creator/intake/${c.intakeToken || c.id}"`,
                ].join(",")
            ),
        ].join("\n");

        const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.setAttribute("download", `TBM_Creators_Export_${new Date().toISOString().slice(0, 10)}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        toast.success(`Exported ${target.length} creator records!`);
    };

    const navigate = useNavigate();

    const launchCampaignWithCreators = (list?: any[]) => {
        const rawList = list || (selectedIds.size > 0 ? creators.filter((c) => selectedIds.has(c.id)) : []);
        const withEmail = rawList.filter((c) => Boolean(c.primaryEmail));
        if (rawList.length > 0 && withEmail.length === 0) {
            toast.error("Selected creators do not have email addresses on file.");
            return;
        }
        if (withEmail.length > 0) {
            const origin = window.location.origin;
            const drafts = withEmail.map((c) => {
                const cleanHandle = (c.handle || "").replace(/^@/, "").trim();
                const fullName = (c.fullName || cleanHandle || "").trim();
                const parts = fullName.split(/\s+/);
                const token = c.intakeToken || c.id;
                return {
                    id: c.id,
                    email: c.primaryEmail,
                    first_name: parts[0] || cleanHandle,
                    last_name: parts.slice(1).join(" "),
                    company: cleanHandle ? `@${cleanHandle}` : "",
                    role: c.category || "Creator",
                    handle: cleanHandle ? `@${cleanHandle}` : "",
                    category: c.category || "Creator",
                    followers: c.followersRaw || "",
                    intake_token: token,
                    form_link: `${origin}/creator/intake/${token}`,
                    intake_link: `${origin}/creator/intake/${token}`,
                    source: "database" as const,
                };
            });
            try {
                sessionStorage.setItem("tbm_preselected_creators", JSON.stringify(drafts));
            } catch {}
            toast.success(`Queued ${drafts.length} creator${drafts.length === 1 ? "" : "s"} for campaign!`);
        } else if (category !== "all") {
            try {
                sessionStorage.setItem("tbm_preselected_creator_category", category);
            } catch {}
        }
        navigate("/app/creators/campaigns?new=1");
    };

    const totalPages = Math.ceil(total / limit);

    return (
        <div className="flex-1 flex flex-col min-h-0 bg-[#FAF9F5]">
            {/* Crisp Editorial Executive Header */}
            <div className="px-5 py-3.5 border-b border-stone-200/90 bg-white flex items-center justify-between flex-wrap gap-3 shrink-0">
                <div className="min-w-0">
                    <div className="flex items-center gap-2.5 flex-wrap">
                        <h1 className="font-editorial text-[22px] md:text-[24px] font-normal tracking-tight text-slate-950 leading-none">
                            Creators Database
                        </h1>
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border border-stone-200/90 bg-[#FAF9F5] text-slate-600 tabular-nums">
                            <span className="size-1.5 rounded-full bg-emerald-500" />
                            {facets.overview.total.toLocaleString()} indexed
                        </span>
                    </div>
                    <p className="text-[12px] text-slate-500 mt-1">
                        Verified Indian creator roster · live-scout any Instagram handle, Reel URL, or brand on demand
                    </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                    <button
                        type="button"
                        onClick={() => setScoutPanelOpen(!scoutPanelOpen)}
                        className={`h-8 px-3 rounded-md border text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                            scoutPanelOpen
                                ? "bg-[#18181B] text-white border-[#18181B]"
                                : "bg-white text-slate-700 border-stone-200/90 hover:border-stone-400"
                        }`}
                    >
                        <SparklesIcon className="w-3.5 h-3.5" />
                        <span>{scoutPanelOpen ? "Hide Live Scout" : "Live Scout"}</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => setBatchModalOpen(true)}
                        className="h-8 px-2.5 rounded-md border border-stone-200/90 bg-white text-slate-700 hover:border-stone-400 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                        <UploadIcon className="w-3.5 h-3.5 text-slate-500" />
                        <span>Batch Ingest</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            fetchCreators();
                            fetchFacets();
                        }}
                        className="h-8 px-2.5 rounded-md border border-stone-200/90 bg-white text-slate-700 hover:border-stone-400 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                        <RefreshCcwIcon className={`w-3.5 h-3.5 text-slate-500 ${loading ? "animate-spin" : ""}`} />
                        <span>Refresh</span>
                    </button>
                    <button
                        type="button"
                        onClick={exportCsv}
                        className="h-8 px-3 rounded-md border border-stone-200/90 bg-white text-slate-700 hover:border-stone-400 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                        <DownloadIcon className="w-3.5 h-3.5 text-slate-500" />
                        <span>Export CSV</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => launchCampaignWithCreators()}
                        className="h-8 px-3 rounded-md bg-[#FFE600] hover:bg-[#F2DC00] text-slate-950 border border-black/10 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer tabular-nums"
                    >
                        <SendIcon className="w-3.5 h-3.5" />
                        <span>{selectedIds.size > 0 ? `Campaign (${selectedIds.size})` : "New Campaign"}</span>
                    </button>
                </div>
            </div>

            {/* Unified KPI Strip + Collapsible Live Scout + Streamlined Command & Filter Bar */}
            <div className="px-5 py-3.5 border-b border-stone-200/90 bg-[#FAF9F5] space-y-3 shrink-0">
                {/* Collapsible Live Creator Scout Panel */}
                <AnimatePresence>
                    {scoutPanelOpen && (
                        <motion.div
                            initial={{ opacity: 0, y: -6 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -6 }}
                            transition={{ duration: 0.2 }}
                            className="p-4 rounded-2xl border border-stone-200/90 bg-white space-y-3"
                        >
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div>
                                    <h2 className="text-[13px] font-semibold text-slate-950 flex items-center gap-1.5">
                                        <SparklesIcon className="w-3.5 h-3.5 text-slate-600" />
                                        <span>Live Instagram + Google Reel Scout</span>
                                    </h2>
                                    <p className="text-[11.5px] text-slate-500 mt-0.5">
                                        Paste any @handle, Reel URL, or search any brand across 15,117+ DB brands to discover and auto-store verified Indian creators.
                                    </p>
                                </div>
                                <div className="inline-flex items-center gap-0.5 rounded-lg border border-stone-200/90 bg-[#FAF9F5] p-0.5 text-[11px]">
                                    {[
                                        { id: "both" as const, label: "Instagram + Google" },
                                        { id: "instagram" as const, label: "Instagram" },
                                        { id: "google" as const, label: "Google Reels" },
                                    ].map((mode) => (
                                        <button
                                            key={mode.id}
                                            type="button"
                                            onClick={() => setScoutSearchEngine(mode.id)}
                                            className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                                                scoutSearchEngine === mode.id
                                                    ? "bg-[#18181B] text-white"
                                                    : "text-slate-600 hover:text-slate-950"
                                            }`}
                                        >
                                            {mode.label}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-end">
                                <div className="md:col-span-4">
                                    <label className="text-[11px] font-medium text-slate-600 block mb-1">
                                        Instagram @Handle, Profile URL, or Reel URL
                                    </label>
                                    <input
                                        type="text"
                                        value={scoutInput}
                                        onChange={(e) => setScoutInput(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") runLiveScout();
                                        }}
                                        placeholder="e.g. @itistanyasingh or instagram.com/reel/..."
                                        className="w-full h-8 px-3 rounded-md border border-stone-200/90 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-stone-400"
                                    />
                                </div>
                                <div className="md:col-span-4 relative">
                                    <label className="text-[11px] font-medium text-slate-600 flex items-center justify-between mb-1">
                                        <span>Brand / Keyword (15,117+ DB Brands)</span>
                                    </label>
                                    <input
                                        type="text"
                                        value={scoutBrand}
                                        onFocus={() => setBrandDropdownOpen(true)}
                                        onBlur={() => setTimeout(() => setBrandDropdownOpen(false), 180)}
                                        onChange={(e) => {
                                            setScoutBrand(e.target.value);
                                            setBrandDropdownOpen(true);
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                                setBrandDropdownOpen(false);
                                                runLiveScout();
                                            }
                                        }}
                                        placeholder="Search DB brands or type any new brand..."
                                        className="w-full h-8 px-3 rounded-md border border-stone-200/90 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-stone-400"
                                    />
                                    {brandDropdownOpen && (dbBrandSuggestions.length > 0 || scoutBrand.trim()) && (
                                        <div className="absolute z-40 left-0 right-0 top-full mt-1 max-h-60 overflow-y-auto rounded-xl border border-stone-200/90 bg-white shadow-lg divide-y divide-stone-100 text-xs">
                                            {scoutBrand.trim() && !dbBrandSuggestions.some((b) => b.name.toLowerCase() === scoutBrand.trim().toLowerCase()) && (
                                                <button
                                                    type="button"
                                                    onMouseDown={(e) => {
                                                        e.preventDefault();
                                                        setBrandDropdownOpen(false);
                                                        runLiveScout({ customBrand: scoutBrand.trim() });
                                                    }}
                                                    className="w-full px-3 py-2 text-left hover:bg-[#FAF9F5] flex items-center justify-between gap-2 cursor-pointer"
                                                >
                                                    <span className="font-semibold text-slate-950">
                                                        Scout New Brand: &ldquo;{scoutBrand.trim()}&rdquo;
                                                    </span>
                                                    <span className="text-[10.5px] text-slate-500 font-medium">
                                                        Live IG + Google
                                                    </span>
                                                </button>
                                            )}
                                            {dbBrandSuggestions.map((b) => (
                                                <button
                                                    key={b.name}
                                                    type="button"
                                                    onMouseDown={(e) => {
                                                        e.preventDefault();
                                                        setScoutBrand(b.name);
                                                        setBrandDropdownOpen(false);
                                                    }}
                                                    className="w-full px-3 py-1.5 text-left hover:bg-[#FAF9F5] flex items-center justify-between gap-2 cursor-pointer"
                                                >
                                                    <div className="truncate">
                                                        <span className="font-medium text-slate-900">{b.name}</span>
                                                        {b.domain && (
                                                            <span className="ml-1.5 text-[10.5px] text-slate-400">({b.domain})</span>
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-2 shrink-0 text-[10.5px] tabular-nums">
                                                        {b.creatorCount > 0 && (
                                                            <span className="text-emerald-700 font-medium">
                                                                {b.creatorCount} creators
                                                            </span>
                                                        )}
                                                        {b.totalContacts > 0 && (
                                                            <span className="text-slate-400">
                                                                {b.totalContacts} contacts
                                                            </span>
                                                        )}
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </div>
                                <div className="md:col-span-2">
                                    <label className="text-[11px] font-medium text-slate-600 block mb-1">
                                        Vertical Category
                                    </label>
                                    <select
                                        value={scoutCategory}
                                        onChange={(e) => setScoutCategory(e.target.value)}
                                        className="w-full h-8 px-2.5 rounded-md border border-stone-200/90 bg-white text-xs font-medium text-slate-800 cursor-pointer"
                                    >
                                        {[
                                            "Skincare",
                                            "Beauty",
                                            "Fashion",
                                            "Lifestyle",
                                            "Tech",
                                            "Food Blogger",
                                            "Chef / Home Chef",
                                            "Fitness",
                                            "Finance",
                                            "Trading & Stock Market",
                                            "Health",
                                            "Doctor",
                                            "Traveller",
                                            "Appliance Reviewer",
                                            "Haircare",
                                            "Men's Grooming",
                                            "Fragrance",
                                            "Jewellery & Accessories",
                                            "Home Decor",
                                            "Comedy",
                                            "Gaming",
                                            "Education",
                                            "AI & Productivity",
                                            "Business & Startup",
                                            "Family & Parenting",
                                            "Pet Parent",
                                            "Sports",
                                            "Automotive (Cars)",
                                            "Automotive (Bikes)",
                                            "Podcast",
                                            "Infotainment",
                                        ].map((catName) => (
                                            <option key={catName} value={catName}>
                                                {catName}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div className="md:col-span-2">
                                    <button
                                        type="button"
                                        disabled={isScouting}
                                        onClick={() => runLiveScout()}
                                        className="w-full h-8 px-3 rounded-md bg-[#18181B] hover:bg-black text-white text-xs font-medium flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer transition-colors"
                                    >
                                        <SparklesIcon className={`w-3.5 h-3.5 text-[#FFE600] ${isScouting ? "animate-spin" : ""}`} />
                                        <span>{isScouting ? "Scouting..." : "Scout & Store"}</span>
                                    </button>
                                </div>
                            </div>

                            {isScouting && scoutStepText && (
                                <div className="flex items-center gap-2 text-xs text-slate-700 bg-[#FAF9F5] px-3 py-2 rounded-lg border border-stone-200/90">
                                    <RefreshCcwIcon className="w-3.5 h-3.5 animate-spin text-slate-600 shrink-0" />
                                    <span className="font-medium">{scoutStepText}</span>
                                </div>
                            )}
                        </motion.div>
                    )}
                </AnimatePresence>

                {/* Dedicated NODD MEN Isolated Workspace Banner (RLS Enforced) */}
                {isNoddMenWorkspace && (
                    <div className="rounded-2xl bg-[#111113] text-white px-5 py-3.5 border border-white/10 flex flex-wrap items-center justify-between gap-3 shadow-xs">
                        <div className="flex items-center gap-3 min-w-0">
                            <span className="inline-flex items-center justify-center px-2.5 h-6 rounded-md bg-[#FFE600] text-[#111113] text-[10.5px] font-bold uppercase tracking-wider shrink-0">
                                NODD MEN
                            </span>
                            <div className="min-w-0">
                                <div className="text-[13px] font-semibold tracking-tight truncate">
                                    Isolated Skincare &amp; Lifestyle Creator Roster
                                </div>
                                <div className="text-[11px] text-zinc-400 truncate">
                                    PostgreSQL RLS enforced (<code className="text-[#FFE600]">org_nodd_men</code>) · Provenance-tracked original emails · Zero cross-workspace leakage
                                </div>
                            </div>
                        </div>
                        <div className="flex items-center gap-2 text-[11px] shrink-0">
                            <span className="px-2.5 py-1 rounded-full bg-white/10 text-zinc-200 font-medium tabular-nums">
                                {total.toLocaleString()} creators in workspace
                            </span>
                        </div>
                    </div>
                )}

                {/* Unified Hairline 5-KPI Strip */}
                <motion.section
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, ease: "easeOut" }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-stone-200/70"
                >
                    {[
                        {
                            id: "all",
                            label: "Total Scouted",
                            value: facets.overview.total,
                            active: category === "all" && intakeStatus === "all" && channel === "all" && source === "all",
                            onClick: () => {
                                setCategory("all");
                                setIntakeStatus("all");
                                setChannel("all");
                                setSource("all");
                                setPage(1);
                            },
                        },
                        {
                            id: "email",
                            label: "Email Ready",
                            value: facets.overview.emailReady,
                            active: channel === "email",
                            onClick: () => {
                                setChannel(channel === "email" ? "all" : "email");
                                setPage(1);
                            },
                        },
                        {
                            id: "phone",
                            label: "WhatsApp / Phone",
                            value: facets.overview.whatsappReady,
                            tone: "text-emerald-700",
                            active: channel === "phone",
                            onClick: () => {
                                setChannel(channel === "phone" ? "all" : "phone");
                                setPage(1);
                            },
                        },
                        {
                            id: "enriched",
                            label: "100% Enriched",
                            value: facets.overview.enriched,
                            active: intakeStatus === "COMPLETED",
                            onClick: () => {
                                setIntakeStatus(intakeStatus === "COMPLETED" ? "all" : "COMPLETED");
                                setPage(1);
                            },
                        },
                        {
                            id: "referred",
                            label: "Referred & New",
                            value: facets.overview.referredCount ?? 0,
                            active: source === "referred",
                            onClick: () => {
                                setSource(source === "referred" ? "all" : "referred");
                                setCategory("all");
                                setIntakeStatus("all");
                                setPage(1);
                            },
                        },
                    ].map((kpi) => (
                        <button
                            key={kpi.id}
                            type="button"
                            onClick={kpi.onClick}
                            className={`relative text-left px-4 py-3 transition-colors cursor-pointer ${
                                kpi.active ? "bg-[#FAF9F5]" : "hover:bg-[#FAF9F5]/60"
                            }`}
                        >
                            {kpi.active && (
                                <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-[#18181B]" />
                            )}
                            <span className="text-[11px] font-medium text-slate-500 block">{kpi.label}</span>
                            <span className={`text-[20px] font-semibold tracking-tight tabular-nums leading-tight block mt-0.5 ${kpi.tone || "text-slate-950"}`}>
                                {kpi.value.toLocaleString("en-IN")}
                            </span>
                        </button>
                    ))}
                </motion.section>

                {/* Streamlined Unified Search & Filter Surface */}
                <div className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden divide-y divide-stone-100">
                    {/* Row A: Search, Brand, Category, City + Actions */}
                    <div className="p-3 grid grid-cols-1 md:grid-cols-12 gap-2 items-center">
                        <div className="md:col-span-3 relative">
                            <SearchIcon className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                                type="text"
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter" && search.trim()) {
                                        setDebouncedSearch(search.trim());
                                        setPage(1);
                                    }
                                }}
                                placeholder="Search @handle, IG URL, niche..."
                                className="w-full h-8 pl-8 pr-7 rounded-md border border-stone-200/90 bg-[#FAF9F5]/60 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-stone-400"
                            />
                            {search && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSearch("");
                                        setDebouncedSearch("");
                                        setPage(1);
                                    }}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                                >
                                    <XIcon className="w-3 h-3" />
                                </button>
                            )}
                        </div>

                        <div className="md:col-span-3 relative">
                            <input
                                type="text"
                                value={scoutBrand}
                                onFocus={() => setBrandDropdownOpen(true)}
                                onBlur={() => setTimeout(() => setBrandDropdownOpen(false), 180)}
                                onChange={(e) => {
                                    setScoutBrand(e.target.value);
                                    setBrandFilter(e.target.value.trim() || "all");
                                    setPage(1);
                                }}
                                placeholder="Brand (e.g. Nykaa, Atomberg)..."
                                className="w-full h-8 px-2.5 rounded-md border border-stone-200/90 bg-[#FAF9F5]/60 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-stone-400"
                            />
                            {brandDropdownOpen && dbBrandSuggestions.length > 0 && (
                                <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-white border border-stone-200/90 rounded-xl shadow-lg max-h-48 overflow-y-auto py-1">
                                    {dbBrandSuggestions.map((b) => (
                                        <button
                                            key={b.name}
                                            type="button"
                                            onMouseDown={() => {
                                                setScoutBrand(b.name);
                                                setBrandFilter(b.name);
                                                setBrandDropdownOpen(false);
                                                setPage(1);
                                            }}
                                            className="w-full px-3 py-1.5 text-left text-xs hover:bg-[#FAF9F5] flex items-center justify-between gap-2 cursor-pointer"
                                        >
                                            <span className="font-medium text-slate-900 truncate">{b.name}</span>
                                            <span className="text-[10.5px] text-slate-400 shrink-0 tabular-nums">
                                                {b.creatorCount > 0 ? `${b.creatorCount} creators` : `${b.totalContacts} contacts`}
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>

                        <div className="md:col-span-2">
                            <select
                                value={category}
                                onChange={(e) => {
                                    setCategory(e.target.value);
                                    setPage(1);
                                }}
                                className="w-full h-8 px-2 rounded-md border border-stone-200/90 bg-[#FAF9F5]/60 text-xs font-medium text-slate-800 cursor-pointer focus:outline-none focus:bg-white focus:border-stone-400"
                            >
                                <option value="all">All Categories</option>
                                {(facets.categories || []).map((cat: any) => (
                                    <option key={cat.category} value={cat.category}>
                                        {cat.category} ({cat.count})
                                    </option>
                                ))}
                            </select>
                        </div>

                        <div className="md:col-span-2">
                            <input
                                type="text"
                                value={cityFilter === "all" ? "" : cityFilter}
                                onChange={(e) => {
                                    setCityFilter(e.target.value.trim() || "all");
                                    setPage(1);
                                }}
                                placeholder="City (Mumbai, Delhi...)"
                                className="w-full h-8 px-2.5 rounded-md border border-stone-200/90 bg-[#FAF9F5]/60 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-stone-400"
                            />
                        </div>

                        <div className="md:col-span-2 flex items-center gap-1.5">
                            <button
                                type="button"
                                onClick={() => {
                                    setDebouncedSearch(search.trim());
                                    setPage(1);
                                    fetchCreators();
                                }}
                                className="h-8 px-2.5 rounded-md border border-stone-200/90 bg-white hover:border-stone-400 text-slate-700 text-xs font-medium shrink-0 cursor-pointer transition-colors"
                            >
                                Filter
                            </button>
                            <button
                                type="button"
                                disabled={isScouting}
                                onClick={() => {
                                    const targetInput = search.trim() || scoutInput.trim();
                                    runLiveScout({
                                        customInput: targetInput || undefined,
                                        customBrand: scoutBrand.trim() || undefined,
                                        customCategory: category !== "all" ? category : undefined,
                                    });
                                }}
                                className="flex-1 h-8 px-2.5 rounded-md bg-[#18181B] hover:bg-black text-white text-xs font-medium flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer whitespace-nowrap transition-colors"
                            >
                                <SparklesIcon className={`w-3.5 h-3.5 text-[#FFE600] ${isScouting ? "animate-spin" : ""}`} />
                                <span>{isScouting ? "Scouting..." : "Scout Live"}</span>
                            </button>
                        </div>
                    </div>

                    {/* Row B: Tier Segmented Control, Channel, More Filters, Verified Indian, Sort */}
                    <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 bg-[#FAF9F5]/40">
                        <div className="flex flex-wrap items-center gap-2">
                            {/* Follower Tier Segmented Control with Framer Motion layoutId */}
                            <div className="inline-flex items-center gap-0.5 border border-stone-200/90 rounded-lg p-0.5 bg-[#FAF9F5] text-xs">
                                {[
                                    { key: "all", label: "All Tiers" },
                                    { key: "nano", label: "Nano" },
                                    { key: "micro", label: "Micro" },
                                    { key: "mid", label: "Mid" },
                                    { key: "macro", label: "Macro" },
                                    { key: "mega", label: "Mega" },
                                ].map((t) => {
                                    const active = tier === t.key;
                                    return (
                                        <button
                                            key={t.key}
                                            type="button"
                                            onClick={() => {
                                                setTier(t.key);
                                                setPage(1);
                                            }}
                                            className={`relative px-2 py-1 rounded-md text-[11.5px] font-medium transition-colors cursor-pointer ${
                                                active ? "text-slate-950" : "text-slate-500 hover:text-slate-800"
                                            }`}
                                        >
                                            {active && (
                                                <motion.span
                                                    layoutId="creatorTierPill"
                                                    transition={{ type: "spring", stiffness: 420, damping: 32 }}
                                                    className="absolute inset-0 rounded-md bg-white border border-stone-200/80 shadow-2xs"
                                                />
                                            )}
                                            <span className="relative z-10">{t.label}</span>
                                        </button>
                                    );
                                })}
                            </div>

                            {/* Provenance Filters: Discovery Channel & Original Email Source */}
                            <select
                                value={discoveryChannel}
                                onChange={(e) => {
                                    setDiscoveryChannel(e.target.value);
                                    setPage(1);
                                }}
                                aria-label="Filter by discovery channel"
                                className="h-7 px-2 rounded-lg border border-stone-200/90 bg-white text-[11.5px] font-medium text-slate-700 focus:outline-none focus:border-stone-400 cursor-pointer"
                            >
                                <option value="all">All Discovery Channels</option>
                                <option value="brand_tagged">Brand Tagged</option>
                                <option value="hashtag">Hashtag Reels</option>
                                <option value="youtube_crosslink">YouTube Cross-Link</option>
                            </select>

                            <select
                                value={emailSource}
                                onChange={(e) => {
                                    setEmailSource(e.target.value);
                                    setPage(1);
                                }}
                                aria-label="Filter by email source"
                                className="h-7 px-2 rounded-lg border border-stone-200/90 bg-white text-[11.5px] font-medium text-slate-700 focus:outline-none focus:border-stone-400 cursor-pointer"
                            >
                                <option value="all">All Email Sources</option>
                                <option value="bio_regex">Bio / Captions</option>
                                <option value="external_link_crawl">Link-in-Bio Crawl</option>
                                <option value="agency_desk">Agency Desk</option>
                                <option value="youtube_about">YouTube About</option>
                            </select>

                            <select
                                value={channel}
                                onChange={(e) => {
                                    setChannel(e.target.value);
                                    setPage(1);
                                }}
                                className="h-7 px-2.5 rounded-md border border-stone-200/90 bg-white text-[11.5px] font-medium text-slate-700 cursor-pointer"
                            >
                                <option value="all">All Channels</option>
                                <option value="email">Has Email ({facets.overview.emailReady})</option>
                                <option value="phone">Has WhatsApp ({facets.overview.whatsappReady})</option>
                                <option value="dual">Dual Ready (Email + Phone)</option>
                            </select>

                            {(() => {
                                const advCount = [
                                    subGenre !== "all",
                                    languageFilter !== "all",
                                    agencyFilter !== "all",
                                    source !== "all",
                                    intakeStatus !== "all",
                                ].filter(Boolean).length;
                                return (
                                    <button
                                        type="button"
                                        onClick={() => setMoreFiltersOpen((v) => !v)}
                                        className={`h-7 px-2.5 rounded-md border text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                                            moreFiltersOpen || advCount > 0
                                                ? "border-[#18181B] bg-[#18181B] text-white"
                                                : "border-stone-200/90 bg-white text-slate-700 hover:border-stone-400"
                                        }`}
                                    >
                                        <FilterIcon className="w-3 h-3" />
                                        <span>More Filters</span>
                                        {advCount > 0 && (
                                            <span className="px-1.5 rounded-full bg-[#FFE600] text-slate-950 text-[10px] font-semibold tabular-nums">
                                                {advCount}
                                            </span>
                                        )}
                                    </button>
                                );
                            })()}

                            <button
                                type="button"
                                onClick={() => {
                                    setVerifiedIndianOnly(!verifiedIndianOnly);
                                    setPage(1);
                                }}
                                title="Filters using implicit Indian signals (+91 WhatsApp, Indian D2C brands, cities, .in domains, Indic/Hinglish) and excludes official brand store accounts"
                                className={`h-7 px-2.5 rounded-md border text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                                    verifiedIndianOnly
                                        ? "bg-white text-slate-900 border-stone-300"
                                        : "bg-white text-slate-500 border-stone-200/90 hover:border-stone-300"
                                }`}
                            >
                                <span className={`size-1.5 rounded-full ${verifiedIndianOnly ? "bg-emerald-500" : "bg-stone-300"}`} />
                                <span>Verified Indian</span>
                            </button>
                        </div>

                        <div className="flex items-center gap-2 text-[11.5px] text-slate-500">
                            <span>Sort:</span>
                            <button
                                type="button"
                                onClick={() => {
                                    if (sortBy === "default") setSortBy("followersCount");
                                    else if (sortBy === "followersCount") setSortBy("fullName");
                                    else setSortBy("default");
                                }}
                                className="font-medium text-slate-900 hover:underline cursor-pointer"
                            >
                                {sortBy === "default" ? "Enriched First" : sortBy === "followersCount" ? "Followers" : "Name"}
                            </button>
                            <button
                                type="button"
                                onClick={() => setReverse(!reverse)}
                                className="text-slate-400 hover:text-slate-900 cursor-pointer"
                                title="Toggle sort direction"
                            >
                                {reverse ? "↑" : "↓"}
                            </button>
                        </div>
                    </div>

                    {/* Row C: Quiet Hairline Category & Quick View Pills */}
                    <div className="px-3 py-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar text-[11.5px]">
                        <button
                            type="button"
                            onClick={() => {
                                setCategory("all");
                                setIntakeStatus("all");
                                setSource("all");
                                setPage(1);
                            }}
                            className={`px-2.5 py-0.5 rounded-full border font-medium shrink-0 transition-colors cursor-pointer tabular-nums ${
                                category === "all" && intakeStatus === "all" && source === "all"
                                    ? "bg-[#18181B] text-white border-[#18181B]"
                                    : "bg-white text-slate-600 border-stone-200/90 hover:border-stone-400"
                            }`}
                        >
                            All ({facets.overview.total})
                        </button>

                        <button
                            type="button"
                            onClick={() => {
                                setSource(source === "referred" ? "all" : "referred");
                                setCategory("all");
                                setIntakeStatus("all");
                                setPage(1);
                            }}
                            className={`px-2.5 py-0.5 rounded-full border font-medium shrink-0 transition-colors cursor-pointer tabular-nums ${
                                source === "referred"
                                    ? "bg-[#18181B] text-white border-[#18181B]"
                                    : "bg-white text-slate-700 border-stone-200/90 hover:border-stone-400"
                            }`}
                        >
                            Referred ({facets.overview.referredCount ?? 0})
                        </button>

                        <button
                            type="button"
                            onClick={() => {
                                setIntakeStatus(intakeStatus === "COMPLETED" ? "all" : "COMPLETED");
                                setCategory("all");
                                setSource("all");
                                setPage(1);
                            }}
                            className={`px-2.5 py-0.5 rounded-full border font-medium shrink-0 transition-colors cursor-pointer tabular-nums ${
                                intakeStatus === "COMPLETED"
                                    ? "bg-[#18181B] text-white border-[#18181B]"
                                    : "bg-white text-slate-700 border-stone-200/90 hover:border-stone-400"
                            }`}
                        >
                            Enriched ({facets.overview.enriched})
                        </button>

                        {facets.categories.slice(0, 14).map((cat: any) => {
                            const isSelected = category === cat.category;
                            return (
                                <button
                                    key={cat.category}
                                    type="button"
                                    onClick={() => {
                                        setCategory(isSelected ? "all" : cat.category);
                                        setIntakeStatus("all");
                                        if (/instagram\.com\/|^@/i.test(search.trim())) {
                                            setSearch("");
                                        }
                                        setPage(1);
                                    }}
                                    className={`px-2.5 py-0.5 rounded-full border font-medium shrink-0 transition-colors cursor-pointer tabular-nums ${
                                        isSelected
                                            ? "bg-[#18181B] text-white border-[#18181B]"
                                            : "bg-white text-slate-600 border-stone-200/90 hover:border-stone-400"
                                    }`}
                                >
                                    {cat.category} ({cat.count})
                                </button>
                            );
                        })}
                    </div>

                    {/* Active Filter Chips */}
                    {(tier !== "all" || category !== "all" || channel !== "all" || subGenre !== "all" || languageFilter !== "all" || agencyFilter !== "all" || source !== "all" || intakeStatus !== "all" || cityFilter !== "all" || brandFilter !== "all") && (
                        <div className="px-3 py-2 flex flex-wrap items-center gap-1.5 text-[11px] bg-[#FAF9F5]/60">
                            <span className="text-slate-400 font-medium">Active:</span>
                            {tier !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#18181B] text-white font-medium">
                                    Tier: {tier}
                                    <button type="button" onClick={() => { setTier("all"); setPage(1); }} className="text-zinc-400 hover:text-white cursor-pointer">×</button>
                                </span>
                            )}
                            {category !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Category: {category}
                                    <button type="button" onClick={() => { setCategory("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {channel !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Channel: {channel}
                                    <button type="button" onClick={() => { setChannel("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {brandFilter !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Brand: {brandFilter}
                                    <button type="button" onClick={() => { setBrandFilter("all"); setScoutBrand(""); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {subGenre !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Sub-Niche: {subGenre}
                                    <button type="button" onClick={() => { setSubGenre("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {languageFilter !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Language: {languageFilter}
                                    <button type="button" onClick={() => { setLanguageFilter("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {cityFilter !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    City: {cityFilter}
                                    <button type="button" onClick={() => { setCityFilter("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {agencyFilter !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Agency: {agencyFilter}
                                    <button type="button" onClick={() => { setAgencyFilter("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {source !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Source: {source}
                                    <button type="button" onClick={() => { setSource("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            {intakeStatus !== "all" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-stone-300 text-slate-800 font-medium">
                                    Status: {intakeStatus}
                                    <button type="button" onClick={() => { setIntakeStatus("all"); setPage(1); }} className="text-slate-400 hover:text-rose-600 cursor-pointer">×</button>
                                </span>
                            )}
                            <button
                                type="button"
                                onClick={() => {
                                    setBrandFilter("all");
                                    setScoutBrand("");
                                    setCategory("all");
                                    setSubGenre("all");
                                    setLanguageFilter("all");
                                    setCityFilter("all");
                                    setAgencyFilter("all");
                                    setSource("all");
                                    setIntakeStatus("all");
                                    setChannel("all");
                                    setTier("all");
                                    setPage(1);
                                }}
                                className="text-slate-500 hover:text-slate-950 underline ml-1 cursor-pointer"
                            >
                                Clear all
                            </button>
                        </div>
                    )}

                    {/* Collapsible 5-Column Advanced Filters Tray */}
                    <AnimatePresence>
                        {moreFiltersOpen && (
                            <motion.div
                                initial={{ opacity: 0, height: 0 }}
                                animate={{ opacity: 1, height: "auto" }}
                                exit={{ opacity: 0, height: 0 }}
                                transition={{ duration: 0.18 }}
                                className="overflow-hidden"
                            >
                                <div className="p-3 bg-[#FAF9F5]/80 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
                                    <div>
                                        <label className="block text-[10.5px] font-medium text-slate-500 mb-1">
                                            Sub-Category / Micro-Niche
                                        </label>
                                        <select
                                            value={subGenre}
                                            onChange={(e) => { setSubGenre(e.target.value); setPage(1); }}
                                            className="w-full h-8 px-2 rounded-md border border-stone-200/90 bg-white text-xs font-medium text-slate-700 cursor-pointer"
                                        >
                                            <option value="all">All Sub-Categories</option>
                                            {(facets.subGenres || []).map((sg: any) => (
                                                <option key={sg.subGenre} value={sg.subGenre}>
                                                    {sg.subGenre} ({sg.count})
                                                </option>
                                            ))}
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-[10.5px] font-medium text-slate-500 mb-1">
                                            Language &amp; Diaspora
                                        </label>
                                        <select
                                            value={languageFilter}
                                            onChange={(e) => { setLanguageFilter(e.target.value); setPage(1); }}
                                            className="w-full h-8 px-2 rounded-md border border-stone-200/90 bg-white text-xs font-medium text-slate-700 cursor-pointer"
                                        >
                                            <option value="all">All Languages &amp; Diaspora</option>
                                            {["English", "Hindi", "Hinglish", "Tamil", "Telugu", "Kannada", "Malayalam", "Marathi", "Bengali", "Punjabi", "Gujarati", "Odia", "Assamese", "Indian Diaspora"].map((lang) => {
                                                const found = (facets.languages || []).find((l: any) => l.language?.toLowerCase() === lang.toLowerCase());
                                                return (
                                                    <option key={lang} value={lang}>
                                                        {lang === "Indian Diaspora" ? "Indian Diaspora (NRI)" : lang}
                                                        {found ? ` (${found.count})` : ""}
                                                    </option>
                                                );
                                            })}
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-[10.5px] font-medium text-slate-500 mb-1">
                                            Talent Agency
                                        </label>
                                        <select
                                            value={agencyFilter}
                                            onChange={(e) => { setAgencyFilter(e.target.value); setPage(1); }}
                                            className="w-full h-8 px-2 rounded-md border border-stone-200/90 bg-white text-xs font-medium text-slate-700 cursor-pointer"
                                        >
                                            <option value="all">All Agencies</option>
                                            {(facets.agencies || []).map((a: any) => (
                                                <option key={a.agency} value={a.agency}>
                                                    {a.agency} ({a.count})
                                                </option>
                                            ))}
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-[10.5px] font-medium text-slate-500 mb-1">
                                            Source
                                        </label>
                                        <select
                                            value={source}
                                            onChange={(e) => { setSource(e.target.value); setPage(1); }}
                                            className="w-full h-8 px-2 rounded-md border border-stone-200/90 bg-white text-xs font-medium text-slate-700 cursor-pointer"
                                        >
                                            <option value="all">All Sources</option>
                                            <option value="referred">Referred Talent ({facets.overview.referredCount ?? 0})</option>
                                            <option value="new">All New Signups ({facets.overview.newSignupsCount ?? 0})</option>
                                            <option value="scouted">Scouted Database</option>
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-[10.5px] font-medium text-slate-500 mb-1">
                                            Intake Status
                                        </label>
                                        <select
                                            value={intakeStatus}
                                            onChange={(e) => { setIntakeStatus(e.target.value); setPage(1); }}
                                            className="w-full h-8 px-2 rounded-md border border-stone-200/90 bg-white text-xs font-medium text-slate-700 cursor-pointer"
                                        >
                                            <option value="all">All Intake Statuses</option>
                                            <option value="COMPLETED">100% Enriched ({facets.overview.enriched})</option>
                                            <option value="VIEWED">Form Opened / Viewed</option>
                                            <option value="SENT">Outreach Invite Sent</option>
                                            <option value="SCRAPED_BASELINE">30% Scraped Baseline</option>
                                        </select>
                                    </div>
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </div>
            </div>

            {/* Clean Hairline Creators Table */}
            <div className="flex-1 overflow-auto relative bg-white">
                <table className="w-full min-w-[1120px] text-left text-xs border-collapse">
                    <thead className="sticky top-0 bg-[#FAF9F5]/95 backdrop-blur-xs border-b border-stone-200/90 z-10 text-[10.5px] font-semibold text-slate-500 uppercase tracking-[0.06em]">
                        <tr>
                            <th className="w-10 px-3 py-2.5">
                                <input
                                    type="checkbox"
                                    checked={creators.length > 0 && selectedIds.size === creators.length}
                                    onChange={toggleSelectAll}
                                    className="rounded border-stone-300 text-slate-900 focus:ring-0 cursor-pointer"
                                />
                            </th>
                            <th className="px-3 py-2.5 min-w-[235px]">Creator / Channels</th>
                            <th className="px-3 py-2.5 w-[105px]">Reach</th>
                            <th className="px-3 py-2.5 min-w-[275px]">Niche, Language &amp; City</th>
                            <th className="px-3 py-2.5 w-[145px]">Insights &amp; Fit</th>
                            <th className="px-3 py-2.5 min-w-[205px]">Outreach</th>
                            <th className="px-3 py-2.5 w-[125px]">Status</th>
                            <th className="w-28 px-3 py-2.5 text-right">Actions</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100 font-normal">
                        {creators.map((c) => {
                            const isSelected = selectedIds.has(c.id);
                            const isEnriched = c.intakeStatus === "COMPLETED" || (c.intakeCompletionPct && c.intakeCompletionPct >= 80);
                            const ig = (c.instagramInsights && typeof c.instagramInsights === "object") ? c.instagramInsights : {};
                            const erPct = c.engagementRatePct ?? ig.engagementRatePct;
                            const estViews = c.avgReelViews ?? ig.avgReelViews ?? ig.reach28d;
                            const fitScore = c.scoutFitScore ?? ig.scoutFitScore ?? (c.primaryEmail ? 78 : 42);
                            const isSyncingThisRow = syncingRowId === c.id;
                            const tierLabel =
                                c.followersCount >= 1000000
                                    ? "Mega"
                                    : c.followersCount >= 200000
                                    ? "Macro"
                                    : c.followersCount >= 50000
                                    ? "Mid-Tier"
                                    : c.followersCount >= 10000
                                    ? "Micro"
                                    : "Nano";

                            return (
                                <tr
                                    key={c.id}
                                    onClick={() => setSelectedCreator(c)}
                                    className={`h-13 transition-colors hover:bg-[#FAF9F5] cursor-pointer ${
                                        isSelected ? "bg-[#FAF9F5]" : ""
                                    }`}
                                >
                                    {/* Checkbox */}
                                    <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                                        <input
                                            type="checkbox"
                                            checked={isSelected}
                                            onChange={(e) => toggleSelect(c.id, e as any)}
                                            className="rounded border-stone-300 text-slate-900 focus:ring-0 cursor-pointer"
                                        />
                                    </td>

                                    {/* Creator & Handle */}
                                    <td className="px-3 py-2">
                                        <div className="flex items-center gap-2.5 min-w-0">
                                            <div className="size-8 rounded-full border border-stone-200/90 bg-stone-100 flex items-center justify-center font-semibold text-[11px] text-slate-700 overflow-hidden relative shrink-0">
                                                <span>{c.fullName?.[0]?.toUpperCase() || "C"}</span>
                                                <img
                                                    src={c.avatarUrl || `/creator-avatars/${(c.handle || "").replace(/^@/, "").toLowerCase()}.jpg`}
                                                    alt=""
                                                    loading="lazy"
                                                    className="size-full object-cover absolute inset-0"
                                                    onError={(e) => {
                                                        (e.currentTarget as HTMLImageElement).style.display = "none";
                                                    }}
                                                />
                                            </div>
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <span className="font-semibold text-slate-950 truncate">
                                                        {c.fullName}
                                                    </span>
                                                    {c.isVerified && (
                                                        <span className="size-1.5 rounded-full bg-sky-500 shrink-0" title="Verified" />
                                                    )}
                                                </div>
                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                    <a
                                                        href={c.profileUrl}
                                                        target="_blank"
                                                        rel="noreferrer"
                                                        onClick={(e) => e.stopPropagation()}
                                                        className="text-[11px] text-slate-500 hover:text-slate-950 hover:underline flex items-center gap-0.5"
                                                    >
                                                        <span>{c.handle}</span>
                                                        <ExternalLinkIcon className="w-2.5 h-2.5 text-slate-400" />
                                                    </a>
                                                    {c.sampleReelUrl && (
                                                        <a
                                                            href={c.sampleReelUrl}
                                                            target="_blank"
                                                            rel="noreferrer"
                                                            onClick={(e) => e.stopPropagation()}
                                                            title="Watch indexed Reel on Instagram"
                                                            className="inline-flex items-center gap-0.5 text-[10px] font-medium text-slate-600 bg-[#FAF9F5] px-1.5 py-0.2 rounded border border-stone-200/90 hover:border-stone-400"
                                                        >
                                                            <VideoIcon className="w-2.5 h-2.5 text-slate-500" />
                                                            <span>Reel</span>
                                                        </a>
                                                    )}
                                                    {(c.instagramInsights?.youtubeChannelUrl || c.mediaKitUrl) && (
                                                        <a
                                                            href={c.instagramInsights?.youtubeChannelUrl || c.mediaKitUrl}
                                                            target="_blank"
                                                            rel="noreferrer"
                                                            onClick={(e) => e.stopPropagation()}
                                                            title={
                                                                c.instagramInsights?.youtubeChannelTitle
                                                                    ? `YouTube: ${c.instagramInsights.youtubeChannelTitle}${c.instagramInsights?.youtubeSubscribersRaw ? ` (${c.instagramInsights.youtubeSubscribersRaw})` : ""}`
                                                                    : "Open YouTube Channel"
                                                            }
                                                            className="inline-flex items-center gap-0.5 text-[10px] font-medium text-slate-600 bg-[#FAF9F5] px-1.5 py-0.2 rounded border border-stone-200/90 hover:border-stone-400 tabular-nums"
                                                        >
                                                            <span>YT</span>
                                                            {c.instagramInsights?.youtubeSubscribersRaw && (
                                                                <span className="text-[9.5px] text-slate-400">
                                                                    · {String(c.instagramInsights.youtubeSubscribersRaw).replace(/\s*subscribers?/i, "")}
                                                                </span>
                                                            )}
                                                        </a>
                                                    )}
                                                    {c.discoveryKeyword?.startsWith("referral:") ? (
                                                        <span
                                                            title={`Referred by @${c.discoveryKeyword.replace(/^referral:/, "").trim()}`}
                                                            className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-800 bg-amber-50/80 px-1.5 py-0.2 rounded border border-amber-200/80"
                                                        >
                                                            Ref @{c.discoveryKeyword.replace(/^referral:/, "").trim()}
                                                        </span>
                                                    ) : c.discoveryKeyword === "direct_submission" || c.discoveryKeyword === "organic_referral" ? (
                                                        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-700 bg-[#FAF9F5] px-1.5 py-0.2 rounded border border-stone-200/90">
                                                            New Signup
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </div>
                                        </div>
                                    </td>

                                    {/* Followers & Tier */}
                                    <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                                        <div className="flex flex-col">
                                            <span className="font-semibold text-slate-950 text-[12.5px]">
                                                {c.followersRaw || (c.followersCount ? `${(c.followersCount / 1000).toFixed(1)}K` : "–")}
                                            </span>
                                            <span className="text-[10.5px] font-medium text-slate-500">
                                                {tierLabel}
                                            </span>
                                        </div>
                                    </td>

                                    {/* Category, Sub-Niches, Languages & Location */}
                                    <td className="px-3 py-2.5 min-w-[275px] max-w-[340px]">
                                        <div className="flex flex-col gap-1.5">
                                            <div className="flex items-center gap-1.5 flex-wrap">
                                                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border border-stone-200/90 bg-[#FAF9F5] text-slate-800 whitespace-nowrap">
                                                    {c.category}
                                                </span>
                                                {c.brandAffinity && (
                                                    <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-white text-slate-600 border border-stone-200/80 whitespace-nowrap">
                                                        {c.brandAffinity}
                                                    </span>
                                                )}
                                                {(c.languages || []).slice(0, 3).map((lang: string) => (
                                                    <span
                                                        key={lang}
                                                        className="inline-flex items-center px-1.5 py-0.2 rounded text-[10px] font-medium bg-white text-slate-600 border border-stone-200/80 whitespace-nowrap"
                                                    >
                                                        {lang}
                                                    </span>
                                                ))}
                                            </div>
                                            <div className="flex items-center flex-wrap gap-x-1.5 gap-y-1">
                                                {Array.isArray(c.subGenres) &&
                                                    c.subGenres.slice(0, 3).map((sg: string) => (
                                                        <span
                                                            key={sg}
                                                            className="text-[10px] px-1.5 py-0.2 rounded bg-stone-100 text-slate-600 font-medium whitespace-nowrap"
                                                        >
                                                            {sg}
                                                        </span>
                                                    ))}
                                                {c.city ? (
                                                    <span className="inline-flex items-center gap-1 text-[10.5px] text-slate-500 whitespace-nowrap tabular-nums">
                                                        <MapPinIcon className="w-3 h-3 text-slate-400 shrink-0" />
                                                        <span>{c.city}</span>
                                                        <span
                                                            title={`Multi-Signal India Score: ${c.indiaConfidenceScore || 85}% (${(c.indiaSignals || []).join(" · ")})`}
                                                            className="text-[10px] font-medium text-emerald-700"
                                                        >
                                                            · IN {c.indiaConfidenceScore || 85}%
                                                        </span>
                                                    </span>
                                                ) : (
                                                    <span
                                                        title={`Multi-Signal India Score: ${c.indiaConfidenceScore || 75}% (${(c.indiaSignals || []).join(" · ") || "Indian Brand & Google India SERP"})`}
                                                        className="inline-flex items-center gap-1 text-[10px] text-emerald-700 font-medium whitespace-nowrap tabular-nums"
                                                    >
                                                        <span className="size-1.5 rounded-full bg-emerald-500" />
                                                        IN {c.indiaConfidenceScore || 75}%
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </td>

                                    {/* On-Demand Insights & Fit Score */}
                                    <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">
                                        <div className="flex flex-col gap-0.5">
                                            <div className="flex items-center gap-1.5">
                                                {erPct ? (
                                                    <span className="text-[12px] font-semibold text-slate-950">
                                                        {erPct}% ER
                                                    </span>
                                                ) : (
                                                    <span className="text-[10.5px] text-slate-400">No ER yet</span>
                                                )}
                                                <span className="text-[10px] px-1.5 py-0.2 rounded bg-[#FAF9F5] text-slate-700 border border-stone-200/90 font-medium">
                                                    Fit {fitScore}
                                                </span>
                                            </div>
                                            {estViews ? (
                                                <span className="text-[10.5px] text-slate-500">
                                                    ~{estViews >= 1_000_000
                                                        ? `${(estViews / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
                                                        : estViews >= 1_000
                                                          ? `${(estViews / 1_000).toFixed(1).replace(/\.0$/, "")}K`
                                                          : estViews}{" "}
                                                    views/reel
                                                </span>
                                            ) : (
                                                <button
                                                    type="button"
                                                    onClick={(e) => syncRowInsights(c, e)}
                                                    disabled={isSyncingThisRow}
                                                    className="text-[10.5px] text-slate-600 hover:text-slate-950 hover:underline font-medium text-left flex items-center gap-1 cursor-pointer"
                                                >
                                                    <RefreshCcwIcon className={`w-2.5 h-2.5 ${isSyncingThisRow ? "animate-spin" : ""}`} />
                                                    <span>{isSyncingThisRow ? "Fetching..." : "Fetch Insights"}</span>
                                                </button>
                                            )}
                                        </div>
                                    </td>

                                    {/* Outreach Channels */}
                                    <td className="px-3 py-2.5 min-w-[205px] max-w-[250px]">
                                        <div className="flex flex-col gap-1">
                                            {c.primaryEmail ? (
                                                <div className="flex items-center gap-1 min-w-0">
                                                    <MailIcon className="w-3 h-3 text-emerald-600 shrink-0" />
                                                    <span
                                                        title={c.primaryEmail}
                                                        className="text-[11px] text-slate-900 font-medium truncate"
                                                    >
                                                        {c.primaryEmail}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            navigator.clipboard.writeText(c.primaryEmail);
                                                            toast.success(`Copied ${c.primaryEmail}`);
                                                        }}
                                                        className="p-0.5 text-slate-400 hover:text-slate-900 shrink-0 cursor-pointer"
                                                        title="Copy email"
                                                    >
                                                        <CopyIcon className="w-3 h-3" />
                                                    </button>
                                                </div>
                                            ) : (
                                                <span className="text-[10.5px] text-slate-400">IG DM Only</span>
                                            )}

                                            <div className="flex items-center gap-1.5 flex-wrap">
                                                {(c.whatsappNumber || c.phone) && (
                                                    <a
                                                        href={`https://wa.me/${(c.whatsappNumber || c.phone).replace(/\D/g, "")}`}
                                                        target="_blank"
                                                        rel="noreferrer"
                                                        onClick={(e) => e.stopPropagation()}
                                                        className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-white text-emerald-700 border border-stone-200/90 text-[10px] font-medium hover:border-emerald-300 transition-colors"
                                                        title={`WhatsApp: ${c.whatsappNumber || c.phone}`}
                                                    >
                                                        <PhoneIcon className="w-2.5 h-2.5 text-emerald-600" />
                                                        <span>WhatsApp</span>
                                                    </a>
                                                )}
                                                {(c.agencyName || c.agencyEmail) && (
                                                    <span
                                                        title={c.agencyName || c.agencyEmail}
                                                        className="text-[10px] px-1.5 py-0.2 rounded bg-[#FAF9F5] text-slate-600 border border-stone-200/80 font-medium truncate max-w-[165px]"
                                                    >
                                                        {c.agencyName || c.agencyEmail}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </td>

                                    {/* Intake Status Progress Bar */}
                                    <td className="px-3 py-2 whitespace-nowrap">
                                        <div className="space-y-1 max-w-32">
                                            <div className="flex items-center justify-between text-[10.5px]">
                                                <span className={`font-medium flex items-center gap-1 ${
                                                    isEnriched ? "text-emerald-700" : c.intakeStatus === "VIEWED" || c.intakeStatus === "FORM_OPENED" ? "text-amber-700" : "text-slate-500"
                                                }`}>
                                                    {isEnriched ? (
                                                        <>
                                                            <CheckCircle2Icon className="w-3 h-3" />
                                                            <span>100% Enriched</span>
                                                        </>
                                                    ) : c.intakeStatus === "VIEWED" || c.intakeStatus === "FORM_OPENED" ? (
                                                        <>
                                                            <EyeIcon className="w-3 h-3" />
                                                            <span>Form Opened</span>
                                                        </>
                                                    ) : c.intakeStatus === "SENT" || c.intakeStatus === "INVITATION_SENT" ? (
                                                        <>
                                                            <SendIcon className="w-3 h-3" />
                                                            <span>Invite Sent</span>
                                                        </>
                                                    ) : (
                                                        <span>30% Baseline</span>
                                                    )}
                                                </span>
                                            </div>
                                            <div className="w-full h-1.5 rounded-full bg-stone-100 overflow-hidden">
                                                <div
                                                    className={`h-full rounded-full transition-all ${
                                                        isEnriched ? "bg-emerald-600" : c.intakeStatus === "VIEWED" || c.intakeStatus === "FORM_OPENED" ? "bg-amber-500" : "bg-[#18181B]"
                                                    }`}
                                                    style={{ width: `${c.intakeCompletionPct || 30}%` }}
                                                />
                                            </div>
                                        </div>
                                    </td>

                                    {/* Action Buttons */}
                                    <td className="px-3 py-2 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                                        <div className="flex items-center justify-end gap-1">
                                            <button
                                                type="button"
                                                onClick={(e) => syncRowInsights(c, e)}
                                                disabled={isSyncingThisRow}
                                                className="size-7 rounded-md hover:bg-stone-100 text-slate-500 hover:text-slate-950 flex items-center justify-center transition-colors cursor-pointer"
                                                title="Fetch / Refresh Live Insights & Contacts"
                                            >
                                                <RefreshCcwIcon className={`w-3.5 h-3.5 ${isSyncingThisRow ? "animate-spin text-slate-900" : ""}`} />
                                            </button>
                                            <button
                                                onClick={(e) => copyIntakeLink(c, e)}
                                                className="h-7 px-2 rounded-md hover:bg-stone-100 text-slate-600 hover:text-slate-950 flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer"
                                                title="Copy Personalized Intake Link"
                                            >
                                                <CopyIcon className="w-3 h-3" />
                                                <span className="hidden sm:inline">Link</span>
                                            </button>
                                            <a
                                                href={`${window.location.origin}/creator/intake/${c.intakeToken || c.id}`}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="size-7 rounded-md hover:bg-stone-100 text-slate-500 hover:text-slate-950 flex items-center justify-center transition-colors cursor-pointer"
                                                title="Open Live Intake Form"
                                            >
                                                <ExternalLinkIcon className="w-3.5 h-3.5" />
                                            </a>
                                        </div>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>

                {/* Empty State with 1-Click Live Scout from Instagram */}
                {!loading && creators.length === 0 && (
                    <div className="p-12 text-center text-slate-400 space-y-3">
                        <LayersIcon className="w-7 h-7 mx-auto text-slate-300 mb-1" />
                        <p className="text-sm font-medium text-slate-800">
                            {search ? `No creator matching "${search}" in database yet` : "No creators found"}
                        </p>
                        <p className="text-xs text-slate-500 max-w-md mx-auto">
                            {search
                                ? "Click below to live-scout this @handle, Instagram URL, or Brand directly from Instagram & Serper and auto-store it into your database."
                                : "Try broadening your search or resetting category filters."}
                        </p>
                        {search && (
                            <button
                                type="button"
                                disabled={isScouting}
                                onClick={() => runLiveScout({ customInput: search })}
                                className="mt-2 h-8 px-4 rounded-md bg-[#18181B] hover:bg-black text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                                <SparklesIcon className={`w-3.5 h-3.5 text-[#FFE600] ${isScouting ? "animate-spin" : ""}`} />
                                <span>{isScouting ? "Scouting Live..." : `Live Scout & Auto-Store "${search}"`}</span>
                            </button>
                        )}
                    </div>
                )}
            </div>

            {/* Pagination Strip */}
            <div className="px-5 py-3 border-t border-stone-200/90 flex items-center justify-between text-xs text-slate-500 bg-[#FAF9F5] shrink-0">
                <span className="tabular-nums">
                    Showing {Math.min((page - 1) * limit + 1, total)}–{Math.min(page * limit, total)} of {total.toLocaleString()} creators
                </span>
                <div className="flex items-center gap-1.5">
                    <button
                        disabled={page <= 1}
                        onClick={() => setPage(page - 1)}
                        className="size-7 rounded border border-stone-200/90 bg-white flex items-center justify-center disabled:opacity-40 hover:border-stone-400 cursor-pointer transition-colors"
                    >
                        <ChevronLeftIcon className="w-3.5 h-3.5" />
                    </button>
                    <span className="font-medium text-slate-900 px-1.5 tabular-nums">
                        Page {page} of {totalPages || 1}
                    </span>
                    <button
                        disabled={page >= totalPages}
                        onClick={() => setPage(page + 1)}
                        className="size-7 rounded border border-stone-200/90 bg-white flex items-center justify-center disabled:opacity-40 hover:border-stone-400 cursor-pointer transition-colors"
                    >
                        <ChevronRightIcon className="w-3.5 h-3.5" />
                    </button>
                </div>
            </div>

            {/* Floating Obsidian Selection Bar (Bulk Actions) */}
            <AnimatePresence>
                {selectedIds.size > 0 && (
                    <motion.div
                        initial={{ opacity: 0, y: 16 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 16 }}
                        transition={{ duration: 0.18 }}
                        className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 bg-[#111113] text-white rounded-full px-4 py-2 shadow-2xl flex items-center gap-3 border border-white/15 text-xs"
                    >
                        <span className="font-semibold bg-[#FFE600] text-slate-950 px-2.5 py-0.5 rounded-full text-[11px] tabular-nums">
                            {selectedIds.size} selected
                        </span>
                        <button
                            onClick={() => launchCampaignWithCreators()}
                            className="bg-white/10 hover:bg-[#FFE600] text-white hover:text-slate-950 px-2.5 py-1 rounded-full font-medium flex items-center gap-1 transition-colors cursor-pointer"
                        >
                            <SendIcon className="w-3.5 h-3.5" />
                            <span>Launch Campaign</span>
                        </button>
                        <button
                            onClick={exportCsv}
                            className="hover:text-[#FFE600] font-medium flex items-center gap-1 transition-colors cursor-pointer"
                        >
                            <DownloadIcon className="w-3.5 h-3.5" />
                            <span>Export CSV</span>
                        </button>
                        <button
                            onClick={() => {
                                const firstId = Array.from(selectedIds)[0];
                                const c = creators.find((cr) => cr.id === firstId);
                                if (c) {
                                    const url = `${window.location.origin}/creator/intake/${c.intakeToken || c.id}`;
                                    navigator.clipboard.writeText(url);
                                    toast.success("Copied first creator intake link!");
                                }
                            }}
                            className="hover:text-[#FFE600] font-medium flex items-center gap-1 transition-colors cursor-pointer"
                        >
                            <CopyIcon className="w-3.5 h-3.5" />
                            <span>Copy Link</span>
                        </button>
                        <button
                            onClick={() => setSelectedIds(new Set())}
                            className="text-zinc-400 hover:text-white ml-1 cursor-pointer"
                        >
                            <XIcon className="w-4 h-4" />
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Batch Ingest Reel / Profile URLs Modal */}
            {batchModalOpen && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 backdrop-blur-xs p-4"
                    onClick={() => !isScouting && setBatchModalOpen(false)}
                >
                    <div
                        className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-4 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                                    <SparklesIcon className="w-4 h-4 text-purple-600" />
                                    <span>Batch Ingest Instagram Reel &amp; Profile URLs</span>
                                </h3>
                                <p className="text-[11px] text-slate-500 mt-0.5">
                                    Paste Instagram Reel links, Profile URLs, or @handles (one per line). Every profile is enriched and auto-stored in PostgreSQL.
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => !isScouting && setBatchModalOpen(false)}
                                className="size-7 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-zinc-800 flex items-center justify-center cursor-pointer"
                            >
                                <XIcon className="w-4 h-4" />
                            </button>
                        </div>

                        <div className="p-5 space-y-3">
                            <div>
                                <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300 block mb-1">
                                    Instagram Reel URLs, Profile Links, or @Handles
                                </label>
                                <textarea
                                    rows={6}
                                    value={batchUrlsText}
                                    onChange={(e) => setBatchUrlsText(e.target.value)}
                                    placeholder={"https://www.instagram.com/reel/DeecVUIyqsk/\nhttps://www.instagram.com/itistanyasingh/\n@prableenkaurbhomrah"}
                                    className="w-full rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800 p-3 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-purple-600"
                                />
                            </div>

                            <div className="grid grid-cols-2 gap-2.5">
                                <div>
                                    <label className="text-[11px] font-semibold text-slate-600 dark:text-zinc-400 block mb-1">
                                        Brand Context (Optional)
                                    </label>
                                    <input
                                        type="text"
                                        value={scoutBrand}
                                        onChange={(e) => setScoutBrand(e.target.value)}
                                        placeholder="e.g. Hyphen, boAt..."
                                        className="w-full h-8 px-2.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                                    />
                                </div>
                                <div>
                                    <label className="text-[11px] font-semibold text-slate-600 dark:text-zinc-400 block mb-1">
                                        Category Tag
                                    </label>
                                    <select
                                        value={scoutCategory}
                                        onChange={(e) => setScoutCategory(e.target.value)}
                                        className="w-full h-8 px-2.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                                    >
                                        {["Skincare", "Beauty", "Fashion", "Lifestyle", "Tech", "Food Blogger", "Fitness", "Finance", "Traveller"].map((c) => (
                                            <option key={c} value={c}>
                                                {c}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            </div>

                            {isScouting && scoutStepText && (
                                <div className="flex items-center gap-2 text-xs text-purple-800 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/50 px-3 py-2 rounded-lg border border-purple-200 dark:border-purple-800">
                                    <RefreshCcwIcon className="w-3.5 h-3.5 animate-spin text-purple-600 shrink-0" />
                                    <span className="font-medium">{scoutStepText}</span>
                                </div>
                            )}
                        </div>

                        <div className="px-5 py-3.5 bg-slate-50 dark:bg-zinc-900/90 border-t border-slate-100 dark:border-zinc-800 flex items-center justify-between">
                            <button
                                type="button"
                                onClick={() =>
                                    setBatchUrlsText(
                                        "https://www.instagram.com/reel/DeecVUIyqsk/\nhttps://www.instagram.com/itistanyasingh/\nhttps://www.instagram.com/letshyphen/"
                                    )
                                }
                                className="text-xs text-purple-600 hover:underline font-medium cursor-pointer"
                            >
                                Load sample links
                            </button>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    disabled={isScouting}
                                    onClick={() => setBatchModalOpen(false)}
                                    className="h-8 px-3 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-medium text-slate-700 dark:text-zinc-300 cursor-pointer"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    disabled={isScouting || !batchUrlsText.trim()}
                                    onClick={() => {
                                        const lines = batchUrlsText
                                            .split(/[\r\n,]+/)
                                            .map((l) => l.trim())
                                            .filter(Boolean);
                                        runLiveScout({ customUrls: lines });
                                    }}
                                    className="h-8 px-4 rounded-md bg-[#FFE600] hover:bg-[#F2DC00] text-slate-950 font-semibold text-xs flex items-center gap-1.5 disabled:opacity-50 cursor-pointer shadow-xs"
                                >
                                    <SparklesIcon className={`w-3.5 h-3.5 ${isScouting ? "animate-spin" : ""}`} />
                                    <span>{isScouting ? "Ingesting & Enriching..." : "Ingest & Auto-Store (4-Tier)"}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Slide-over Detail Drawer */}
            {selectedCreator && (
                <CreatorDetailDrawer
                    creator={selectedCreator}
                    onClose={() => setSelectedCreator(null)}
                    onUpdate={(updated) => {
                        setSelectedCreator(updated);
                        setCreators((prev) => prev.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
                    }}
                />
            )}
        </div>
    );
}
