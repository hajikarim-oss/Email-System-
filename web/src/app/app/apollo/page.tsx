import React, { useState, useEffect } from "react";
import { motion } from "framer-motion";
import {
    Page,
    PageTopbar,
    PageBody,
} from "@/components/layout/Page";
import {
    SearchIcon,
    DatabaseIcon,
    CheckCircle2Icon,
    RefreshCwIcon,
    FilterIcon,
    UsersIcon,
    BuildingIcon,
    MapPinIcon,
    MailIcon,
    LinkedinIcon,
    SparklesIcon,
    ExternalLinkIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    ChevronDownIcon,
    DownloadCloudIcon,
    BriefcaseIcon,
    ArrowUpRightIcon,
    PlusIcon,
    FileTextIcon,
    LayersIcon,
    XIcon,
    Trash2Icon,
    CopyIcon,
    GlobeIcon,
    ClockIcon,
} from "lucide-react";
import toast from "react-hot-toast";
import { NewCampaignDialog } from "@/components/app/campaigns/NewCampaignDialog";
import type { ContactDraftItem } from "@/components/app/campaigns/ContactsStep";

interface ApolloSearchResultItem {
    id: string;
    first_name: string;
    last_name_obfuscated?: string;
    title?: string;
    has_email: boolean;
    has_direct_phone?: string;
    has_city?: boolean;
    has_country?: boolean;
    alreadyInDb?: boolean;
    justAutoStored?: boolean;
    status?: string;
    last_contacted_at?: string;
    last_outcome?: string;
    outreach_state?: string;
    reply_classification?: string;
    days_since_last_contact?: number | null;
    organization?: {
        name?: string;
        has_industry?: boolean;
        has_phone?: boolean;
        has_city?: boolean;
        has_country?: boolean;
        has_employee_count?: boolean;
    };
}

interface SavedLeadItem {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    designation: string;
    categoryKey: string;
    domain: string;
    brandId: string;
    brandName: string;
    status?: string;
    lastContactedAt?: string;
    lastOutcome?: string;
    outreachState?: string;
    replyClassification?: string;
    daysSinceLastContact?: number | null;
    customData?: {
        linkedin_url?: string;
        city?: string;
        state?: string;
        country?: string;
        companyRevenue?: string;
        companyEmployees?: number;
        companyTechnologies?: string[];
        email_status?: string;
    };
    createdAt: string;
    thesisId?: string | null;
}

const TITLE_PRESETS = [
    { label: "Founders & C-Suite", titles: ["Founder", "Co-Founder", "CEO", "Managing Director"] },
    { label: "Marketing & Growth", titles: ["Chief Marketing Officer", "CMO", "VP Marketing", "Head of Growth", "Director of Marketing"] },
    { label: "E-commerce & Brand", titles: ["Head of E-Commerce", "Brand Director", "VP Brand", "Head of Digital"] },
    { label: "Custom", titles: [] },
];

const LOCATION_PRESETS = ["India", "United States", "United Kingdom", "Singapore", "Bengaluru", "Mumbai", "Delhi"];

const SIZE_PRESETS = [
    { label: "1 - 10", value: "1,10" },
    { label: "11 - 50", value: "11,50" },
    { label: "51 - 200", value: "51,200" },
    { label: "201 - 500", value: "201,500" },
    { label: "500+", value: "501,10000" },
];

export default function ApolloLeadExplorerPage() {
    const [activeTab, setActiveTab] = useState<"search" | "saved">("search");

    // Search filters
    const [selectedPreset, setSelectedPreset] = useState<string>("Founders & C-Suite");
    const [customTitles, setCustomTitles] = useState<string>("Founder, Co-Founder, CEO");
    const [keywords, setKeywords] = useState<string>("");
    const [location, setLocation] = useState<string>("India");
    const [domainFilter, setDomainFilter] = useState<string>("");
    const [selectedSizes, setSelectedSizes] = useState<string[]>([]);
    const [autoStore, setAutoStore] = useState<boolean>(false);

    // Search state
    const [page, setPage] = useState<number>(1);
    const [searchResults, setSearchResults] = useState<ApolloSearchResultItem[]>([]);
    const [totalResults, setTotalResults] = useState<number>(0);
    const [isSearching, setIsSearching] = useState<boolean>(false);
    const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
    const [selectedPersonIds, setSelectedPersonIds] = useState<Set<string>>(new Set());

    // Saving / enriching state
    const [isSaving, setIsSaving] = useState<boolean>(false);
    const [saveProgress, setSaveProgress] = useState<string>("");

    // Saved database leads state
    const [savedLeads, setSavedLeads] = useState<SavedLeadItem[]>([]);
    const [totalSaved, setTotalSaved] = useState<number>(0);
    const [totalDatabaseContacts, setTotalDatabaseContacts] = useState<number>(51744);
    const [isLoadingSaved, setIsLoadingSaved] = useState<boolean>(false);
    const [savedSearchQuery, setSavedSearchQuery] = useState<string>("");
    const [selectedSavedLeadIds, setSelectedSavedLeadIds] = useState<Set<string>>(new Set());

    // Batch & View state for recently selected contacts (shows new ones every time)
    const [currentBatchLeads, setCurrentBatchLeads] = useState<SavedLeadItem[]>([]);
    const [recentlySelectedView, setRecentlySelectedView] = useState<"batch" | "all">("batch");

    // Search Templates / Lead Personas state
    const [searchTemplates, setSearchTemplates] = useState<{ id: string; name: string; titles: string; location: string; domain?: string }[]>(() => {
        try {
            const raw = localStorage.getItem("tbm_lead_search_templates");
            return raw ? JSON.parse(raw) : [
                { id: "founders_india", name: "Founders & C-Suite", titles: "Founder, Co-Founder, CEO, Managing Director", location: "India" },
                { id: "growth_marketing", name: "Marketing & Growth", titles: "Chief Marketing Officer, CMO, VP Marketing, Head of Growth", location: "India" },
                { id: "ecommerce_brand", name: "E-commerce & Brand", titles: "Head of E-Commerce, Brand Director, VP Brand", location: "India", domain: "ecommerce, d2c" },
                { id: "fashion_apparel", name: "Fashion & Apparel", titles: "Chief Marketing Officer, CMO, VP Marketing, Head of Growth", location: "India", domain: "fashion" },
            ];
        } catch {
            return [];
        }
    });
    const [isSavingTemplate, setIsSavingTemplate] = useState<boolean>(false);
    const [newTemplateName, setNewTemplateName] = useState<string>("");

    // Campaign creation modal state
    const [isNewCampaignOpen, setIsNewCampaignOpen] = useState<boolean>(false);
    const [campaignInitialContacts, setCampaignInitialContacts] = useState<ContactDraftItem[]>([]);

    // Apollo Templates state
    const [apolloTemplates, setApolloTemplates] = useState<any[]>([]);
    const [apolloSequences, setApolloSequences] = useState<any[]>([]);
    const [showTemplatesModal, setShowTemplatesModal] = useState<boolean>(false);
    const [isLoadingTemplates, setIsLoadingTemplates] = useState<boolean>(false);
    const [selectedSequence, setSelectedSequence] = useState<any | null>(null);
    const [isLoadingSequence, setIsLoadingSequence] = useState<boolean>(false);

    const fetchApolloTemplates = async () => {
        setIsLoadingTemplates(true);
        setSelectedSequence(null);
        try {
            const res = await fetch("/api/apollo/templates");
            const data = await res.json();
            setApolloTemplates(data.templates || []);
            setApolloSequences(data.sequences || []);
            setShowTemplatesModal(true);
        } catch {
            toast.error("Failed to load Apollo templates");
        } finally {
            setIsLoadingTemplates(false);
        }
    };

    const handleSelectSequence = async (seq: any) => {
        if (selectedSequence?.id === seq.id) {
            setSelectedSequence(null);
            return;
        }
        setIsLoadingSequence(true);
        try {
            const res = await fetch(`/api/apollo/sequence?id=${seq.id}`);
            const data = await res.json();
            setSelectedSequence(data);
        } catch {
            toast.error("Failed to load sequence email steps");
        } finally {
            setIsLoadingSequence(false);
        }
    };

    const copyToClipboard = (text: string, label: string = "Copy") => {
        navigator.clipboard.writeText(text);
        toast.success(`Copied ${label} to clipboard!`);
    };

    const toggleSelectSavedLead = (id: string) => {
        setSelectedSavedLeadIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const displayedSavedLeads =
        recentlySelectedView === "batch" && currentBatchLeads.length > 0
            ? currentBatchLeads
            : savedLeads;

    const selectAllSavedLeads = () => {
        if (selectedSavedLeadIds.size === displayedSavedLeads.length) {
            setSelectedSavedLeadIds(new Set());
        } else {
            setSelectedSavedLeadIds(new Set(displayedSavedLeads.map((l) => l.id)));
        }
    };

    const handleCreateCampaign = () => {
        const pool = displayedSavedLeads;
        const selected = pool.filter((l) => selectedSavedLeadIds.has(l.id));
        if (selected.length === 0) {
            toast.error("Please select at least one contact to create a campaign");
            return;
        }

        const draftContacts: ContactDraftItem[] = selected.map((l) => ({
            id: l.id,
            email: l.email,
            first_name: l.firstName,
            last_name: l.lastName,
            company: l.brandName || l.domain,
            role: l.designation,
            source: "database",
        }));

        setCampaignInitialContacts(draftContacts);
        setIsNewCampaignOpen(true);
    };

    const handleDeleteLead = async (leadId: string) => {
        try {
            const res = await fetch(`/api/apollo/lead?id=${leadId}`, { method: "DELETE" });
            if (res.ok) {
                toast.success("Contact removed from database");
                fetchSavedLeads();
            } else {
                toast.error("Failed to delete contact");
            }
        } catch {
            toast.error("Failed to delete contact");
        }
    };

    // Fetch saved leads from DB
    const fetchSavedLeads = async () => {
        setIsLoadingSaved(true);
        try {
            const queryParam = savedSearchQuery ? `&search=${encodeURIComponent(savedSearchQuery)}` : "";
            const res = await fetch(`/api/apollo/saved?limit=100${queryParam}`);
            const data = await res.json();
            setSavedLeads(data.leads || []);
            setTotalSaved(data.total || 0);
            if (data.totalDatabaseContacts) {
                setTotalDatabaseContacts(data.totalDatabaseContacts);
            }
        } catch {
            toast.error("Failed to load saved leads from database");
        } finally {
            setIsLoadingSaved(false);
        }
    };

    useEffect(() => {
        fetchSavedLeads();
    }, [savedSearchQuery]);

    // Handle Title Preset Selection
    const handlePresetChange = (presetName: string) => {
        setSelectedPreset(presetName);
        const preset = TITLE_PRESETS.find((p) => p.label === presetName);
        if (preset && preset.titles.length > 0) {
            setCustomTitles(preset.titles.join(", "));
        }
    };

    const handleApplySearchTemplate = (tpl: any) => {
        setSelectedPreset(tpl.name);
        setCustomTitles(tpl.titles || "");
        if (tpl.location) setLocation(tpl.location);
        if (tpl.domain !== undefined) setDomainFilter(tpl.domain);
        toast.success(`Loaded "${tpl.name}" search template`);
    };

    const handleSaveSearchTemplate = () => {
        if (!newTemplateName.trim()) {
            toast.error("Please enter a template name");
            return;
        }
        const newTpl = {
            id: `tpl_${Date.now()}`,
            name: newTemplateName.trim(),
            titles: customTitles,
            location: location,
            domain: domainFilter,
        };
        const updated = [...searchTemplates, newTpl];
        setSearchTemplates(updated);
        try {
            localStorage.setItem("tbm_lead_search_templates", JSON.stringify(updated));
        } catch {}
        setNewTemplateName("");
        setIsSavingTemplate(false);
        toast.success(`Saved "${newTpl.name}" lead search template!`);
    };

    const toggleSize = (sizeVal: string) => {
        setSelectedSizes((prev) =>
            prev.includes(sizeVal) ? prev.filter((s) => s !== sizeVal) : [...prev, sizeVal]
        );
    };

    // Run Apollo Search
    const handleSearch = async (targetPage = 1) => {
        setIsSearching(true);
        setPage(targetPage);
        setSelectedPersonIds(new Set());

        try {
            const titles = customTitles
                .split(",")
                .map((t) => t.trim())
                .filter(Boolean);

            const payload: any = {
                page: targetPage,
                per_page: 25,
                autoVerifyAndStore: autoStore,
            };

            if (keywords.trim()) payload.q_keywords = keywords.trim();
            if (titles.length > 0) payload.person_titles = titles;
            if (location.trim()) payload.person_locations = [location.trim()];
            
            // Clean domain / company / industry fuzzy input
            let cleanFuzzy = domainFilter.trim().replace(/\s+(or|and)\s+brand\s+name/gi, "").trim();
            if (cleanFuzzy) payload.q_organization_domains = cleanFuzzy;
            if (selectedSizes.length > 0) payload.organization_num_employees_ranges = selectedSizes;

            const res = await fetch("/api/apollo/search", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });

            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.error || "Search failed");
            }

            const data = await res.json();
            setSearchResults(data.people || []);
            setTotalResults(data.total || 0);

            if (data.autoStoredCount > 0) {
                toast.success(`Deduplicated & auto-stored ${data.autoStoredCount} new verified contacts into Contacts!`);
                fetchSavedLeads();
            } else {
                toast.success(`Found ${Number(data.total).toLocaleString()} matching prospects`);
            }
        } catch (err: any) {
            toast.error(err.message || "Failed to search Apollo");
        } finally {
            setIsSearching(false);
        }
    };

    // Load More Leads Below (Infinite Expansion)
    const handleLoadMore = async () => {
        const nextPage = page + 1;
        setIsLoadingMore(true);

        try {
            const titles = customTitles
                .split(",")
                .map((t) => t.trim())
                .filter(Boolean);

            const payload: any = {
                page: nextPage,
                per_page: 25,
            };

            if (keywords.trim()) payload.q_keywords = keywords.trim();
            if (titles.length > 0) payload.person_titles = titles;
            if (location.trim()) payload.person_locations = [location.trim()];
            let cleanFuzzy = domainFilter.trim().replace(/\s+(or|and)\s+brand\s+name/gi, "").trim();
            if (cleanFuzzy) payload.q_organization_domains = cleanFuzzy;
            if (selectedSizes.length > 0) payload.organization_num_employees_ranges = selectedSizes;

            const res = await fetch("/api/apollo/search", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });

            const data = await res.json();
            if (data.people && data.people.length > 0) {
                setSearchResults((prev) => [...prev, ...data.people]);
                setPage(nextPage);
                toast.success(`Loaded ${data.people.length} more contacts below`);
            } else {
                toast("No more contacts available");
            }
        } catch {
            toast.error("Failed to load more contacts");
        } finally {
            setIsLoadingMore(false);
        }
    };

    // Selection toggle
    const toggleSelectPerson = (id: string) => {
        setSelectedPersonIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const selectAllOnPage = () => {
        if (selectedPersonIds.size === searchResults.length) {
            setSelectedPersonIds(new Set());
        } else {
            setSelectedPersonIds(new Set(searchResults.map((p) => p.id)));
        }
    };

    // Enrich and Save Batch
    const handleEnrichAndSave = async (idsToSave?: string[]) => {
        const ids = idsToSave || Array.from(selectedPersonIds);
        if (ids.length === 0) {
            toast.error("Please select at least one contact to save");
            return;
        }

        setIsSaving(true);
        setSaveProgress(`Enriching & saving ${ids.length} contacts...`);

        try {
            const res = await fetch("/api/apollo/enrich-and-save", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ personIds: ids }),
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.error || "Save failed");

            if (data.savedCount === 0 && data.errors && data.errors.length > 0) {
                const firstErr = data.errors[0]?.error || "Enrichment failed";
                toast.error(firstErr, { duration: 7000 });
                return;
            }

            if (data.errors && data.errors.length > 0) {
                toast.success(`Loaded ${data.savedCount} contacts from database! (${data.errors.length} new leads skipped: Apollo credit limit reached)`, { duration: 6000 });
            } else {
                const allExisting = data.saved && data.saved.length > 0 && data.saved.every((s: any) => s.alreadyStored);
                if (allExisting) {
                    toast.success(`Loaded ${data.savedCount} contacts from your database! (0 Apollo credits consumed)`);
                } else {
                    toast.success(`Successfully saved ${data.savedCount} leads into your database!`);
                }
            }
            setSelectedPersonIds(new Set());
            await fetchSavedLeads();

            // Set current batch to the newly saved leads, pre-select all, and automatically switch tab!
            if (data.saved && data.saved.length > 0) {
                const batchItems: SavedLeadItem[] = data.saved.map((s: any) => ({
                    id: s.leadId || s.id,
                    email: s.email,
                    firstName: s.firstName || s.first_name,
                    lastName: s.lastName || s.last_name,
                    designation: s.designation || s.title,
                    brandId: s.brandId,
                    brandName: s.brandName || s.company,
                    domain: s.domain,
                    categoryKey: s.categoryKey,
                    customData: {
                        apolloId: s.apolloId,
                        city: s.city,
                        country: s.country,
                        linkedin_url: s.linkedin_url,
                        companyEmployees: s.companyEmployees,
                        companyTechnologies: s.companyTechnologies,
                    },
                    createdAt: new Date().toISOString(),
                }));

                setCurrentBatchLeads(batchItems);
                setRecentlySelectedView("batch");
                setSelectedSavedLeadIds(new Set(batchItems.map((b) => b.id)));
                setActiveTab("saved");
            }
        } catch (err: any) {
            toast.error(err.message || "Failed to enrich and save");
        } finally {
            setIsSaving(false);
            setSaveProgress("");
        }
    };

    return (
        <Page className="bg-[#FAF9F5]">
            <PageTopbar
                eyebrow="Apollo Contacts Explorer"
                subtitle="Local-first search across saved DB & Apollo network"
            >
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={fetchApolloTemplates}
                        disabled={isLoadingTemplates}
                        className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg border border-stone-200/90 bg-white hover:bg-[#FAF9F5] hover:border-stone-300 text-stone-700 transition cursor-pointer"
                    >
                        {isLoadingTemplates ? (
                            <RefreshCwIcon className="w-3.5 h-3.5 animate-spin text-stone-500" />
                        ) : (
                            <FileTextIcon className="w-3.5 h-3.5 text-stone-500" />
                        )}
                        Apollo Sequences
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            if (activeTab === "search") handleSearch(page);
                            else fetchSavedLeads();
                        }}
                        className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded-lg border border-stone-200/90 bg-white hover:bg-[#FAF9F5] hover:border-stone-300 text-stone-700 transition cursor-pointer"
                    >
                        <RefreshCwIcon className="w-3.5 h-3.5 text-stone-500" />
                        Refresh
                    </button>
                </div>
            </PageTopbar>

            <PageBody className="p-6 space-y-5 max-w-[1440px] w-full mx-auto">
                {/* Unified Hairline KPI Strip with Obsidian Command Anchor */}
                <motion.div
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-stone-200/70"
                >
                    <div className="relative overflow-hidden bg-[#111113] text-white px-5 py-4">
                        <div
                            aria-hidden="true"
                            className="pointer-events-none absolute -top-12 -right-12 w-36 h-36 rounded-full bg-[#FFE600]/[0.12] blur-2xl"
                        />
                        <div className="relative z-10">
                            <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-[0.12em] text-stone-400 font-medium">
                                <span className="w-1.5 h-1.5 rounded-full bg-[#FFE600]" />
                                Contacts in DB
                            </div>
                            <div className="mt-1.5 text-[24px] font-semibold tracking-tight tabular-nums text-[#FFE600] leading-none">
                                {totalDatabaseContacts.toLocaleString()}
                            </div>
                            <div className="mt-1.5 text-[11.5px] text-stone-400">
                                Searched 1st before Apollo
                            </div>
                        </div>
                    </div>

                    <div className="px-5 py-4 bg-white">
                        <div className="text-[11px] uppercase tracking-[0.12em] text-stone-500 font-medium">
                            Apollo Enriched
                        </div>
                        <div className="mt-1.5 text-[24px] font-semibold tracking-tight tabular-nums text-stone-950 leading-none">
                            {totalSaved.toLocaleString()}
                        </div>
                        <div className="mt-1.5 text-[11.5px] text-stone-500">
                            Verified & stored via API
                        </div>
                    </div>

                    <div className="px-5 py-4 bg-white">
                        <div className="text-[11px] uppercase tracking-[0.12em] text-stone-500 font-medium">
                            Apollo API Status
                        </div>
                        <div className="mt-1.5 flex items-center gap-2 text-[20px] font-semibold tracking-tight text-stone-950 leading-none">
                            <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                            Connected
                        </div>
                        <div className="mt-2 text-[11.5px] text-stone-500">
                            Official mixed_people active
                        </div>
                    </div>

                    <div className="px-5 py-4 bg-white">
                        <div className="text-[11px] uppercase tracking-[0.12em] text-stone-500 font-medium">
                            Search Strategy
                        </div>
                        <div className="mt-1.5 text-[20px] font-semibold tracking-tight text-stone-950 leading-none">
                            Local-First
                        </div>
                        <div className="mt-2 text-[11.5px] text-stone-500">
                            DB matches top · Apollo 2nd
                        </div>
                    </div>
                </motion.div>

                {/* Framer Motion Sliding Tab Switcher */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="inline-flex items-center p-1 rounded-xl bg-white border border-stone-200/90">
                        <button
                            type="button"
                            onClick={() => setActiveTab("search")}
                            className={`relative px-3.5 py-1.5 text-xs rounded-lg inline-flex items-center gap-2 transition-colors cursor-pointer ${
                                activeTab === "search"
                                    ? "text-white font-semibold"
                                    : "text-stone-600 hover:text-stone-950 font-medium"
                            }`}
                        >
                            {activeTab === "search" && (
                                <motion.span
                                    layoutId="apollo-active-tab"
                                    className="absolute inset-0 rounded-lg bg-[#111113]"
                                    transition={{ type: "spring", stiffness: 460, damping: 34 }}
                                />
                            )}
                            <span className="relative z-10 inline-flex items-center gap-2">
                                <SearchIcon className="w-3.5 h-3.5" />
                                Apollo Lead Search
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setActiveTab("saved")}
                            className={`relative px-3.5 py-1.5 text-xs rounded-lg inline-flex items-center gap-2 transition-colors cursor-pointer ${
                                activeTab === "saved"
                                    ? "text-white font-semibold"
                                    : "text-stone-600 hover:text-stone-950 font-medium"
                            }`}
                        >
                            {activeTab === "saved" && (
                                <motion.span
                                    layoutId="apollo-active-tab"
                                    className="absolute inset-0 rounded-lg bg-[#111113]"
                                    transition={{ type: "spring", stiffness: 460, damping: 34 }}
                                />
                            )}
                            <span className="relative z-10 inline-flex items-center gap-2">
                                <DatabaseIcon className="w-3.5 h-3.5" />
                                Recently Selected Contacts
                                <span
                                    className={`text-[11px] tabular-nums font-semibold ${
                                        activeTab === "saved" ? "text-[#FFE600]" : "text-stone-400"
                                    }`}
                                >
                                    {recentlySelectedView === "batch" && currentBatchLeads.length > 0
                                        ? currentBatchLeads.length
                                        : totalSaved}
                                </span>
                            </span>
                        </button>
                    </div>

                    {activeTab === "search" && totalResults > 0 && (
                        <span className="text-xs text-stone-500 tabular-nums">
                            <span className="font-semibold text-stone-900">{totalResults.toLocaleString()}</span> prospects matched
                        </span>
                    )}
                </div>

                {activeTab === "search" ? (
                    <motion.div
                        key="apollo-tab-search"
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-5"
                    >
                        {/* Prospect Filters Panel */}
                        <div className="bg-white rounded-2xl border border-stone-200/90 p-5 space-y-4">
                            <div className="flex flex-wrap items-center justify-between gap-3 pb-3.5 border-b border-stone-100">
                                <div className="flex items-center gap-2">
                                    <FilterIcon className="w-3.5 h-3.5 text-stone-500" />
                                    <span className="text-[11.5px] font-semibold uppercase tracking-[0.1em] text-stone-700">
                                        Prospect Filters
                                    </span>
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="text-[11px] text-stone-400 font-medium mr-1">Templates:</span>
                                    {searchTemplates.map((tpl) => (
                                        <button
                                            key={tpl.id}
                                            type="button"
                                            onClick={() => handleApplySearchTemplate(tpl)}
                                            className={`px-2.5 py-1 text-[11.5px] rounded-lg font-medium transition cursor-pointer ${
                                                selectedPreset === tpl.name
                                                    ? "bg-[#111113] text-white"
                                                    : "bg-[#FAF9F5] text-stone-600 border border-stone-200/80 hover:border-stone-300 hover:text-stone-950"
                                            }`}
                                        >
                                            {tpl.name}
                                        </button>
                                    ))}
                                    <button
                                        type="button"
                                        onClick={() => setIsSavingTemplate(!isSavingTemplate)}
                                        className="px-2.5 py-1 text-[11.5px] rounded-lg font-medium border border-dashed border-stone-300 text-stone-600 hover:border-stone-500 hover:text-stone-950 transition inline-flex items-center gap-1 cursor-pointer"
                                    >
                                        <PlusIcon className="w-3 h-3 text-stone-500" />
                                        Save Template
                                    </button>
                                </div>
                            </div>

                            {/* Save Search Template Bar */}
                            {isSavingTemplate && (
                                <div className="flex items-center gap-2 p-2.5 bg-[#FAF9F5] rounded-xl border border-stone-200/90 text-xs">
                                    <span className="font-medium text-stone-700 shrink-0">Template name:</span>
                                    <input
                                        type="text"
                                        value={newTemplateName}
                                        onChange={(e) => setNewTemplateName(e.target.value)}
                                        placeholder="e.g. P&G Decision Makers, D2C Founders..."
                                        className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-stone-200/90 bg-white focus:outline-none focus:border-stone-400"
                                    />
                                    <button
                                        type="button"
                                        onClick={handleSaveSearchTemplate}
                                        className="px-3 py-1.5 bg-[#111113] text-white rounded-lg font-medium hover:bg-stone-800 transition cursor-pointer"
                                    >
                                        Save
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setIsSavingTemplate(false)}
                                        className="px-2 py-1.5 text-stone-500 hover:text-stone-900 cursor-pointer"
                                    >
                                        Cancel
                                    </button>
                                </div>
                            )}

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div>
                                    <label className="block text-[11.5px] font-medium text-stone-600 mb-1.5">
                                        Job Titles (comma-separated)
                                    </label>
                                    <input
                                        type="text"
                                        value={customTitles}
                                        onChange={(e) => setCustomTitles(e.target.value)}
                                        placeholder="Chief Marketing Officer, CMO, VP Marketing, Head of Growth"
                                        className="w-full text-xs rounded-lg border border-stone-200/90 px-3 py-2 bg-[#FAF9F5]/60 focus:bg-white focus:outline-none focus:border-stone-400 transition"
                                    />
                                </div>

                                <div>
                                    <label className="block text-[11.5px] font-medium text-stone-600 mb-1.5">
                                        Location / Country
                                    </label>
                                    <input
                                        type="text"
                                        value={location}
                                        onChange={(e) => setLocation(e.target.value)}
                                        placeholder="India, United States, Mumbai..."
                                        className="w-full text-xs rounded-lg border border-stone-200/90 px-3 py-2 bg-[#FAF9F5]/60 focus:bg-white focus:outline-none focus:border-stone-400 transition"
                                    />
                                </div>

                                <div>
                                    <label className="block text-[11.5px] font-medium text-stone-600 mb-1.5">
                                        Company, Industry, or Domain
                                    </label>
                                    <input
                                        type="text"
                                        value={domainFilter}
                                        onChange={(e) => setDomainFilter(e.target.value)}
                                        placeholder="e.g. fashion, food, d2c, tata cliq, domain.com"
                                        className="w-full text-xs rounded-lg border border-stone-200/90 px-3 py-2 bg-[#FAF9F5]/60 focus:bg-white focus:outline-none focus:border-stone-400 transition"
                                    />
                                    {domainFilter.trim() && (
                                        <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-stone-600">
                                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                                            {/^(food|beverage|fmcg|drink|snack)/i.test(domainFilter.trim()) ? (
                                                <span>
                                                    Apollo Industry: <b className="text-stone-900">Food &amp; Beverages</b>
                                                </span>
                                            ) : /^(fashion|apparel|clothing|streetwear|shoes|footwear)/i.test(domainFilter.trim()) ? (
                                                <span>
                                                    Apollo Industry: <b className="text-stone-900">Apparel &amp; Fashion</b>
                                                </span>
                                            ) : /^(procter|p&g|pg\b|unilever|hul\b|itc\b|nestle|pepsi|coca|coke|mondelez|cadbury|loreal)/i.test(domainFilter.trim()) ? (
                                                <span>
                                                    Enterprise Brand: <b className="text-stone-900">{domainFilter.trim()}</b> (auto-mapped domain &amp; local DB)
                                                </span>
                                            ) : /^(retail|ecommerce|d2c|e-commerce)/i.test(domainFilter.trim()) ? (
                                                <span>
                                                    Apollo Industry: <b className="text-stone-900">Retail &amp; E-Commerce</b>
                                                </span>
                                            ) : /^(saas|software|tech|fintech|it)/i.test(domainFilter.trim()) ? (
                                                <span>
                                                    Apollo Industry: <b className="text-stone-900">Software &amp; Technology</b>
                                                </span>
                                            ) : domainFilter.includes(".") ? (
                                                <span>
                                                    Target Domain: <b className="text-stone-900 font-mono">{domainFilter.trim()}</b>
                                                </span>
                                            ) : (
                                                <span>
                                                    Target Company: <b className="text-stone-900">{domainFilter.trim()}</b>
                                                </span>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-stone-100">
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="text-[11.5px] text-stone-500 font-medium mr-1">Company Size:</span>
                                    {SIZE_PRESETS.map((sz) => (
                                        <button
                                            key={sz.value}
                                            type="button"
                                            onClick={() => toggleSize(sz.value)}
                                            className={`px-2.5 py-1 text-[11.5px] rounded-lg font-medium border tabular-nums transition cursor-pointer ${
                                                selectedSizes.includes(sz.value)
                                                    ? "bg-[#111113] border-[#111113] text-white"
                                                    : "bg-white border-stone-200/90 text-stone-600 hover:bg-[#FAF9F5] hover:border-stone-300"
                                            }`}
                                        >
                                            {sz.label}
                                        </button>
                                    ))}
                                </div>

                                <div className="flex flex-wrap items-center gap-4">
                                    <label className="flex items-center gap-2 cursor-pointer select-none">
                                        <input
                                            type="checkbox"
                                            checked={autoStore}
                                            onChange={(e) => setAutoStore(e.target.checked)}
                                            className="rounded border-stone-300 text-stone-900 focus:ring-stone-500"
                                        />
                                        <span className="text-xs font-medium text-stone-700 inline-flex items-center gap-1.5">
                                            <SparklesIcon className="w-3.5 h-3.5 text-stone-500" />
                                            Auto-verify &amp; store into Contacts
                                        </span>
                                    </label>

                                    <button
                                        type="button"
                                        onClick={() => handleSearch(1)}
                                        disabled={isSearching}
                                        className="inline-flex items-center gap-2 h-9 px-4 text-xs font-semibold rounded-lg bg-[#FFE600] hover:bg-[#F2DC00] text-stone-950 border border-black/10 disabled:opacity-50 transition shadow-xs cursor-pointer"
                                    >
                                        {isSearching ? (
                                            <RefreshCwIcon className="w-3.5 h-3.5 animate-spin" />
                                        ) : (
                                            <SearchIcon className="w-3.5 h-3.5" />
                                        )}
                                        Search Apollo Network
                                    </button>
                                </div>
                            </div>
                        </div>

                        {/* Search Results Ledger */}
                        {searchResults.length > 0 && (
                            <motion.div
                                initial={{ opacity: 0, y: 8 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                                className="bg-white rounded-2xl border border-stone-200/90 overflow-hidden"
                            >
                                <div className="px-5 py-3 border-b border-stone-200/80 bg-[#FAF9F5]/80 flex flex-wrap items-center justify-between gap-3">
                                    <div className="flex items-center gap-3">
                                        <input
                                            type="checkbox"
                                            checked={
                                                searchResults.length > 0 &&
                                                selectedPersonIds.size === searchResults.length
                                            }
                                            onChange={selectAllOnPage}
                                            className="rounded border-stone-300 text-stone-900 focus:ring-stone-500 cursor-pointer"
                                        />
                                        <span className="text-xs font-medium text-stone-700 tabular-nums">
                                            <span className="font-semibold text-stone-950">{selectedPersonIds.size}</span> of {searchResults.length} selected
                                        </span>
                                    </div>

                                    <div className="flex items-center gap-3">
                                        {selectedPersonIds.size > 0 && (() => {
                                            const selectedList = searchResults.filter((p) => selectedPersonIds.has(p.id));
                                            const allSelectedInDb = selectedList.length > 0 && selectedList.every((p) => p.alreadyInDb);
                                            return (
                                                <button
                                                    type="button"
                                                    onClick={() => handleEnrichAndSave()}
                                                    disabled={isSaving}
                                                    className="inline-flex items-center gap-1.5 h-8 px-3.5 text-xs font-semibold rounded-lg bg-[#111113] text-white hover:bg-stone-800 transition disabled:opacity-50 cursor-pointer"
                                                >
                                                    {isSaving ? (
                                                        <RefreshCwIcon className="w-3.5 h-3.5 animate-spin" />
                                                    ) : allSelectedInDb ? (
                                                        <DatabaseIcon className="w-3.5 h-3.5 text-[#FFE600]" />
                                                    ) : (
                                                        <DownloadCloudIcon className="w-3.5 h-3.5 text-[#FFE600]" />
                                                    )}
                                                    {isSaving
                                                        ? saveProgress || "Processing..."
                                                        : allSelectedInDb
                                                        ? `Select & Review in Contacts (${selectedPersonIds.size})`
                                                        : `Verify & Store Selected (${selectedPersonIds.size})`}
                                                </button>
                                            );
                                        })()}
                                        <span className="text-xs text-stone-500 tabular-nums">
                                            Page {page} of {Math.max(1, Math.ceil(totalResults / 25))}
                                        </span>
                                    </div>
                                </div>

                                <div className="divide-y divide-stone-100">
                                    {searchResults.map((person, idx) => {
                                        const isSelected = selectedPersonIds.has(person.id);
                                        const showLocalDbHeader = idx === 0 && person.alreadyInDb;
                                        const showApolloHeader = !person.alreadyInDb && (idx === 0 || searchResults[idx - 1]?.alreadyInDb);

                                        return (
                                            <React.Fragment key={person.id}>
                                                {showLocalDbHeader && (
                                                    <div className="bg-[#FAF9F5] border-b border-stone-200/80 px-5 py-2 flex items-center justify-between text-[11.5px]">
                                                        <div className="flex items-center gap-2 font-semibold text-stone-900">
                                                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                                            <span>
                                                                Local Contacts Match ·{" "}
                                                                <span className="tabular-nums">
                                                                    {searchResults.filter((p) => p.alreadyInDb).length}
                                                                </span>{" "}
                                                                found in DB
                                                            </span>
                                                        </div>
                                                        <span className="text-stone-500 tabular-nums">0 Credits · Full details</span>
                                                    </div>
                                                )}
                                                {showApolloHeader && (
                                                    <div className="bg-[#FAF9F5] border-b border-stone-200/80 px-5 py-2 flex items-center justify-between text-[11.5px]">
                                                        <div className="flex items-center gap-2 font-semibold text-stone-900">
                                                            <GlobeIcon className="w-3.5 h-3.5 text-stone-500" />
                                                            <span>Apollo Network Prospects</span>
                                                        </div>
                                                        <span className="text-stone-500">Auto-cached into local DB</span>
                                                    </div>
                                                )}
                                                <div
                                                    className={`px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[#FAF9F5] transition-colors ${
                                                        isSelected ? "bg-[#FAF9F5]" : ""
                                                    }`}
                                                >
                                                    <div className="flex items-start sm:items-center gap-3.5 min-w-0">
                                                        <input
                                                            type="checkbox"
                                                            checked={isSelected}
                                                            onChange={() => toggleSelectPerson(person.id)}
                                                            className="mt-1 sm:mt-0 rounded border-stone-300 text-stone-900 focus:ring-stone-500 cursor-pointer"
                                                        />

                                                        <div className="min-w-0">
                                                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                                                                <span className="text-[13.5px] font-semibold text-stone-950 tracking-tight">
                                                                    {person.first_name}{" "}
                                                                    {person.last_name_obfuscated || ""}
                                                                </span>
                                                                {person.has_email && (
                                                                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 font-medium">
                                                                        <MailIcon className="w-3 h-3 text-emerald-600" />
                                                                        Email
                                                                    </span>
                                                                )}
                                                                {person.has_direct_phone === "Yes" && (
                                                                    <span className="text-[11px] text-stone-600 font-medium">
                                                                        · Direct Phone
                                                                    </span>
                                                                )}
                                                                {person.alreadyInDb && (
                                                                    <span className="inline-flex items-center gap-1 text-[11px] text-stone-700 font-medium">
                                                                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                                                        In Contacts
                                                                    </span>
                                                                )}
                                                                {person.justAutoStored && (
                                                                    <span className="inline-flex items-center gap-1 text-[11px] text-amber-700 font-medium">
                                                                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                                                                        Auto-Stored
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="text-xs text-stone-600 mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5">
                                                                <span className="font-medium text-stone-800">
                                                                    {person.title || "Unknown Title"}
                                                                </span>
                                                                {person.organization?.name && (
                                                                    <span className="inline-flex items-center gap-1 text-stone-500">
                                                                        <BuildingIcon className="w-3 h-3 text-stone-400" />
                                                                        {person.organization.name}
                                                                    </span>
                                                                )}
                                                            </div>

                                                            {/* Contact History & Status — clean hairline telemetry */}
                                                            {person.alreadyInDb && (
                                                                <div className="mt-1.5 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11.5px]">
                                                                    {person.last_contacted_at ? (
                                                                        <span className="inline-flex items-center gap-1 text-stone-500 tabular-nums">
                                                                            <ClockIcon className="w-3 h-3 text-stone-400" />
                                                                            Last contacted{" "}
                                                                            <span className="font-medium text-stone-800">
                                                                                {person.days_since_last_contact != null
                                                                                    ? `${person.days_since_last_contact}d ago`
                                                                                    : new Date(person.last_contacted_at).toLocaleDateString()}
                                                                            </span>
                                                                        </span>
                                                                    ) : (
                                                                        <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                                                                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                                                            Never contacted
                                                                        </span>
                                                                    )}

                                                                    {person.status === "REPLIED" || person.reply_classification === "POSITIVE" ? (
                                                                        <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                                                                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                                                            Replied ({person.last_outcome || "Positive"})
                                                                        </span>
                                                                    ) : person.status === "BOUNCED" ? (
                                                                        <span className="inline-flex items-center gap-1.5 text-rose-600 font-medium">
                                                                            <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                                                                            Bounced
                                                                        </span>
                                                                    ) : person.last_outcome === "opened" ? (
                                                                        <span className="inline-flex items-center gap-1.5 text-stone-700 font-medium">
                                                                            <span className="w-1.5 h-1.5 rounded-full bg-stone-500" />
                                                                            Opened
                                                                        </span>
                                                                    ) : person.last_outcome === "delivered" ? (
                                                                        <span className="inline-flex items-center gap-1.5 text-stone-600 font-medium">
                                                                            <span className="w-1.5 h-1.5 rounded-full bg-stone-400" />
                                                                            Delivered
                                                                        </span>
                                                                    ) : person.outreach_state === "IN_SEQUENCE" ? (
                                                                        <span className="inline-flex items-center gap-1.5 text-stone-700 font-medium">
                                                                            <span className="w-1.5 h-1.5 rounded-full bg-[#FFE600]" />
                                                                            In Sequence
                                                                        </span>
                                                                    ) : person.outreach_state === "DO_NOT_CONTACT_RECENTLY" ? (
                                                                        <span className="inline-flex items-center gap-1.5 text-amber-700 font-medium">
                                                                            <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                                                                            Contacted Recently
                                                                        </span>
                                                                    ) : (
                                                                        <span className="text-stone-500">
                                                                            {person.status || "Active in DB"}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                    </div>

                                                    <div className="flex items-center gap-2 shrink-0">
                                                        {person.alreadyInDb ? (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleEnrichAndSave([person.id])}
                                                                disabled={isSaving}
                                                                className="inline-flex items-center gap-1.5 h-7 px-3 text-xs font-medium text-stone-800 bg-white hover:bg-[#FAF9F5] rounded-lg border border-stone-200/90 hover:border-stone-300 transition cursor-pointer"
                                                                title="Stored in local database. Click to select and review in Contacts."
                                                            >
                                                                <CheckCircle2Icon className="w-3.5 h-3.5 text-emerald-600" />
                                                                Review in Contacts
                                                            </button>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleEnrichAndSave([person.id])}
                                                                disabled={isSaving}
                                                                className="inline-flex items-center gap-1.5 h-7 px-3 text-xs font-medium rounded-lg border border-stone-200/90 bg-white hover:bg-[#FAF9F5] hover:border-stone-300 text-stone-800 transition cursor-pointer"
                                                            >
                                                                <DownloadCloudIcon className="w-3.5 h-3.5 text-stone-500" />
                                                                Verify &amp; Store
                                                            </button>
                                                        )}
                                                    </div>
                                                </div>
                                            </React.Fragment>
                                        );
                                    })}
                                </div>

                                {/* Pagination & Load More */}
                                <div className="px-5 py-3 border-t border-stone-200/80 bg-[#FAF9F5]/80 flex flex-col sm:flex-row items-center justify-between gap-3">
                                    <div className="flex items-center gap-2">
                                        <button
                                            type="button"
                                            onClick={() => handleSearch(Math.max(1, page - 1))}
                                            disabled={page <= 1 || isSearching}
                                            className="inline-flex items-center gap-1 h-8 px-3 text-xs font-medium rounded-lg border border-stone-200/90 bg-white hover:bg-[#FAF9F5] text-stone-700 disabled:opacity-40 transition cursor-pointer"
                                        >
                                            <ChevronLeftIcon className="w-3.5 h-3.5" />
                                            Previous
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => handleSearch(page + 1)}
                                            disabled={page >= Math.ceil(totalResults / 25) || isSearching}
                                            className="inline-flex items-center gap-1 h-8 px-3 text-xs font-medium rounded-lg border border-stone-200/90 bg-white hover:bg-[#FAF9F5] text-stone-700 disabled:opacity-40 transition cursor-pointer"
                                        >
                                            Next
                                            <ChevronRightIcon className="w-3.5 h-3.5" />
                                        </button>
                                    </div>

                                    {searchResults.length < totalResults && (
                                        <button
                                            type="button"
                                            onClick={handleLoadMore}
                                            disabled={isLoadingMore}
                                            className="inline-flex items-center gap-2 h-8 px-4 text-xs font-semibold rounded-lg bg-[#111113] text-white hover:bg-stone-800 transition cursor-pointer"
                                        >
                                            {isLoadingMore ? (
                                                <RefreshCwIcon className="w-3.5 h-3.5 animate-spin" />
                                            ) : (
                                                <ChevronDownIcon className="w-3.5 h-3.5 text-[#FFE600]" />
                                            )}
                                            <span className="tabular-nums">
                                                Load More ({searchResults.length} of {totalResults.toLocaleString()})
                                            </span>
                                        </button>
                                    )}

                                    <span className="text-xs text-stone-500 tabular-nums">
                                        Showing {searchResults.length} of {totalResults.toLocaleString()} · Page {page}
                                    </span>
                                </div>
                            </motion.div>
                        )}
                    </motion.div>
                ) : (
                    /* Recently Selected Contacts Tab */
                    <motion.div
                        key="apollo-tab-saved"
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-4"
                    >
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex flex-wrap items-center gap-3 flex-1">
                                {/* Batch vs All Switcher */}
                                <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-white border border-stone-200/90 text-xs">
                                    {currentBatchLeads.length > 0 && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setRecentlySelectedView("batch");
                                                setSelectedSavedLeadIds(new Set(currentBatchLeads.map((b) => b.id)));
                                            }}
                                            className={`relative px-3 py-1 rounded-md transition cursor-pointer ${
                                                recentlySelectedView === "batch"
                                                    ? "text-white font-semibold"
                                                    : "text-stone-600 hover:text-stone-950 font-medium"
                                            }`}
                                        >
                                            {recentlySelectedView === "batch" && (
                                                <motion.span
                                                    layoutId="apollo-saved-view-pill"
                                                    className="absolute inset-0 rounded-md bg-[#111113]"
                                                    transition={{ type: "spring", stiffness: 460, damping: 34 }}
                                                />
                                            )}
                                            <span className="relative z-10 tabular-nums">
                                                Current Batch ({currentBatchLeads.length})
                                            </span>
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setRecentlySelectedView("all");
                                            setSelectedSavedLeadIds(new Set(savedLeads.map((s) => s.id)));
                                        }}
                                        className={`relative px-3 py-1 rounded-md transition cursor-pointer ${
                                            recentlySelectedView === "all" || currentBatchLeads.length === 0
                                                ? "text-white font-semibold"
                                                : "text-stone-600 hover:text-stone-950 font-medium"
                                        }`}
                                    >
                                        {(recentlySelectedView === "all" || currentBatchLeads.length === 0) && (
                                            <motion.span
                                                layoutId="apollo-saved-view-pill"
                                                className="absolute inset-0 rounded-md bg-[#111113]"
                                                transition={{ type: "spring", stiffness: 460, damping: 34 }}
                                            />
                                        )}
                                        <span className="relative z-10 tabular-nums">
                                            All Stored ({savedLeads.length})
                                        </span>
                                    </button>
                                </div>

                                <div className="relative flex-1 max-w-xs">
                                    <SearchIcon className="w-3.5 h-3.5 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                                    <input
                                        type="text"
                                        value={savedSearchQuery}
                                        onChange={(e) => setSavedSearchQuery(e.target.value)}
                                        placeholder="Filter by name, email, company..."
                                        className="w-full h-8 pl-8 pr-3 text-xs rounded-lg border border-stone-200/90 bg-white focus:outline-none focus:border-stone-400 transition"
                                    />
                                </div>
                            </div>

                            <div className="flex items-center gap-3">
                                <span className="text-xs text-stone-500 tabular-nums">
                                    {displayedSavedLeads.length} showing
                                </span>
                                {selectedSavedLeadIds.size > 0 && (
                                    <button
                                        type="button"
                                        onClick={handleCreateCampaign}
                                        className="inline-flex items-center gap-1.5 h-8 px-3.5 text-xs font-semibold rounded-lg bg-[#FFE600] hover:bg-[#F2DC00] text-stone-950 border border-black/10 shadow-xs transition cursor-pointer"
                                    >
                                        <PlusIcon className="w-3.5 h-3.5" />
                                        <span className="tabular-nums">
                                            Create Campaign ({selectedSavedLeadIds.size})
                                        </span>
                                    </button>
                                )}
                            </div>
                        </div>

                        <div className="bg-white rounded-2xl border border-stone-200/90 overflow-hidden">
                            {displayedSavedLeads.length > 0 && (
                                <div className="px-5 py-3 border-b border-stone-200/80 bg-[#FAF9F5]/80 flex items-center justify-between">
                                    <div className="flex items-center gap-3">
                                        <input
                                            type="checkbox"
                                            checked={
                                                displayedSavedLeads.length > 0 &&
                                                selectedSavedLeadIds.size === displayedSavedLeads.length
                                            }
                                            onChange={selectAllSavedLeads}
                                            className="rounded border-stone-300 text-stone-900 focus:ring-stone-500 cursor-pointer"
                                        />
                                        <span className="text-xs font-medium text-stone-700 tabular-nums">
                                            <span className="font-semibold text-stone-950">{selectedSavedLeadIds.size}</span> of {displayedSavedLeads.length} selected
                                        </span>
                                    </div>
                                    <span className="text-[11px] text-stone-400">
                                        Select contacts to launch a campaign
                                    </span>
                                </div>
                            )}

                            {isLoadingSaved ? (
                                <div className="p-10 text-center text-xs text-stone-500">
                                    Loading stored leads...
                                </div>
                            ) : displayedSavedLeads.length === 0 ? (
                                <div className="p-12 text-center">
                                    <DatabaseIcon className="w-5 h-5 text-stone-400 mx-auto mb-2.5" />
                                    <p className="font-editorial text-[19px] text-stone-900 tracking-tight">
                                        {recentlySelectedView === "batch"
                                            ? "No contacts in this search batch yet"
                                            : "No stored contacts yet"}
                                    </p>
                                    <p className="text-xs text-stone-500 mt-1 max-w-sm mx-auto leading-relaxed">
                                        Use the Apollo Lead Search tab to discover decision-makers and verify them directly into Contacts.
                                    </p>
                                </div>
                            ) : (
                                <div className="divide-y divide-stone-100">
                                    {displayedSavedLeads.map((lead) => {
                                        const isSelected = selectedSavedLeadIds.has(lead.id);
                                        return (
                                            <div
                                                key={lead.id}
                                                className={`px-5 py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-[#FAF9F5] transition-colors ${
                                                    isSelected ? "bg-[#FAF9F5]" : ""
                                                }`}
                                            >
                                                <div className="flex items-start md:items-center gap-3.5 min-w-0">
                                                    <input
                                                        type="checkbox"
                                                        checked={isSelected}
                                                        onChange={() => toggleSelectSavedLead(lead.id)}
                                                        className="mt-1 md:mt-0 rounded border-stone-300 text-stone-900 focus:ring-stone-500 cursor-pointer"
                                                    />

                                                    <div className="space-y-1 min-w-0">
                                                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                                            <span className="text-[13.5px] font-semibold text-stone-950 tracking-tight">
                                                                {lead.firstName} {lead.lastName}
                                                            </span>
                                                            {lead.designation && (
                                                                <span className="text-xs text-stone-500">
                                                                    · {lead.designation}
                                                                </span>
                                                            )}
                                                            {lead.categoryKey && (
                                                                <span className="px-1.5 py-0.5 rounded text-[10px] font-mono text-stone-600 bg-[#FAF9F5] border border-stone-200/90">
                                                                    {lead.categoryKey}
                                                                </span>
                                                            )}
                                                        </div>

                                                        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-stone-600">
                                                            <span className="font-mono text-[11.5px] text-stone-800 inline-flex items-center gap-1.5">
                                                                <MailIcon className="w-3 h-3 text-emerald-600" />
                                                                {lead.email}
                                                            </span>

                                                            <span className="font-medium text-stone-800 inline-flex items-center gap-1">
                                                                <BuildingIcon className="w-3 h-3 text-stone-400" />
                                                                {lead.brandName || lead.domain}
                                                            </span>

                                                            {lead.customData?.city && (
                                                                <span className="text-stone-500 inline-flex items-center gap-1">
                                                                    <MapPinIcon className="w-3 h-3 text-stone-400" />
                                                                    {lead.customData.city}, {lead.customData.country}
                                                                </span>
                                                            )}

                                                            {lead.customData?.companyEmployees && (
                                                                <span className="text-stone-500 tabular-nums">
                                                                    {lead.customData.companyEmployees.toLocaleString()} employees
                                                                </span>
                                                            )}
                                                        </div>

                                                        {/* Contact History & Status — clean semantic dots */}
                                                        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11.5px]">
                                                            {lead.lastContactedAt ? (
                                                                <span className="inline-flex items-center gap-1 text-stone-500 tabular-nums">
                                                                    <ClockIcon className="w-3 h-3 text-stone-400" />
                                                                    Last contacted{" "}
                                                                    <span className="font-medium text-stone-800">
                                                                        {lead.daysSinceLastContact != null
                                                                            ? `${lead.daysSinceLastContact}d ago`
                                                                            : new Date(lead.lastContactedAt).toLocaleDateString()}
                                                                    </span>
                                                                </span>
                                                            ) : (
                                                                <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                                                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                                                    Never contacted
                                                                </span>
                                                            )}

                                                            {lead.status === "REPLIED" || lead.replyClassification === "POSITIVE" ? (
                                                                <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                                                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                                                    Replied ({lead.lastOutcome || "Positive"})
                                                                </span>
                                                            ) : lead.status === "BOUNCED" ? (
                                                                <span className="inline-flex items-center gap-1.5 text-rose-600 font-medium">
                                                                    <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                                                                    Bounced
                                                                </span>
                                                            ) : lead.lastOutcome === "opened" ? (
                                                                <span className="inline-flex items-center gap-1.5 text-stone-700 font-medium">
                                                                    <span className="w-1.5 h-1.5 rounded-full bg-stone-500" />
                                                                    Opened
                                                                </span>
                                                            ) : lead.lastOutcome === "delivered" ? (
                                                                <span className="inline-flex items-center gap-1.5 text-stone-600 font-medium">
                                                                    <span className="w-1.5 h-1.5 rounded-full bg-stone-400" />
                                                                    Delivered
                                                                </span>
                                                            ) : (
                                                                <span className="text-stone-500">
                                                                    {lead.status || "Active in DB"}
                                                                </span>
                                                            )}
                                                        </div>

                                                        {lead.customData?.companyTechnologies &&
                                                            lead.customData.companyTechnologies.length > 0 && (
                                                                <div className="flex flex-wrap gap-1 pt-0.5">
                                                                    {lead.customData.companyTechnologies
                                                                        .slice(0, 5)
                                                                        .map((tech) => (
                                                                            <span
                                                                                key={tech}
                                                                                className="text-[10px] bg-[#FAF9F5] border border-stone-200/80 text-stone-600 px-1.5 py-0.5 rounded"
                                                                            >
                                                                                {tech}
                                                                            </span>
                                                                        ))}
                                                                </div>
                                                            )}
                                                    </div>
                                                </div>

                                                <div className="flex items-center gap-2 shrink-0">
                                                    {lead.customData?.linkedin_url && (
                                                        <a
                                                            href={lead.customData.linkedin_url}
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            className="p-1.5 text-stone-500 hover:text-stone-950 rounded-lg border border-stone-200/90 hover:bg-white transition"
                                                            title="View LinkedIn Profile"
                                                        >
                                                            <LinkedinIcon className="w-3.5 h-3.5" />
                                                        </a>
                                                    )}

                                                    <a
                                                        href={`/app/brain/theses`}
                                                        className="inline-flex items-center gap-1.5 h-7 px-3 text-xs font-medium rounded-lg bg-[#111113] text-white hover:bg-stone-800 transition"
                                                    >
                                                        <SparklesIcon className="w-3 h-3 text-[#FFE600]" />
                                                        {lead.thesisId ? "View Thesis" : "Generate Thesis"}
                                                    </a>

                                                    <button
                                                        type="button"
                                                        onClick={() => handleDeleteLead(lead.id)}
                                                        className="p-1.5 text-stone-400 hover:text-rose-600 rounded-lg border border-transparent hover:border-rose-200 hover:bg-rose-50/60 transition cursor-pointer"
                                                        title="Delete contact from database"
                                                    >
                                                        <Trash2Icon className="w-3.5 h-3.5" />
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    </motion.div>
                )}
            </PageBody>

            {/* Campaign Creation Dialog with Pre-Loaded Contacts */}
            <NewCampaignDialog
                open={isNewCampaignOpen}
                onClose={() => setIsNewCampaignOpen(false)}
                initialContacts={campaignInitialContacts}
            />

            {/* Apollo Stored Templates & Sequences Modal */}
            {showTemplatesModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4">
                    <motion.div
                        initial={{ opacity: 0, y: 10, scale: 0.98 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-white rounded-2xl shadow-2xl border border-stone-200/90 w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden"
                    >
                        <div className="px-5 py-4 border-b border-stone-200/90 flex items-center justify-between bg-[#FAF9F5]">
                            <div className="flex items-center gap-2">
                                <FileTextIcon className="w-4 h-4 text-stone-600" />
                                <h3 className="font-editorial text-[19px] font-normal tracking-tight text-stone-950">
                                    Stored Apollo Templates &amp; Sequences
                                </h3>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowTemplatesModal(false)}
                                className="p-1 text-stone-400 hover:text-stone-800 rounded-lg transition cursor-pointer"
                            >
                                <XIcon className="w-4 h-4" />
                            </button>
                        </div>

                        <div className="p-5 overflow-y-auto space-y-6">
                            {/* Templates */}
                            <div>
                                <h4 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-stone-500 mb-3 tabular-nums">
                                    Email Templates ({apolloTemplates.length})
                                </h4>
                                <div className="rounded-xl border border-stone-200/90 divide-y divide-stone-100 overflow-hidden">
                                    {apolloTemplates.map((t) => (
                                        <div
                                            key={t.id}
                                            className="p-4 bg-white hover:bg-[#FAF9F5] transition-colors space-y-2"
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-xs font-semibold text-stone-950">
                                                    {t.name}
                                                </span>
                                                <div className="flex items-center gap-2">
                                                    <button
                                                        type="button"
                                                        onClick={() => copyToClipboard(t.bodyText, "template body")}
                                                        className="inline-flex items-center gap-1 text-[11px] text-stone-600 hover:text-stone-950 px-2 py-0.5 rounded-md border border-stone-200/90 bg-white cursor-pointer"
                                                    >
                                                        <CopyIcon className="w-3 h-3" />
                                                        Copy
                                                    </button>
                                                    <span className="text-[10.5px] text-stone-400 font-mono tabular-nums">
                                                        {new Date(t.createdAt).toLocaleDateString()}
                                                    </span>
                                                </div>
                                            </div>
                                            {t.subject && (
                                                <div className="text-xs text-stone-700 flex items-center justify-between gap-2">
                                                    <div>
                                                        <span className="font-medium text-stone-500">Subject: </span>
                                                        {t.subject}
                                                    </div>
                                                    <button
                                                        type="button"
                                                        onClick={() => copyToClipboard(t.subject, "subject line")}
                                                        className="text-[10.5px] text-stone-500 hover:text-stone-900 cursor-pointer shrink-0"
                                                    >
                                                        Copy subject
                                                    </button>
                                                </div>
                                            )}
                                            <div className="text-[11px] text-stone-600 bg-[#FAF9F5] p-3 rounded-lg border border-stone-200/70 font-mono whitespace-pre-wrap">
                                                {t.bodyText}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            {/* Sequences */}
                            {apolloSequences.length > 0 && (
                                <div>
                                    <div className="flex items-center justify-between mb-3">
                                        <h4 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-stone-500 tabular-nums">
                                            Sequences &amp; Playbooks ({apolloSequences.length})
                                        </h4>
                                        <span className="text-[11px] text-stone-400">
                                            Click any sequence to inspect email steps
                                        </span>
                                    </div>

                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 mb-4">
                                        {apolloSequences.slice(0, 10).map((s) => {
                                            const isSelected = selectedSequence?.id === s.id;
                                            return (
                                                <button
                                                    key={s.id}
                                                    type="button"
                                                    onClick={() => handleSelectSequence(s)}
                                                    className={`p-3 rounded-xl border cursor-pointer transition text-left ${
                                                        isSelected
                                                            ? "border-[#111113] bg-[#111113] text-white"
                                                            : "border-stone-200/90 bg-white hover:bg-[#FAF9F5] text-stone-900"
                                                    }`}
                                                >
                                                    <span className={`text-xs font-semibold block truncate ${isSelected ? "text-white" : "text-stone-950"}`}>
                                                        {s.name}
                                                    </span>
                                                    <div className="flex items-center justify-between mt-1">
                                                        <span className={`text-[11px] tabular-nums ${isSelected ? "text-stone-400" : "text-stone-500"}`}>
                                                            {s.numSteps} touchpoint{s.numSteps === 1 ? "" : "s"}
                                                        </span>
                                                        <span className={`text-[10.5px] font-medium ${isSelected ? "text-[#FFE600]" : "text-stone-400"}`}>
                                                            {isSelected ? "Active" : "View steps →"}
                                                        </span>
                                                    </div>
                                                </button>
                                            );
                                        })}
                                    </div>

                                    {isLoadingSequence && (
                                        <div className="p-6 text-center text-xs text-stone-500 bg-[#FAF9F5] rounded-xl border border-dashed border-stone-200">
                                            <RefreshCwIcon className="w-4 h-4 animate-spin mx-auto mb-1 text-stone-400" />
                                            Loading email touches from Apollo...
                                        </div>
                                    )}

                                    {selectedSequence && !isLoadingSequence && (
                                        <div className="rounded-xl border border-stone-200/90 bg-[#FAF9F5] overflow-hidden">
                                            <div className="px-4 py-3 flex items-center justify-between border-b border-stone-200/80">
                                                <div>
                                                    <h5 className="text-xs font-semibold text-stone-950">
                                                        {selectedSequence.name}
                                                    </h5>
                                                    <p className="text-[11px] text-stone-500 tabular-nums">
                                                        {selectedSequence.steps?.length || 0} sequential outreach email{selectedSequence.steps?.length === 1 ? "" : "s"}
                                                    </p>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => setSelectedSequence(null)}
                                                    className="text-xs text-stone-500 hover:text-stone-900 cursor-pointer"
                                                >
                                                    Close
                                                </button>
                                            </div>

                                            <div className="divide-y divide-stone-200/70">
                                                {selectedSequence.steps?.map((st: any) => (
                                                    <div key={st.stepId} className="p-4 bg-white space-y-2">
                                                        <div className="flex items-center justify-between">
                                                            <div className="flex items-center gap-2">
                                                                <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-[#111113] text-[#FFE600] tabular-nums">
                                                                    Step {st.stepNumber}
                                                                </span>
                                                                <span className="text-[11px] text-stone-500 tabular-nums">
                                                                    {st.waitDays === 0
                                                                        ? "Immediate (Day 0)"
                                                                        : `Wait ${st.waitDays} days`}
                                                                </span>
                                                            </div>
                                                            <button
                                                                type="button"
                                                                onClick={() => copyToClipboard(st.bodyText, `Step ${st.stepNumber} email body`)}
                                                                className="inline-flex items-center gap-1 text-[11px] text-stone-600 hover:text-stone-950 px-2 py-0.5 rounded-md border border-stone-200/90 bg-[#FAF9F5] cursor-pointer"
                                                            >
                                                                <CopyIcon className="w-3 h-3" />
                                                                Copy Step {st.stepNumber}
                                                            </button>
                                                        </div>

                                                        {st.subject && (
                                                            <div className="text-xs font-medium text-stone-900">
                                                                <span className="text-stone-500 font-normal">Subject: </span>
                                                                {st.subject}
                                                            </div>
                                                        )}

                                                        <div className="text-[11px] text-stone-700 bg-[#FAF9F5] p-3 rounded-lg border border-stone-200/70 font-mono whitespace-pre-wrap">
                                                            {st.bodyText || st.bodyHtml || "(No body content)"}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        <div className="px-5 py-3 border-t border-stone-200/90 bg-[#FAF9F5] flex justify-end">
                            <button
                                type="button"
                                onClick={() => setShowTemplatesModal(false)}
                                className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-[#111113] text-white hover:bg-stone-800 transition cursor-pointer"
                            >
                                Close
                            </button>
                        </div>
                    </motion.div>
                </div>
            )}
        </Page>
    );
}

