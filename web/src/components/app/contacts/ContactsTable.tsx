// Contacts browser — brae-density rewrite.
//
// Visible chrome: PageTopbar > StatStrip > SectionBar > scroll body.
// Body is a dense table where each row is h-11, hairline divider, hover
// row reveals quick actions. Selecting rows pops a footer action bar.
//
// Works in two contexts:
//   - /app/contacts → full standalone browser.
//   - /app/campaigns/[id]/leads → scoped to a single campaign; the
//     parent passes `current_campaign` and the topbar collapses to a
//     section header so it nests cleanly under the campaign view.

import React from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
    AlertTriangleIcon,
    BanIcon,
    Building2Icon,
    CableIcon,
    CheckIcon,
    ClockIcon,
    CopyIcon,
    CornerUpLeftIcon,
    DownloadIcon,
    ExternalLinkIcon,
    InfoIcon,
    LayersIcon,
    Loader2Icon,
    MailIcon,
    MailOpenIcon,
    MoreHorizontalIcon,
    MousePointerClickIcon,
    PhoneIcon,
    PlusIcon,
    RefreshCcwIcon,
    Settings2Icon,
    ShieldCheckIcon,
    SheetIcon,
    SparklesIcon,
    TrashIcon,
    UploadIcon,
    UserMinusIcon,
    UserPlusIcon,
    UsersIcon,
    XIcon,
} from "lucide-react";

import { useConfirm } from "@/hooks/context/confirm";
import { useWriteGuard } from "@/hooks/usePermission";
import useSearchContacts from "@/lib/api/hooks/app/contacts/useSearchContacts";
import type SearchContacts from "@/lib/api/models/app/contacts/SearchContacts";
import useDeleteContacts from "@/lib/api/hooks/app/contacts/useDeleteContacts";
import { useRequestContactVerification } from "@/lib/api/hooks/app/contacts/useContactVerification";
import VerificationBadge from "./VerificationBadge";
import { useBatchResearch } from "@/lib/api/hooks/app/contacts/useContactResearch";
import useIntegrationConnections from "@/lib/api/hooks/app/integrations/useIntegrationConnections";
import { usePushContacts } from "@/lib/api/hooks/app/integrations/usePushContacts";
import {
    PROVIDER_LABELS,
    PUSHABLE_PROVIDERS,
    type IntegrationConnection,
} from "@/lib/api/models/app/integrations/Integration";
import { useQueryClient } from "@tanstack/react-query";
import toast from "react-hot-toast";
import type { AppError } from "@/lib/api/client/normalizeError";
import buildError from "@/lib/helper/buildError";
import FilterBar from "./filters/FilterBar";
import { hasNarrowingFilters, isCompleteCustomFilter, scopeSearch } from "./filters/helpers";
import ContactEdit from "./ContactEdit";
import type { ContactSlideTab } from "./contact-edit/tabs";
import type MiniCampaign from "@/lib/api/models/app/campaigns/MiniCampaign";
import type { ContactCampaignProgress, LeadEngagement, LeadStatus, VerificationSource, VerificationStatus } from "@/lib/api/models/app/contacts/Contact";
import type { CampaignLeadCounts } from "@/lib/api/models/app/contacts/SearchContactsResult";
import ContactsEditBulk from "./ContactsEditBulk";
import { selectionOf } from "@/lib/api/models/app/contacts/ContactSelection";
import type ContactSelection from "@/lib/api/models/app/contacts/ContactSelection";
import * as rowSelection from "./selection";
import type { RowSelection } from "./selection";
import { NewContactDialog } from "./NewContactDialog";
import { RichEmailEditor } from "@/components/app/campaigns/RichEmailEditor";
import ExportDialog from "./ExportDialog";
import ImportWizard from "./ImportWizard";
import AddFromContactsDialog from "./AddFromContactsDialog";
import CampaignImportContactsModal from "./CampaignImportContactsModal";
import AddToSegmentMenu from "@/components/app/segments/AddToSegmentMenu";
import SegmentEditor from "@/components/app/segments/SegmentEditor";
import { filtersToSegment } from "@/components/app/segments/filtersToSegment";
import type { SegmentCondition } from "@/lib/api/models/app/segments/Segment";
import CampaignSegmentsDialog from "@/components/app/segments/CampaignSegmentsDialog";
import LinkedSegmentsStrip from "@/components/app/segments/LinkedSegmentsStrip";
import { linksEmptyReason } from "@/components/app/segments/linkedSegments";
import type { CampaignSegmentLink } from "@/lib/api/models/app/segments/Segment";
import { useAddSegmentToCampaign, useCampaignSegments, useSetSegmentMembers } from "@/lib/api/hooks/app/segments";
import type { ExportScopeContext } from "./ExportDialog";
import useUpdateContactsBulk from "@/lib/api/hooks/app/contacts/useUpdateContactsBulk";
import useAiMetered from "@/hooks/useAiMetered";
import SyncSourcesPanel from "./SyncSourcesPanel";
import { CategoryChip } from "./CategoryPicker";

import {
    EmptyBlock,
    Page,
    PageBody,
    PageTopbar,
    SectionBar,
    Stat,
    StatStrip,
    TopbarAction,
} from "@/components/layout/Page";
import { SearchInput } from "@/components/ui/field";
import {
    PopoverMenu,
    PopoverMenuContent,
    PopoverMenuItem,
    PopoverMenuLabel,
    PopoverMenuSeparator,
    PopoverMenuTrigger,
    SelectButton,
} from "@/components/ui/popover-menu";

type SubFilter = "all" | "subscribed" | "unsubscribed";

// Mirrors maxIntegrationPushSize on the backend: one synchronous push is a
// live call per contact against the CRM's API.
const MAX_CRM_PUSH = 500;

export default function ContactsTable({
    current_campaign,
    segment,
}: {
    current_campaign?: MiniCampaign;
    // Scope the list to one segment's members (the segment detail page).
    segment?: { id: string; name: string; color?: string };
}) {
    const confirm = useConfirm();
    const segmentMembers = useSetSegmentMembers();
    // Enrolling a segment writes campaign leads, so it takes the campaign permission.
    const campaignWrite = useWriteGuard("MANAGE_CAMPAIGNS");
    // Ticked rows, or "everything the search matches" minus what was unticked
    // after; see ./selection for the two shapes and what each one means.
    const [rowSel, setRowSel] = React.useState<RowSelection>(rowSelection.emptySelection);
    const [del, setDelete] = React.useState<boolean>(false);
    const [edit, setEdit] = React.useState<string>("");
    // Which tab the drawer opens on. Row click → default (overview); the
    // right-side 3-dots → "details", mirroring the mailbox 3-dots → settings.
    const [editTab, setEditTab] = React.useState<ContactSlideTab | undefined>(undefined);
    const openContact = React.useCallback((id: string, tab?: ContactSlideTab) => {
        setEditTab(tab);
        setEdit(id);
    }, []);
    const [bulkEdit, setBulkEdit] = React.useState<boolean>(false);
    const [newOpen, setNewOpen] = React.useState<boolean>(false);
    const [exportOpen, setExportOpen] = React.useState<boolean>(false);
    const [importOpen, setImportOpen] = React.useState<boolean>(false);
    const [syncOpen, setSyncOpen] = React.useState<boolean>(false);
    const [fromContactsOpen, setFromContactsOpen] = React.useState<boolean>(false);
    const [fromSegmentOpen, setFromSegmentOpen] = React.useState<boolean>(false);
    // A filter saved as a segment: the panel's draft becomes the editor's preset.
    const [segmentPreset, setSegmentPreset] = React.useState<{ conditions: SegmentCondition[] } | null>(null);
    const navigate = useNavigate();
    // ?category=<id> pre-filters the list (the Categories tab links here).
    const [params] = useSearchParams();

    const [searchProps, setSearchProps] = React.useState<SearchContacts>(() => {
        const category = params.get("category");
        return {
            ...scopeSearch({ campaignId: current_campaign?.id, segmentId: segment?.id }),
            category_ids: category && !segment && !current_campaign ? [category] : undefined,
        };
    });

    React.useEffect(() => {
        const category = params.get("category");
        if (category && !segment && !current_campaign) {
            setSearchProps((s) => ({ ...s, category_ids: [category] }));
        }
    }, [params, segment, current_campaign]);

    function saveAsSegment(draft: SearchContacts) {
        const { conditions, dropped } = filtersToSegment(draft, current_campaign?.id);
        if (dropped.length > 0) toast(`Not carried over: ${dropped.join(", ")}. Add a condition for it in the editor.`);
        setSegmentPreset({ conditions });
    }
    // Half-filled custom-field pills stay in the bar but never reach the server.
    const searchOptions = React.useMemo(
        () => ({ ...searchProps, custom_field_filters: searchProps.custom_field_filters.filter(isCompleteCustomFilter) }),
        [searchProps],
    );
    const contactsData = useSearchContacts({ options: searchOptions });

    // The stat strip's subscription facet is the same filter the bar exposes,
    // so it goes to the server: the total, the pages and "select all matching"
    // then all agree with what the strip says.
    const subFilter: SubFilter =
        searchProps.subscribed === undefined ? "all" : searchProps.subscribed ? "subscribed" : "unsubscribed";
    const setSubFilter = (v: SubFilter) =>
        setSearchProps((s) => ({ ...s, subscribed: v === "all" ? undefined : v === "subscribed" }));

    const clearSelection = React.useCallback(() => setRowSel(rowSelection.emptySelection), []);
    const isRowSelected = React.useCallback((id: string) => rowSelection.isRowSelected(rowSel, id), [rowSel]);
    // A different result set makes a select-all stale and a tick list
    // meaningless, so the selection resets with the filters. Sort is excluded:
    // it reorders the same rows.
    const selectionScope = React.useMemo(() => {
        const { sort_by: _sortBy, reverse: _reverse, ...rest } = searchOptions;
        return JSON.stringify(rest);
    }, [searchOptions]);
    React.useEffect(() => {
        clearSelection();
    }, [selectionScope, clearSelection]);

    // Inside a segment, "remove" pins the contact out as a manual exclude so
    // it stays out even while the conditions still match it.
    async function excludeFromSegment() {
        if (!segment || selectionCount === 0 || segmentMembers.isPending) return;
        try {
            const removed = await segmentMembers.mutateAsync({ id: segment.id, selection, mode: "exclude" });
            toast.success(`Removed ${removed.toLocaleString()} contact${removed === 1 ? "" : "s"} from ${segment.name}`);
            clearSelection();
        } catch (err) {
            toast.error(buildError(err as AppError));
        }
    }
    const contactsBulkDelete = useDeleteContacts();
    const bulkUpdate = useUpdateContactsBulk();
    // Linked segments (live audience) for the strip and badge on a Leads tab.
    const campaignSegments = useCampaignSegments(current_campaign?.id, !!current_campaign);
    const linkedSegments = React.useMemo(() => campaignSegments.data ?? [], [campaignSegments.data]);
    // Members removed from the campaign by hand are held out of automatic
    // enrolment; the one-shot enrol clears those records and adds them back.
    const reenrol = useAddSegmentToCampaign();
    const reenrolling = reenrol.isPending ? (reenrol.variables?.id ?? null) : null;
    // One link from the strip, or every link with held-out members from the
    // empty state; the one-shot enrol clears the removals segment by segment.
    function reenrolSegments(links: CampaignSegmentLink[]) {
        if (!current_campaign || reenrol.isPending || links.length === 0) return;
        const held = links.reduce((n, l) => n + l.held_out_count, 0);
        const names = links.map((l) => l.name).join(", ");
        confirm?.show(
            `Add the ${held.toLocaleString()} held-out member${held === 1 ? "" : "s"} of ${names} back to this campaign? Every current member of ${links.length === 1 ? "the segment" : "these segments"} becomes a lead again, including the ones removed by hand.`,
            async () => {
                let added = 0;
                try {
                    for (const l of links) {
                        const res = await reenrol.mutateAsync({ id: l.segment_id, campaignId: current_campaign.id });
                        added += res.added;
                    }
                    toast.success(`Added ${added.toLocaleString()} lead${added === 1 ? "" : "s"} back`);
                } catch (err) {
                    toast.error(buildError(err as AppError));
                }
            },
        );
    }
    // A linked-segment chip scopes the list to that segment's leads; clicking
    // the active one shows every lead again.
    const activeSegmentId = searchProps.segment_ids?.length === 1 ? searchProps.segment_ids[0] : undefined;
    const toggleSegmentScope = (id: string) =>
        setSearchProps((s) => ({ ...s, segment_ids: activeSegmentId === id ? undefined : [id] }));
    // The list's own scope with nothing narrowing it: what "clear filters"
    // returns to, and what "everyone" means in the export dialog here.
    const baseFilters = React.useMemo<SearchContacts>(
        () => ({
            ...scopeSearch({ campaignId: current_campaign?.id, segmentId: segment?.id }),
            sort_by: searchProps.sort_by,
            reverse: searchProps.reverse,
        }),
        [current_campaign, segment, searchProps.sort_by, searchProps.reverse],
    );
    const exportScope = React.useMemo<ExportScopeContext | undefined>(() => {
        if (current_campaign) return { kind: "campaign", name: current_campaign.name, baseFilters };
        if (segment) return { kind: "segment", name: segment.name, baseFilters };
        return undefined;
    }, [current_campaign, segment, baseFilters]);
    const [filterResetToken, setFilterResetToken] = React.useState(0);

    // In a campaign, "remove" detaches the leads; the contacts themselves stay.
    async function removeFromCampaign(target: ContactSelection, count: number) {
        if (!current_campaign || count === 0 || bulkUpdate.isPending) return;
        try {
            const updated = await bulkUpdate.mutateAsync({
                ...target,
                add_campaigns: [],
                remove_campaigns: [current_campaign.id],
                fields: [],
            });
            const n = updated.length || count;
            toast.success(`Removed ${n.toLocaleString()} lead${n === 1 ? "" : "s"} from ${current_campaign.name}`);
            clearSelection();
        } catch (err) {
            toast.error(buildError(err as AppError));
        }
    }

    // Connected CRM targets the "Push to CRM" bulk action can reach. Driven by
    // the org's live connections (backend enforces the push permission).
    const connectionsQuery = useIntegrationConnections();
    const pushContacts = usePushContacts();
    const pushTargets = React.useMemo<IntegrationConnection[]>(
        () =>
            (connectionsQuery.data?.connections ?? []).filter(
                (c) =>
                    PUSHABLE_PROVIDERS.includes(c.provider) &&
                    (c.status === "connected" || c.status === "degraded"),
            ),
        [connectionsQuery.data],
    );

    async function pushToCRM(connectionId: string, providerLabel: string) {
        if (selectionCount === 0 || pushContacts.isPending) return;
        // The push is a live call per contact against the CRM, so the server
        // caps it; say so here instead of letting the request fail.
        if (selectionCount > MAX_CRM_PUSH) {
            toast.error(`Push to CRM takes up to ${MAX_CRM_PUSH.toLocaleString()} contacts at a time. Narrow the selection and try again.`);
            return;
        }
        const t = toast.loading(`Pushing ${selectionCount.toLocaleString()} to ${providerLabel}…`);
        try {
            const res = await pushContacts.mutateAsync({ connectionId, ...selection });
            if (res.pushed === 0) {
                toast.error(
                    `Couldn't push to ${providerLabel}${res.failed ? ` (${res.failed} failed)` : ""}`,
                    { id: t },
                );
            } else if (res.failed > 0) {
                toast.success(`Pushed ${res.pushed} to ${providerLabel}, ${res.failed} failed`, { id: t });
            } else {
                toast.success(`Pushed ${res.pushed} to ${providerLabel}`, { id: t });
            }
        } catch (err) {
            toast.error(buildError(err as AppError), { id: t });
        }
    }

    const contacts = contactsData.contacts;
    const total = contactsData.data?.pages[0]?.pagination.total ?? 0;
    const rows = React.useMemo(() => contacts ?? [], [contacts]);

    // What every bulk action applies to, and how many contacts that is. In
    // select-all mode the server resolves the filter, so the count here is the
    // search total minus whatever was unticked after.
    const loadedIDs = React.useMemo(() => rows.map((c) => c.id), [rows]);
    const selection = React.useMemo<ContactSelection>(
        () => rowSelection.toRequest(rowSel, searchOptions),
        [rowSel, searchOptions],
    );
    const selectionCount = rowSelection.selectionCount(rowSel, total);
    // Ticking every loaded row still leaves the rest of the match set behind;
    // that gap is what the banner offers to close.
    const loadedAllSelected = rowSelection.allLoadedSelected(rowSel, loadedIDs);
    const canSelectAllMatching = rowSelection.canSelectAllMatching(rowSel, loadedIDs, total);

    // Prefer the server's org-wide facet counts (first page's `counts` block) so
    // the stat strip is accurate at scale. Before that lands, fall back to a
    // count over the loaded rows so the strip isn't blank on first paint.
    const serverCounts = contactsData.data?.pages[0]?.counts;
    const counts = React.useMemo(() => {
        if (serverCounts) {
            return {
                total: serverCounts.total,
                subscribed: serverCounts.subscribed,
                unsubscribed: serverCounts.unsubscribed,
                inCampaign: serverCounts.in_campaign,
                exact: true,
            };
        }
        const stats = { total: contacts?.length ?? 0, subscribed: 0, unsubscribed: 0, inCampaign: 0, exact: false };
        for (const c of contacts ?? []) {
            if (c.subscribed) stats.subscribed++;
            else stats.unsubscribed++;
            if (c.campaigns && c.campaigns.length > 0) stats.inCampaign++;
        }
        return stats;
    }, [serverCounts, contacts]);

    const toggleAll = () => setRowSel((s) => rowSelection.toggleLoaded(s, loadedIDs));
    const selectAllMatching = () => setRowSel(rowSelection.selectAllMatching());
    const queryClient = useQueryClient();
    const [suppressing, setSuppressing] = React.useState(false);

    async function bulkSuppress() {
        if (selectionCount === 0) return;
        const selectedRows = rows.filter((r) => isRowSelected(r.id));
        const emails = selectedRows.map((r) => r.email);
        const ids = selectedRows.map((r) => r.id);

        confirm?.show(
            `Quarantine & Suppress ${selectionCount.toLocaleString()} contact${selectionCount === 1 ? "" : "s"}? They will be immediately marked as BURNED, moved to the suppression list, and blocked from all future outbound campaigns.`,
            async () => {
                try {
                    setSuppressing(true);
                    confirm?.setLoading(true);
                    const res = await fetch("/api/intelligence/suppress-contacts", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ emails, ids, reason: "MANUAL" }),
                    });
                    if (!res.ok) throw new Error("Failed to suppress contacts");
                    toast.success(`Suppressed & quarantined ${selectionCount.toLocaleString()} contact${selectionCount === 1 ? "" : "s"}`);
                    queryClient.invalidateQueries({ queryKey: ["contacts"] });
                    clearSelection();
                } catch (err: any) {
                    toast.error(err.message || "Failed to suppress contacts");
                } finally {
                    setSuppressing(false);
                    confirm?.setLoading(false);
                    confirm?.setShow(false);
                }
            }
        );
    }

    async function bulkDelete(target: ContactSelection, count: number) {
        if (count === 0) return;
        try {
            confirm?.setLoading(true);
            try {
                setDelete(true);
                const selectedRows = rows.filter((r) => isRowSelected(r.id));
                const emails = selectedRows.map((r) => r.email);
                const ids = selectedRows.map((r) => r.id);
                fetch("/api/intelligence/delete-contacts", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ emails, ids }),
                }).catch(() => {});

                await toast.promise(contactsBulkDelete.mutateAsync(target), {
                    loading: `Deleting ${count.toLocaleString()} ${count === 1 ? "contact" : "contacts"}…`,
                    success: count === 1 ? "Contact deleted" : "Contacts deleted",
                    error: (err: AppError) => buildError(err),
                });
                queryClient.invalidateQueries({ queryKey: ["contacts"] });
                clearSelection();
            } finally {
                setDelete(false);
            }
        } finally {
            confirm?.setLoading(false);
            confirm?.setShow(false);
        }
    }

    // Bulk AI research. Confirms the credit cost (2 per contact) before queuing;
    // runs drain in the background and the tab refreshes live via realtime.
    const batchResearch = useBatchResearch();
    const metered = useAiMetered();
    function bulkResearch() {
        if (selectionCount === 0) return;
        confirm?.show(
            `Research ${selectionCount.toLocaleString()} ${selectionCount === 1 ? "contact" : "contacts"}? ${
                metered
                    ? `This uses up to ${(selectionCount * 2).toLocaleString()} AI credits and runs`
                    : "This runs"
            } in the background.`,
            async () => {
                const res = await batchResearch.mutateAsync({ selection, objective: "" });
                toast.success(`Queued research for ${res.queued.toLocaleString()} contacts`);
                clearSelection();
            },
        );
    }

    // Bulk verification actions. A re-check is queued and each row's mark
    // updates live as its verdict lands; marking deliverable is immediate.
    const verification = useRequestContactVerification();
    function bulkVerify() {
        if (selectionCount === 0) return;
        confirm?.show(
            `Re-verify ${selectionCount.toLocaleString()} ${selectionCount === 1 ? "address" : "addresses"}? Verdicts land in the background${
                selectionCount > 50 ? " over the next few minutes" : ""
            }.`,
            async () => {
                const res = await verification.mutateAsync({ ...selection, action: "verify" });
                toast.success(`Re-checking ${res.affected.toLocaleString()} ${res.affected === 1 ? "address" : "addresses"}`);
                clearSelection();
            },
        );
    }
    function bulkMarkDeliverable() {
        if (selectionCount === 0) return;
        confirm?.show(
            `Mark ${selectionCount.toLocaleString()} ${selectionCount === 1 ? "address" : "addresses"} deliverable? Campaigns will send to them even if verification refused them. Use this for a list you verified elsewhere.`,
            async () => {
                const res = await verification.mutateAsync({ ...selection, action: "mark_deliverable" });
                toast.success(`${res.affected.toLocaleString()} marked deliverable`);
                clearSelection();
            },
        );
    }

    const embedded = !!current_campaign;
    // Leads-view scope chips write straight into the search request, so the
    // rows, the total and pagination all come from the server for that scope.
    // Anything that narrows the list beyond its scope (the campaign or the
    // segment): an empty result then means "nothing matches", not "no leads".
    const narrowed = hasNarrowingFilters(searchProps, baseFilters);
    const setLeadStatus = (v: LeadStatus | undefined) =>
        setSearchProps((s) => ({ ...s, lead_status: s.lead_status === v ? undefined : v }));
    const setEngagement = (v: LeadEngagement | undefined) =>
        setSearchProps((s) => ({ ...s, engagement: s.engagement === v ? undefined : v }));
    const clearLeadFilters = () => {
        setSearchProps(baseFilters);
        setFilterResetToken((n) => n + 1);
    };
    // Why a campaign with linked segments still has no leads, in one line;
    // unknown while the links are still loading or failed to load.
    const linkedEmptyReason =
        current_campaign && campaignSegments.isSuccess && linkedSegments.length > 0
            ? linksEmptyReason(linkedSegments)
            : null;
    const linksPending = !!current_campaign && campaignSegments.isPending;
    const heldOutLinks = linkedSegments.filter((l) => l.held_out_count > 0);
    const heldOut = heldOutLinks.reduce((n, l) => n + l.held_out_count, 0);
    const canReenrol = heldOut > 0 && campaignWrite.allowed;
    const tableNode = (
        <ContactsTableBody
            embedded={embedded}
            isLoading={contactsData.isPending}
            isError={contactsData.isError}
            errorMessage={(contactsData.error as Error | undefined)?.message ?? "Request failed."}
            onRetry={() => contactsData.refetch()}
            isRefetching={contactsData.isFetching && !contactsData.isPending}
            contacts={rows}
            isRowSelected={isRowSelected}
            onToggle={(id, on) => setRowSel((s) => rowSelection.toggleRow(s, id, on))}
            isSelectedAll={loadedAllSelected}
            onToggleAll={toggleAll}
            banner={
                <SelectAllBanner
                    noun={current_campaign ? "lead" : segment ? "member" : "contact"}
                    selectAll={rowSel.all}
                    count={selectionCount}
                    loadedCount={rows.length}
                    total={total}
                    canSelectAllMatching={canSelectAllMatching}
                    onSelectAllMatching={selectAllMatching}
                    onClear={clearSelection}
                />
            }
            onRowClick={openContact}
            onDelete={(id) =>
                confirm?.show(`Delete this contact?`, async () => {
                    await bulkDelete(selectionOf(id), 1);
                })
            }
            onRemoveFromCampaign={
                embedded
                    ? (id) =>
                          confirm?.show(
                              "Remove this lead from the campaign? The contact stays in your workspace.",
                              async () => removeFromCampaign(selectionOf(id), 1),
                          )
                    : undefined
            }
            emptyTitle={
                subFilter !== "all"
                    ? `No ${subFilter} contacts`
                    : narrowed
                        ? current_campaign
                            ? "No leads match"
                            : "No contacts match"
                        : linkedEmptyReason
                            ? "No leads from your linked segments yet"
                            : linksPending
                                ? "No leads loaded yet"
                                : current_campaign
                                    ? "No contacts in this campaign"
                                : segment
                                    ? "No contacts in this segment"
                                    : "No contacts yet"
            }
            emptyBody={
                subFilter !== "all"
                    ? "Switch to All to see the full list."
                    : narrowed
                        ? `Clear the filters to see every ${current_campaign ? "lead" : "contact"}.`
                        : linkedEmptyReason
                            ? linkedEmptyReason
                            : linksPending
                                ? "Checking the campaign's linked segments…"
                                : current_campaign
                                    ? campaignSegments.isError
                                        ? "Pick people from your contacts, import a file, or add one by hand. The linked segments could not be loaded."
                                        : "Pick people from your contacts, link a segment, import a file, or add one by hand."
                                : segment
                                    ? "Nothing matches it yet. Pin people in from your contacts, import a file, or add one by hand."
                                    : "Add or upload contacts to get started."
            }
            emptyCta={
                subFilter !== "all" ? (
                    <TopbarAction variant="ghost" onClick={() => setSubFilter("all")}>
                        Show all
                    </TopbarAction>
                ) : narrowed ? (
                    <TopbarAction variant="ghost" onClick={clearLeadFilters}>
                        {current_campaign ? "Show all leads" : "Clear filters"}
                    </TopbarAction>
                ) : linksPending ? null : current_campaign ? (
                    <div className="flex flex-wrap items-center justify-center gap-1.5">
                        {canReenrol && (
                            <TopbarAction
                                icon={<UserPlusIcon className="w-3 h-3" />}
                                onClick={() => reenrolSegments(heldOutLinks)}
                                disabled={reenrol.isPending}
                            >
                                Add {heldOut.toLocaleString()} back
                            </TopbarAction>
                        )}
                        <TopbarAction
                            variant={canReenrol ? "ghost" : "primary"}
                            icon={<UsersIcon className="w-3 h-3" />}
                            onClick={() => setFromContactsOpen(true)}
                        >
                            From contacts
                        </TopbarAction>
                        <TopbarAction
                            variant="ghost"
                            icon={<LayersIcon className="w-3 h-3" />}
                            onClick={() => campaignWrite.guard(() => setFromSegmentOpen(true))({})}
                        >
                            {linkedSegments.length > 0 || campaignSegments.isError ? "Manage segments" : "Link a segment"}
                        </TopbarAction>
                        <TopbarAction
                            variant="ghost"
                            icon={<UploadIcon className="w-3 h-3" />}
                            onClick={() => setImportOpen(true)}
                        >
                            Import file
                        </TopbarAction>
                    </div>
                ) : segment ? (
                    <div className="flex flex-wrap items-center justify-center gap-1.5">
                        <TopbarAction
                            icon={<UsersIcon className="w-3 h-3" />}
                            onClick={() => setFromContactsOpen(true)}
                        >
                            Add contacts
                        </TopbarAction>
                        <TopbarAction
                            variant="ghost"
                            icon={<UploadIcon className="w-3 h-3" />}
                            onClick={() => setImportOpen(true)}
                        >
                            Import file
                        </TopbarAction>
                        <TopbarAction
                            variant="ghost"
                            icon={<UserPlusIcon className="w-3 h-3" />}
                            onClick={() => setNewOpen(true)}
                        >
                            New contact
                        </TopbarAction>
                    </div>
                ) : (
                    <TopbarAction
                        icon={<UserPlusIcon className="w-3 h-3" />}
                        onClick={() => setNewOpen(true)}
                    >
                        New contact
                    </TopbarAction>
                )
            }
            hasNextPage={!!contactsData.hasNextPage}
            isFetchingNextPage={contactsData.isFetchingNextPage}
            onLoadMore={() => contactsData.fetchNextPage()}
            nextPageFailed={contactsData.isFetchNextPageError}
            loadedCount={contacts?.length ?? 0}
            totalCount={total}
        />
    );

    if (embedded) {
        return (
            <>
                <SectionBar label="Leads" count={total}>
                    <SearchInput
                        value={searchProps.query}
                        onChange={(v) => setSearchProps((s) => ({ ...s, query: v }))}
                        placeholder="Search leads…"
                        className="w-full sm:w-56"
                    />
                    <TopbarAction
                        variant="ghost"
                        icon={<LayersIcon className="w-3 h-3" />}
                        onClick={() => campaignWrite.guard(() => setFromSegmentOpen(true))({})}
                    >
                        Segments
                        {(campaignSegments.data?.length ?? 0) > 0 ? ` (${campaignSegments.data?.length})` : ""}
                    </TopbarAction>
                    <TopbarAction
                        variant="ghost"
                        icon={<UsersIcon className="w-3 h-3" />}
                        onClick={() => setFromContactsOpen(true)}
                    >
                        From contacts
                    </TopbarAction>
                    <TopbarAction
                        variant="ghost"
                        icon={<UploadIcon className="w-3 h-3" />}
                        onClick={() => setImportOpen(true)}
                    >
                        Import
                    </TopbarAction>
                    <TopbarAction
                        variant="ghost"
                        icon={<SheetIcon className="w-3 h-3" />}
                        onClick={() => setSyncOpen(true)}
                    >
                        Sheet sync
                    </TopbarAction>
                    <TopbarAction
                        variant="ghost"
                        icon={<DownloadIcon className="w-3 h-3" />}
                        onClick={() => setExportOpen(true)}
                    >
                        Export
                    </TopbarAction>
                    <TopbarAction
                        icon={<UserPlusIcon className="w-3 h-3" />}
                        onClick={() => setNewOpen(true)}
                    >
                        Add lead
                    </TopbarAction>
                </SectionBar>
                <LinkedSegmentsStrip
                    links={linkedSegments}
                    activeSegmentId={activeSegmentId}
                    onToggle={toggleSegmentScope}
                    onManage={() => campaignWrite.guard(() => setFromSegmentOpen(true))({})}
                    onReenrol={campaignWrite.allowed ? (l) => reenrolSegments([l]) : undefined}
                    reenrolling={reenrolling}
                />
                <FilterBar
                    filters={searchProps}
                    setFilters={setSearchProps}
                    activeCampaign={current_campaign}
                    resetToken={filterResetToken}
                    total={total}
                    loading={contactsData.isFetching}
                    onSaveAsSegment={saveAsSegment}
                />
                <LeadProgressStrip
                    contacts={contacts ?? []}
                    total={total}
                    hasMore={!!contactsData.hasNextPage}
                    serverCounts={contactsData.data?.pages[0]?.lead_counts}
                    leadStatus={searchProps.lead_status}
                    engagement={searchProps.engagement}
                    onLeadStatus={setLeadStatus}
                    onEngagement={setEngagement}
                />
                {tableNode}
                <SelectionBar
                    count={selectionCount}
                    deleting={del}
                    pushTargets={pushTargets}
                    pushing={pushContacts.isPending}
                    onPush={pushToCRM}
                    onBulkEdit={() => setBulkEdit(true)}
                    onResearch={bulkResearch}
                    researching={batchResearch.isPending}
                    onVerify={bulkVerify}
                    onMarkDeliverable={bulkMarkDeliverable}
                    verifying={verification.isPending}
                    onDelete={() =>
                        confirm?.show(
                            deletePrompt(selectionCount),
                            () => bulkDelete(selection, selectionCount),
                        )
                    }
                    onClear={clearSelection}
                    selection={selection}
                    segment={segment}
                    onExclude={excludeFromSegment}
                    excluding={segmentMembers.isPending}
                    campaign={current_campaign}
                    onRemoveFromCampaign={() =>
                        confirm?.show(
                            `Remove ${selectionCount.toLocaleString()} lead${selectionCount === 1 ? "" : "s"} from this campaign? The contacts stay in your workspace.`,
                            async () => removeFromCampaign(selection, selectionCount),
                        )
                    }
                    removing={bulkUpdate.isPending}
                />
                <ContactEdit
                    contacts={contacts ?? []}
                    active={edit}
                    setActive={setEdit}
                />
                <ContactsEditBulk
                    active={bulkEdit}
                    setActive={setBulkEdit}
                    selection={selection}
                    count={selectionCount}
                    onDone={clearSelection}
                    scope={current_campaign ? { kind: "campaign", name: current_campaign.name } : undefined}
                />
                <NewContactDialog open={newOpen} onClose={() => setNewOpen(false)} campaign={current_campaign} />
                <SyncSourcesPanel
                    open={syncOpen}
                    onClose={() => setSyncOpen(false)}
                    campaign={current_campaign}
                />
                {current_campaign ? (
                    <CampaignImportContactsModal
                        open={importOpen || fromContactsOpen}
                        onClose={() => {
                            setImportOpen(false);
                            setFromContactsOpen(false);
                        }}
                        campaign={current_campaign}
                    />
                ) : (
                    <>
                        <ImportWizard
                            open={importOpen}
                            onClose={() => setImportOpen(false)}
                            lockedCampaign={current_campaign}
                        />
                        <AddFromContactsDialog
                            open={fromContactsOpen}
                            onClose={() => setFromContactsOpen(false)}
                            campaign={current_campaign}
                        />
                    </>
                )}
                <CampaignSegmentsDialog
                    open={fromSegmentOpen}
                    onClose={() => setFromSegmentOpen(false)}
                    campaign={current_campaign}
                />
                <ExportDialog
                    open={exportOpen}
                    onClose={() => setExportOpen(false)}
                    filters={searchOptions}
                    selectedIds={rowSel.all ? [] : rowSel.ids}
                    totalKnown={total}
                    scopeContext={exportScope}
                />
            </>
        );
    }

    return (
        <Page>
            <PageTopbar
                eyebrow={segment ? "Members" : "Contacts"}
                subtitle={
                    contactsData.isPending
                        ? "Loading…"
                        : contactsData.isError
                            ? "Failed to load"
                            : segment
                              ? `${total.toLocaleString()} in ${segment.name}`
                              : `${total.toLocaleString()} total`
                }
            >
                {segment && (
                    <TopbarAction
                        variant="ghost"
                        icon={<UsersIcon className="w-3 h-3" />}
                        onClick={() => setFromContactsOpen(true)}
                    >
                        Add contacts
                    </TopbarAction>
                )}
                <div className="hidden md:contents">
                    <TopbarAction
                        variant="ghost"
                        icon={<UploadIcon className="w-3 h-3" />}
                        onClick={() => setImportOpen(true)}
                    >
                        Import
                    </TopbarAction>
                    <TopbarAction
                        variant="ghost"
                        icon={<SheetIcon className="w-3 h-3" />}
                        onClick={() => setSyncOpen(true)}
                    >
                        Sheet sync
                    </TopbarAction>
                    <TopbarAction
                        variant="ghost"
                        icon={<DownloadIcon className="w-3 h-3" />}
                        onClick={() => setExportOpen(true)}
                    >
                        Export
                    </TopbarAction>
                </div>
                <div className="md:hidden">
                    <PopoverMenu align="end">
                        <PopoverMenuTrigger asChild>
                            <SelectButton
                                icon={<MoreHorizontalIcon className="w-3.5 h-3.5" />}
                                aria-label="More actions"
                            />
                        </PopoverMenuTrigger>
                        <PopoverMenuContent>
                            <PopoverMenuItem onSelect={() => setImportOpen(true)}>
                                Import
                            </PopoverMenuItem>
                            <PopoverMenuItem onSelect={() => setSyncOpen(true)}>
                                Sheet sync
                            </PopoverMenuItem>
                            <PopoverMenuItem onSelect={() => setExportOpen(true)}>
                                Export
                            </PopoverMenuItem>
                        </PopoverMenuContent>
                    </PopoverMenu>
                </div>
                <TopbarAction
                    icon={<UserPlusIcon className="w-3 h-3" />}
                    onClick={() => setNewOpen(true)}
                >
                    New contact
                </TopbarAction>
            </PageTopbar>

            {!segment && <StatStrip cols={4}>
                <Stat
                    label="All"
                    value={counts.total}
                    sub={counts.exact ? "total contacts" : "on this page"}
                    onClick={() => setSubFilter("all")}
                />
                <Stat
                    label="Subscribed"
                    value={counts.subscribed}
                    sub="receiving mail"
                    accent={counts.subscribed > 0}
                    onClick={() => setSubFilter("subscribed")}
                />
                <Stat
                    label="Unsubscribed"
                    value={counts.unsubscribed}
                    sub="suppressed"
                    onClick={() => setSubFilter("unsubscribed")}
                />
                <Stat
                    label="In campaigns"
                    value={counts.inCampaign}
                    sub="active touchpoints"
                    last
                />
            </StatStrip>}

            <SectionBar
                label={segment ? "Segment members" : subFilter === "all" ? "All contacts" : `${subFilter[0].toUpperCase()}${subFilter.slice(1)}`}
                count={total}
            >
                <SearchInput
                    value={searchProps.query}
                    onChange={(v) => setSearchProps((s) => ({ ...s, query: v }))}
                    placeholder="Search by name, email, company…"
                    className="w-full sm:w-72"
                />
                <PopoverMenu align="end">
                    <PopoverMenuTrigger asChild>
                        <SelectButton
                            icon={<Settings2Icon className="w-3.5 h-3.5" />}
                            label="Sort"
                        />
                    </PopoverMenuTrigger>
                    <PopoverMenuContent>
                        <PopoverMenuLabel>Sort by</PopoverMenuLabel>
                        {[
                            ["created_at", "Date added"],
                            ["email", "Email"],
                            ["first_name", "First name"],
                            ["last_name", "Last name"],
                            ["company", "Company"],
                        ].map(([key, label]) => (
                            <PopoverMenuItem
                                key={key}
                                selected={searchProps.sort_by === key}
                                onSelect={() =>
                                    setSearchProps((s) => ({
                                        ...s,
                                        sort_by: key as SearchContacts["sort_by"],
                                    }))
                                }
                            >
                                {label}
                            </PopoverMenuItem>
                        ))}
                        <PopoverMenuSeparator />
                        <PopoverMenuItem
                            selected={searchProps.reverse}
                            onSelect={() => setSearchProps((s) => ({ ...s, reverse: !s.reverse }))}
                            closeOnSelect={false}
                        >
                            Reverse order
                        </PopoverMenuItem>
                    </PopoverMenuContent>
                </PopoverMenu>
            </SectionBar>

            <FilterBar
                filters={searchProps}
                setFilters={setSearchProps}
                hideSegments={!!segment}
                resetToken={filterResetToken}
                total={total}
                loading={contactsData.isFetching}
                onSaveAsSegment={saveAsSegment}
            />

            <PageBody>
                {tableNode}
            </PageBody>

            <SelectionBar
                count={selectionCount}
                deleting={del}
                pushTargets={pushTargets}
                pushing={pushContacts.isPending}
                onPush={pushToCRM}
                onBulkEdit={() => setBulkEdit(true)}
                onResearch={bulkResearch}
                researching={batchResearch.isPending}
                onVerify={bulkVerify}
                onMarkDeliverable={bulkMarkDeliverable}
                verifying={verification.isPending}
                onSuppress={bulkSuppress}
                suppressing={suppressing}
                onDelete={() =>
                    confirm?.show(
                        deletePrompt(selectionCount),
                        () => bulkDelete(selection, selectionCount),
                    )
                }
                onClear={clearSelection}
                selection={selection}
                segment={segment}
                onExclude={excludeFromSegment}
                excluding={segmentMembers.isPending}
            />

            <SegmentEditor
                open={segmentPreset !== null}
                onClose={() => setSegmentPreset(null)}
                preset={segmentPreset}
                onSaved={(saved) => navigate(`/app/contacts/segments/${saved.id}`)}
            />
            <ContactEdit contacts={contacts ?? []} active={edit} setActive={setEdit} initialTab={editTab} />
            <ContactsEditBulk
                active={bulkEdit}
                setActive={setBulkEdit}
                selection={selection}
                count={selectionCount}
                onDone={clearSelection}
                scope={segment ? { kind: "segment", name: segment.name } : undefined}
            />
            <NewContactDialog open={newOpen} onClose={() => setNewOpen(false)} segment={segment} />
            {segment && (
                <AddFromContactsDialog
                    open={fromContactsOpen}
                    onClose={() => setFromContactsOpen(false)}
                    target={{ kind: "segment", segment }}
                />
            )}
            <ExportDialog
                open={exportOpen}
                onClose={() => setExportOpen(false)}
                filters={searchOptions}
                selectedIds={rowSel.all ? [] : rowSel.ids}
                totalKnown={total}
                scopeContext={exportScope}
            />
            <ImportWizard
                open={importOpen}
                onClose={() => setImportOpen(false)}
                lockedSegment={segment}
            />
            <SyncSourcesPanel open={syncOpen} onClose={() => setSyncOpen(false)} segment={segment} />
        </Page>
    );
}

function ContactsTableBody({
    embedded,
    isLoading,
    isError,
    errorMessage,
    onRetry,
    isRefetching,
    contacts,
    isRowSelected,
    onToggle,
    isSelectedAll,
    onToggleAll,
    banner,
    onRowClick,
    onDelete,
    onRemoveFromCampaign,
    emptyTitle,
    emptyBody,
    emptyCta,
    hasNextPage,
    isFetchingNextPage,
    onLoadMore,
    nextPageFailed,
    loadedCount,
    totalCount,
}: {
    embedded?: boolean;
    isLoading: boolean;
    isError: boolean;
    errorMessage: string;
    onRetry: () => void;
    isRefetching: boolean;
    contacts: {
        id: string;
        first_name: string;
        last_name: string;
        email: string;
        company: string;
        phone: string;
        form_link?: string;
        intake_link?: string;
        custom_fields?: Record<string, string>;
        subscribed: boolean;
        campaigns: { id: string }[];
        categories?: { id: string; title: string; color: string }[];
        campaign_lead?: ContactCampaignProgress | null;
        verification_status?: VerificationStatus;
        verification_sub_status?: string;
        verification_source?: VerificationSource;
        verification_provider?: string;
        verification_checked_at?: string | null;
        verification_confidence?: number;
        is_email_handler?: boolean;
        email_handler?: string | null;
        domain?: string;
        temporal_state?: {
            recency_bucket?: string;
            outreach_state?: string;
            days_since_last_contact?: number | null;
            first_contacted_at?: string | Date | null;
            last_contacted_at?: string | Date | null;
            is_dormant?: boolean;
            is_reengagement_candidate?: boolean;
        };
        engagement_state?: {
            total_messages?: number;
            total_replied?: number;
            reply_classification?: string;
        };
        last_message_context?: {
            id?: string | null;
            subject?: string | null;
            body_hook?: string | null;
            sender?: string;
            campaign?: string;
            outcome?: string;
            date?: string | Date | null;
        };
        created_at: Date;
    }[];
    isRowSelected: (id: string) => boolean;
    onToggle: (id: string, on: boolean) => void;
    isSelectedAll: boolean;
    onToggleAll: () => void;
    // Sits between the header and the rows: "select all N matching".
    banner: React.ReactNode;
    onRowClick: (id: string, tab?: ContactSlideTab) => void;
    onDelete: (id: string) => void;
    // In a campaign, the row's destructive action detaches the lead instead
    // of deleting the contact from the whole workspace.
    onRemoveFromCampaign?: (id: string) => void;
    emptyTitle: string;
    emptyBody: string;
    emptyCta: React.ReactNode;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    onLoadMore: () => void;
    // Whether the failure was the next page rather than a refetch of the whole
    // list, which decides what "Try again" runs.
    nextPageFailed: boolean;
    // How far through the list we are, so "Load more" says how much is left.
    loadedCount: number;
    totalCount: number;
}) {
    if (isLoading) {
        return (
            <div className="divide-y divide-slate-200/60">
                {Array.from({ length: 10 }).map((_, i) => (
                    <div key={i} className="h-11 px-5 flex items-center gap-3">
                        <div className="w-3.5 h-3.5 bg-slate-100 rounded" />
                        <div className="w-6 h-6 rounded-full bg-slate-100 shrink-0" />
                        <div className="h-3 w-40 bg-slate-100 rounded animate-pulse" />
                        <div className="h-3 w-32 bg-slate-100 rounded animate-pulse ml-6" />
                        <div className="ml-auto h-3 w-16 bg-slate-100 rounded animate-pulse" />
                    </div>
                ))}
            </div>
        );
    }
    // A page that fails once rows are loaded is reported in the footer instead;
    // throwing away 500 loaded leads because page 13 failed is worse than the
    // failure. The count is of rows LOADED, not of rows left after the
    // client-side subscription filter, which can hide all of them.
    if (isError && loadedCount === 0) {
        return (
            <div className="px-5 py-12 text-center">
                <div className="mx-auto mb-3 size-8 rounded-md bg-red-50 text-red-600 flex items-center justify-center">
                    <AlertTriangleIcon className="w-4 h-4" />
                </div>
                <p className="text-[12.5px] text-slate-900 font-medium">Couldn't load contacts</p>
                <p className="text-[11.5px] text-slate-500 mt-1 max-w-[44ch] mx-auto leading-relaxed">
                    {errorMessage}
                </p>
                <div className="mt-4 flex items-center justify-center gap-1.5">
                    <button
                        type="button"
                        onClick={onRetry}
                        disabled={isRefetching}
                        className="h-7 px-2.5 rounded-md bg-slate-900 hover:bg-slate-800 text-white text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60"
                    >
                        {isRefetching ? (
                            <Loader2Icon className="w-3 h-3 animate-spin" />
                        ) : (
                            <RefreshCcwIcon className="w-3 h-3" />
                        )}
                        Try again
                    </button>
                    <button
                        type="button"
                        onClick={() => window.location.reload()}
                        className="h-7 px-2.5 rounded-md border border-slate-200 hover:border-slate-300 text-slate-700 hover:text-slate-900 text-[12px] font-medium transition-colors"
                    >
                        Reload page
                    </button>
                </div>
            </div>
        );
    }
    // "Try again" runs the request that actually failed: the page that did not
    // arrive, or a refetch of the whole list when it was the refetch that broke.
    const retry = nextPageFailed ? onLoadMore : onRetry;
    const retrying = nextPageFailed ? isFetchingNextPage : isRefetching;
    const [pieDrawerLead, setPieDrawerLead] = React.useState<any | null>(null);
    const [pieDrawerStepIdx, setPieDrawerStepIdx] = React.useState<number>(0);
    const [pieDrawerMode, setPieDrawerMode] = React.useState<"editor" | "blocks">("editor");
    const [pieFullEmailSteps, setPieFullEmailSteps] = React.useState<Array<{
        stepNumber: number;
        delayDays: number;
        subject: string;
        bodyHtml: string;
        bodyPlain: string;
    }>>([]);
    const [pieEditState, setPieEditState] = React.useState<{
        pie_subject: string;
        pie_opening_hook: string;
        pie_playbook_body: string;
        pie_case_study: string;
        pie_cta: string;
        pie_followup_1: string;
    }>({
        pie_subject: "",
        pie_opening_hook: "",
        pie_playbook_body: "",
        pie_case_study: "",
        pie_cta: "",
        pie_followup_1: "",
    });
    const [pieSaving, setPieSaving] = React.useState(false);

    const buildTbmLeadEmailHtml = (paragraphs: string[]): string => {
        const sig = `<div style="margin-top: 20px; font-family: Arial, Helvetica, sans-serif; font-size: 13.5px; color: #555555; line-height: 1.5;">
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Kind Regards,</p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Influencer Relations Team</p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Contact: <a href="tel:+919136852949" style="color: #1155cc; text-decoration: underline;">+91 9136852949</a></p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">TheBoredMonkey</p>
  <p style="margin: 0 0 12px 0; color: #666666; font-size: 13.5px;">Website: <a href="https://www.theboredmonkey.com/" target="_blank" style="color: #1155cc; text-decoration: underline;">https://www.theboredmonkey.com/</a></p>
  <div style="margin-top: 8px;">
    <a href="https://www.theboredmonkey.com/" target="_blank" style="display: block; text-decoration: none; margin-bottom: 8px;">
      <img referrerpolicy="no-referrer" src="https://ci3.googleusercontent.com/mail-sig/AIorK4yodueS0TJvwOgcLdSfhmbwGCiLGM59x4KSMKgSGehDUu_WTpJpBePnKhA1bVnk-WyVGDPD32XEmmRF" width="175" alt="TheBoredMonkey Creations & Connections" style="display: block; border: 0; height: auto;" />
    </a>
    <img referrerpolicy="no-referrer" src="https://ci3.googleusercontent.com/mail-sig/AIorK4yht7X8br1K9tiI9YpjWY1Sg1ZD2BCFODhgKUeB3_U66VPxN0_6OTgPAJJu7lecH356Qyh6L-rkKMOY" width="340" alt="TheBoredMonkey Portfolio Showcase" style="display: block; border: 0; height: auto;" />
  </div>
</div>`;
        const pHtml = paragraphs
            .filter(Boolean)
            .map((p) => `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">${p.replace(/\n/g, "<br/>")}</p>`)
            .join("\n");
        return `${pHtml}\n${sig}`;
    };

    const hydratePieStepsFromBlocks = (contact: any, blocks: {
        pie_subject: string;
        pie_opening_hook: string;
        pie_playbook_body: string;
        pie_case_study: string;
        pie_cta: string;
        pie_followup_1: string;
    }) => {
        const fName = contact.first_name || contact.email?.split("@")[0] || "there";
        const cName = contact.company || contact.domain || "your brand";
        const subj = blocks.pie_subject || `Collaboration Opportunity with TheBoredMonkey x ${fName}`;
        const hook = blocks.pie_opening_hook || `Noticed what you're building at ${cName} and wanted to share a tailored creator partnerships & video production idea our team at TheBoredMonkey put together for ${cName}.`;
        const body = blocks.pie_playbook_body || `Here is how we help consumer brands turn creator storytelling & performance video production into measurable growth:\n• Creator Partnerships: Structured influencer activations built around discovery, credibility, and regional relevance.\n• Studio & AI Video Production: High-converting performance video variations, product demos, and explainers designed to eliminate creative fatigue.`;
        const cta = blocks.pie_cta || `Would you be open to a quick 15-minute walkthrough this week?`;
        const follow1 = blocks.pie_followup_1 || `Hi ${fName},\n\nQuick follow-up on my note regarding ${cName}'s creator marketing and video production strategy.\n\nHappy to send over a 2-slide tailored concept if helpful!`;

        const step1Paras = [
            `Hi ${fName},`,
            `Hope you're doing well!`,
            hook,
            body,
            cta,
            `Looking forward to connecting!`,
        ];
        const step1Plain = step1Paras.join("\n\n");
        const step1Html = buildTbmLeadEmailHtml(step1Paras);

        const step2Paras = follow1.split(/\n{2,}/).filter(Boolean);
        const step2Html = buildTbmLeadEmailHtml(step2Paras);

        setPieFullEmailSteps([
            {
                stepNumber: 1,
                delayDays: 0,
                subject: subj,
                bodyHtml: step1Html,
                bodyPlain: step1Plain,
            },
            {
                stepNumber: 2,
                delayDays: 2,
                subject: `Re: ${subj}`,
                bodyHtml: step2Html,
                bodyPlain: follow1,
            },
        ]);
    };

    const openPieDrawerForLead = async (contact: any) => {
        setPieDrawerStepIdx(0);
        setPieDrawerMode("editor");
        const cf = (contact.custom_fields || {}) as Record<string, any>;
        if (!cf.pie_subject && !cf.pie_opening_hook) {
            // Generate live pitch preview on demand for this single contact
            try {
                const res = await fetch("/api/brain/pitch/generate", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        contact: {
                            id: contact.id,
                            email: contact.email,
                            firstName: contact.first_name,
                            lastName: contact.last_name,
                            company: contact.company || contact.domain,
                            role: cf.title || cf.role || "Decision Maker",
                        },
                    }),
                });
                const json = await res.json();
                if (json?.pitch) {
                    const mf = json.pitch.pieMergeFields || {};
                    const nextBlocks = {
                        pie_subject: mf.pie_subject || json.pitch.subject || "",
                        pie_opening_hook: mf.pie_opening_hook || "",
                        pie_playbook_body: mf.pie_playbook_body || "",
                        pie_case_study: mf.pie_case_study || "",
                        pie_cta: mf.pie_cta || "",
                        pie_followup_1: mf.pie_followup_1 || "",
                    };
                    setPieDrawerLead({
                        ...contact,
                        custom_fields: {
                            ...cf,
                            ...mf,
                            pie_source: json.pitch.pieSource,
                            pie_hold_reasons: json.pitch.holdReason,
                            pie_cited_proof: json.pitch.citedProof
                                ? `${json.pitch.citedProof.clientName} (${json.pitch.citedProof.metricRaw})`
                                : null,
                        },
                    });
                    setPieEditState(nextBlocks);
                    hydratePieStepsFromBlocks(contact, nextBlocks);
                    return;
                }
            } catch {}
        }
        const existingBlocks = {
            pie_subject: cf.pie_subject || "",
            pie_opening_hook: cf.pie_opening_hook || "",
            pie_playbook_body: cf.pie_playbook_body || "",
            pie_case_study: cf.pie_case_study || "",
            pie_cta: cf.pie_cta || "",
            pie_followup_1: cf.pie_followup_1 || "",
        };
        setPieDrawerLead(contact);
        setPieEditState(existingBlocks);
        hydratePieStepsFromBlocks(contact, existingBlocks);
    };

    const handleSaveLeadPieCopy = async (approveLead = false) => {
        if (!pieDrawerLead) return;
        setPieSaving(true);
        try {
            const step1 = pieFullEmailSteps[0];
            const step2 = pieFullEmailSteps[1];
            const payloadToSave = {
                ...pieEditState,
                pie_subject: step1?.subject || pieEditState.pie_subject,
                pie_steps_preview: pieFullEmailSteps,
            };
            const res = await fetch("/api/brain/pie/lead-copy", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    leadId: pieDrawerLead.id,
                    ...payloadToSave,
                    ...(step2?.bodyPlain ? { pie_followup_1: step2.bodyPlain } : {}),
                    ...(approveLead ? { pie_source: "GAP_DERIVED", operatorApproved: true } : {}),
                }),
            });
            if (res.ok) {
                toast.success(approveLead ? "Lead email saved & individually approved!" : "Lead email draft saved!");
                setPieDrawerLead(null);
                onRetry();
            } else {
                toast.error("Failed to save lead copy");
            }
        } catch {
            toast.error("Network error saving lead copy");
        } finally {
            setPieSaving(false);
        }
    };
    const footer = isError ? (
        <div className="px-5 py-3 flex flex-col items-center gap-2 border-t border-slate-200/60">
            <p className="text-[11.5px] text-slate-500 text-center max-w-[52ch] leading-relaxed">
                <AlertTriangleIcon className="w-3 h-3 inline-block mr-1 -mt-px text-red-500" />
                {errorMessage}
            </p>
            <button
                type="button"
                onClick={retry}
                disabled={retrying}
                className="h-7 px-3 rounded-md border border-slate-200 hover:border-slate-300 text-[12px] text-slate-700 hover:text-slate-900 inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
            >
                {retrying ? (
                    <Loader2Icon className="w-3 h-3 animate-spin" />
                ) : (
                    <RefreshCcwIcon className="w-3 h-3" />
                )}
                Try again
            </button>
        </div>
    ) : hasNextPage ? (
        <div className="px-5 py-3 flex justify-center border-t border-slate-200/60">
            <button
                onClick={onLoadMore}
                disabled={isFetchingNextPage}
                className="h-7 px-3 rounded-md border border-slate-200 hover:border-slate-300 text-[12px] text-slate-700 hover:text-slate-900 inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
            >
                {isFetchingNextPage ? (
                    <>
                        <Loader2Icon className="w-3 h-3 animate-spin" />
                        Loading…
                    </>
                ) : (
                    <>
                        <PlusIcon className="w-3 h-3" />
                        Load more
                        {totalCount > loadedCount && (
                            <span className="text-slate-400">
                                · {loadedCount.toLocaleString()} of {totalCount.toLocaleString()}
                            </span>
                        )}
                    </>
                )}
            </button>
        </div>
    ) : null;

    // Rows are loaded but the sub-filter hides all of them: still say so, and
    // still surface a failed page rather than swallowing it.
    if (contacts.length === 0) {
        return (
            <>
                <EmptyBlock title={emptyTitle} body={emptyBody} cta={emptyCta} />
                {footer}
            </>
        );
    }
    return (
        <>
            {banner}
            <table className="w-full text-left">
                <thead className="sticky top-0 bg-white z-[1]">
                    <tr className="border-b border-slate-200">
                        <th className="pl-5 pr-2 py-2 w-9">
                            <input
                                type="checkbox"
                                className="w-3.5 h-3.5 rounded accent-slate-900 cursor-pointer"
                                checked={isSelectedAll}
                                onChange={onToggleAll}
                            />
                        </th>
                        <Th className="max-w-0 w-full md:max-w-none md:w-auto">Name</Th>
                        <Th className="hidden md:table-cell">Company / Domain</Th>
                        {embedded ? (
                            <Th className="hidden lg:table-cell">{localStorage.getItem("tbm_active_workspace") === "troops" ? "Form Link" : "Email Preview"}</Th>
                        ) : (
                            <>
                                <Th className="hidden lg:table-cell w-36">Outreach State</Th>
                                <Th className="hidden xl:table-cell max-w-[280px]">Last Conversation</Th>
                            </>
                        )}
                        <Th className="w-auto md:w-28">{embedded ? "Progress" : "Status"}</Th>
                        {embedded && (
                            <>
                                <Th className="w-16 hidden md:table-cell">
                                    <span className="inline-flex items-center gap-1">
                                        Opened
                                        <span
                                            className="inline-flex cursor-help text-slate-300 hover:text-slate-500"
                                            title="Opens rely on the mail client loading images. Clients that block images show no open even when the email was read. A click by the person always counts as an open."
                                        >
                                            <InfoIcon className="w-3 h-3" aria-label="How opens are counted" />
                                        </span>
                                    </span>
                                </Th>
                                <Th className="w-16 hidden md:table-cell">Clicked</Th>
                                <Th className="w-16 hidden md:table-cell">Replied</Th>
                            </>
                        )}
                        {embedded ? (
                            <>
                                <Th className="w-48 hidden md:table-cell">Sequence step</Th>
                                <Th className="w-36 hidden xl:table-cell">
                                    <span className="inline-flex items-center gap-1">
                                        Sender
                                        <span
                                            className="inline-flex cursor-help text-slate-300 hover:text-slate-500"
                                            title="The mailbox this lead's whole sequence sends from. It is picked when the first email goes out and every follow-up keeps it, so the contact always hears from one address."
                                        >
                                            <InfoIcon className="w-3 h-3" aria-label="How the sender is chosen" />
                                        </span>
                                    </span>
                                </Th>
                            </>
                        ) : (
                            <Th className="w-24 text-right hidden md:table-cell">Campaigns</Th>
                        )}
                        <Th className="w-24 text-right hidden md:table-cell">{embedded ? "Last activity" : "Added"}</Th>
                        <th className="px-3 py-2 w-12"></th>
                    </tr>
                </thead>
                <tbody>
                    {contacts.map((c) => {
                        const isSel = isRowSelected(c.id);
                        const rawName =
                            (c.first_name || c.last_name)
                                ? `${c.first_name ?? ""} ${c.last_name ?? ""}`.trim()
                                : c.email;
                        const parts = rawName.split(/\s*\|\s*/);
                        const primaryName = parts[0] || rawName;
                        const subtitle = parts.length > 1 ? parts.slice(1).join(" · ") : "";

                        const cAny = c as any;
                        const customFields = (cAny.custom_fields || {}) as Record<string, string>;
                        const rawLeadFormLink = cAny.form_link || cAny.intake_link || customFields.form_link || customFields.intake_link || customFields.IntakeFormUrl || (() => {
                            const rawH = (customFields.handle || (c.company?.startsWith("@") ? c.company : "")).replace(/^@/, "");
                            if (!rawH && !c.email) return "";
                            const token = customFields.intakeToken || customFields.intake_token || c.id || rawH || c.email.split("@")[0];
                            return `https://tbmoutreach.tech/creator/intake/${encodeURIComponent(token)}`;
                        })();
                        const leadFormLink = rawLeadFormLink
                            ? String(rawLeadFormLink).replace(/^https?:\/\/(www\.)?(theboredmonkey\.com|app\.theboredmonkey\.com|localhost:\d+)/i, "https://tbmoutreach.tech")
                            : "";

                        const filteredCategories = (c.categories || []).filter(cat =>
                            !cat.title?.toLowerCase().includes("contact") &&
                            !cat.id?.toLowerCase().includes("unknown") &&
                            !cat.id?.toLowerCase().includes("never") &&
                            cat.title !== "NEVER REACHED"
                        );

                        // In the campaign Leads view, terminal leads (replied /
                        // bounced / unsubscribed) are "already processed" — render
                        // them muted so the eye lands on what's still in flight.
                        const lead = c.campaign_lead;
                        const processed =
                            embedded &&
                            !!lead &&
                            (lead.status === "replied" ||
                                lead.status === "bounced" ||
                                lead.status === "unsubscribed");
                        const isActiveLead = embedded && lead?.status === "active";
                        return (
                            <tr
                                key={c.id}
                                onClick={() => onRowClick(c.id)}
                                className={`group h-11 transition-colors cursor-pointer border-b border-slate-200/60 ${
                                    isSel
                                        ? "bg-[#FFF9DB]/50"
                                        : isActiveLead
                                            ? "bg-[#FFF9DB]/20 hover:bg-[#FFF9DB]/40"
                                            : processed
                                                ? "bg-slate-50/40 hover:bg-slate-50/80"
                                                : "hover:bg-slate-50/80"
                                }`}
                            >
                                <td
                                    className="pl-5 pr-2"
                                    onClick={(e) => e.stopPropagation()}
                                >
                                    <input
                                        type="checkbox"
                                        className="w-3.5 h-3.5 rounded accent-slate-900 cursor-pointer"
                                        checked={isSel}
                                        onChange={() => onToggle(c.id, !isSel)}
                                    />
                                </td>
                                <td className="px-3 max-w-0 w-full md:max-w-none md:w-auto">
                                    <div className="flex items-center gap-2.5 min-w-0">
                                        <div className="w-6 h-6 rounded-full bg-slate-100 flex items-center justify-center shrink-0">
                                            <span className="text-[9.5px] font-semibold text-slate-600">
                                                {(c.first_name || c.email)?.slice(0, 2).toUpperCase()}
                                            </span>
                                        </div>
                                        <div className="min-w-0">
                                            <div className={`text-[12.5px] font-medium truncate leading-tight flex items-center gap-1.5 ${processed ? "text-slate-400" : "text-slate-900"}`}>
                                                <span className="truncate" title={rawName}>{primaryName}</span>
                                                {subtitle && (
                                                    <span className="hidden xl:inline-block text-[10.5px] font-normal text-slate-400 truncate max-w-[150px]" title={subtitle}>
                                                        · {subtitle}
                                                    </span>
                                                )}
                                                {filteredCategories.length > 0 && (
                                                    <span className="inline-flex items-center gap-0.5 shrink-0">
                                                        {filteredCategories.slice(0, 2).map((cat) => (
                                                            <CategoryChip key={cat.id} category={cat} compact />
                                                        ))}
                                                    </span>
                                                )}
                                                {embedded && (customFields as any).pie_source && (
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            openPieDrawerForLead(c);
                                                        }}
                                                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold border shrink-0 cursor-pointer ${
                                                            (customFields as any).pie_source === "GAP_DERIVED"
                                                                ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                                                                : (customFields as any).pie_source === "HELD"
                                                                ? "bg-amber-50 text-amber-800 border-amber-300"
                                                                : "bg-blue-50 text-blue-800 border-blue-200"
                                                        }`}
                                                        title="Click to inspect or edit this lead's personalized PIE email copy"
                                                    >
                                                        {(customFields as any).pie_source === "GAP_DERIVED"
                                                            ? `🟢 Gap-Derived${(customFields as any).pie_cited_proof ? ` · ${String((customFields as any).pie_cited_proof).split(":")[0]}` : ""}`
                                                            : (customFields as any).pie_source === "HELD"
                                                            ? `🟡 HELD (${Array.isArray((customFields as any).pie_hold_reasons) ? (customFields as any).pie_hold_reasons[0] : "Review"})`
                                                            : `🔵 Fallback${(customFields as any).pie_cited_proof ? ` · ${String((customFields as any).pie_cited_proof).split(":")[0]}` : ""}`}
                                                    </button>
                                                )}
                                            </div>
                                            <div className="text-[10.5px] text-slate-400 truncate font-mono leading-tight flex items-center gap-1">
                                                <MailIcon className="w-2.5 h-2.5 shrink-0" />
                                                <span className="truncate">{c.email}</span>
                                                <VerificationBadge contact={c} />
                                            </div>
                                        </div>
                                    </div>
                                </td>
                                <td className="px-3 text-[12px] text-slate-600 truncate hidden md:table-cell">
                                    {c.company?.startsWith("@") ? (
                                        <span className="inline-flex items-center gap-1.5">
                                            <span className="inline-flex items-center gap-1 text-pink-600 bg-pink-50 px-2 py-0.5 rounded border border-pink-200 text-[11px] font-semibold">
                                                <span className="text-[10px]">📷</span>
                                                <a
                                                    href={`https://instagram.com/${c.company.replace(/^@/, '')}`}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="hover:underline"
                                                    onClick={(e) => e.stopPropagation()}
                                                    title="Open Instagram Profile"
                                                >
                                                    {c.company}
                                                </a>
                                            </span>
                                        </span>
                                    ) : c.is_email_handler ? (
                                        <span className="inline-flex items-center gap-1.5 text-slate-400" title={`Personal email handler (${c.email.split("@")[1] || "webmail"})`}>
                                            <MailIcon className="w-3 h-3 text-slate-400" />
                                            <span className="truncate italic text-[11.5px]">{c.company}</span>
                                        </span>
                                    ) : (c.company || c.domain) ? (
                                        <span className="inline-flex items-center gap-1.5 font-medium text-slate-700">
                                            <Building2Icon className="w-3 h-3 text-slate-400 shrink-0" />
                                            <span className="truncate">{c.company || c.domain}</span>
                                        </span>
                                    ) : (
                                        <span className="text-slate-300">—</span>
                                    )}
                                </td>
                                {embedded ? (
                                    <td className="px-3 text-[12px] text-slate-600 whitespace-nowrap hidden lg:table-cell" onClick={(e) => e.stopPropagation()}>
                                        {localStorage.getItem("tbm_active_workspace") === "troops" && leadFormLink ? (
                                            <div className="flex items-center gap-1.5">
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        navigator.clipboard.writeText(leadFormLink);
                                                        toast.success("Form link copied to clipboard!");
                                                    }}
                                                    className="inline-flex items-center gap-1 h-6 px-2 rounded-md bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-medium transition-colors cursor-pointer shadow-2xs"
                                                    title={`Copy link: ${leadFormLink}`}
                                                >
                                                    <CopyIcon className="w-3 h-3 text-amber-600" />
                                                    <span>Link</span>
                                                </button>
                                                <a
                                                    href={leadFormLink}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="size-6 rounded-md hover:bg-slate-100 text-slate-400 hover:text-slate-800 flex items-center justify-center transition-colors cursor-pointer"
                                                    title="Open live intake form in new tab"
                                                >
                                                    <ExternalLinkIcon className="w-3.5 h-3.5" />
                                                </a>
                                            </div>
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => openPieDrawerForLead(c)}
                                                className="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-md bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200/90 text-[11px] font-semibold transition-colors cursor-pointer shadow-2xs"
                                                title="Open Email Preview & PIE Copy Editor for this lead"
                                            >
                                                <MailOpenIcon className="w-3 h-3 text-amber-600" />
                                                <span>Email Preview</span>
                                            </button>
                                        )}
                                    </td>
                                ) : (
                                    <>
                                        <td className="px-3 hidden lg:table-cell">
                                            {c.temporal_state?.outreach_state ? (
                                                <div className="flex flex-col">
                                                    <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold tracking-tight w-fit ${
                                                        c.temporal_state.outreach_state === "DORMANT_REPLIED"
                                                            ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                                                            : c.temporal_state.outreach_state === "WARM_STALE"
                                                            ? "bg-amber-50 text-amber-700 border border-amber-200"
                                                            : c.temporal_state.outreach_state === "COLD_REENGAGEMENT"
                                                            ? "bg-purple-50 text-purple-700 border border-purple-200"
                                                            : c.temporal_state.outreach_state === "BURNED"
                                                            ? "bg-rose-50 text-rose-700 border border-rose-200"
                                                            : "bg-slate-100 text-slate-600 border border-slate-200"
                                                    }`}>
                                                        {c.temporal_state.outreach_state.replace(/_/g, " ")}
                                                    </span>
                                                    {c.temporal_state.days_since_last_contact !== null && c.temporal_state.days_since_last_contact !== undefined ? (
                                                        <span className="text-[10px] text-slate-400 font-mono mt-0.5">
                                                            {c.temporal_state.days_since_last_contact}d ago
                                                        </span>
                                                    ) : null}
                                                </div>
                                            ) : (
                                                <span className="text-slate-300 text-[11px]">—</span>
                                            )}
                                        </td>
                                        <td className="px-3 hidden xl:table-cell max-w-[280px]">
                                            {c.last_message_context?.subject && c.last_message_context.subject !== "No prior outreach" ? (
                                                <div className="flex flex-col min-w-0" title={`${c.last_message_context.subject}\n\n${c.last_message_context.body_hook || ""}`}>
                                                    <span className="text-[11.5px] font-medium text-slate-800 truncate leading-tight">
                                                        {c.last_message_context.subject}
                                                    </span>
                                                    {c.last_message_context.body_hook && (
                                                        <span className="text-[10.5px] text-slate-500 truncate leading-tight mt-0.5 italic">
                                                            "{c.last_message_context.body_hook}"
                                                        </span>
                                                    )}
                                                </div>
                                            ) : (
                                                <span className="text-slate-300 text-[11px] font-mono">—</span>
                                            )}
                                        </td>
                                    </>
                                )}
                                <td className="px-3">
                                    {embedded ? (
                                        <LeadStatusPill lead={lead} />
                                    ) : (
                                        <StatusPill subscribed={c.subscribed} />
                                    )}
                                </td>
                                {embedded && (
                                    <>
                                        <EngagementCell
                                            n={lead?.opened ?? 0}
                                            sent={(lead?.sent ?? 0) > 0}
                                            Icon={MailOpenIcon}
                                            label="opened"
                                            auto={(lead?.machine_opened ?? 0) > 0}
                                        />
                                        <EngagementCell
                                            n={lead?.clicked ?? 0}
                                            sent={(lead?.sent ?? 0) > 0}
                                            Icon={MousePointerClickIcon}
                                            label="clicked"
                                        />
                                        <EngagementCell
                                            n={lead?.replied ?? 0}
                                            sent={(lead?.sent ?? 0) > 0}
                                            Icon={CornerUpLeftIcon}
                                            label="replied"
                                        />
                                    </>
                                )}
                                {embedded ? (
                                    <>
                                    <td className="px-3 hidden md:table-cell">
                                        {lead?.completed_steps && lead.completed_steps.length > 0 ? (
                                            <div className="flex items-center gap-1 flex-wrap max-w-[240px]" title={`Sequence history: ${lead.completed_steps.join(" → ")}`}>
                                                {lead.completed_steps.map((st, idx) => {
                                                    const isLatest = idx === lead.completed_steps!.length - 1;
                                                    return (
                                                        <React.Fragment key={idx}>
                                                            {idx > 0 && <span className="text-[10px] text-slate-300 select-none">→</span>}
                                                            <span
                                                                className={`inline-flex items-center h-5 px-1.5 rounded text-[10.5px] font-medium whitespace-nowrap ${
                                                                    isLatest
                                                                        ? processed
                                                                            ? "bg-slate-100 text-slate-500 border border-slate-200"
                                                                            : "bg-[#FFF3B0] text-slate-900 border border-amber-200"
                                                                        : "bg-emerald-50 text-emerald-700 border border-emerald-200"
                                                                }`}
                                                            >
                                                                {st}
                                                            </span>
                                                        </React.Fragment>
                                                    );
                                                })}
                                            </div>
                                        ) : lead?.current_step ? (
                                            <span
                                                title={lead.current_step}
                                                className={`inline-flex items-center h-5 px-1.5 rounded text-[11px] font-medium max-w-[160px] ${
                                                    processed
                                                        ? "bg-slate-100 text-slate-400"
                                                        : "bg-[#FFF3B0] text-slate-900"
                                                }`}
                                            >
                                                <span className="truncate">{lead.current_step}</span>
                                            </span>
                                        ) : (
                                            <span className="text-[11px] text-slate-300">Not started</span>
                                        )}
                                    </td>
                                    <td className="px-3 hidden xl:table-cell">
                                        {lead?.sender ? (
                                            <span
                                                title={`Every step of this lead's sequence sends from ${lead.sender}`}
                                                className="block truncate text-[11.5px] text-slate-600"
                                            >
                                                {lead.sender}
                                            </span>
                                        ) : (
                                            <span className="text-[11px] text-slate-300">Not assigned</span>
                                        )}
                                    </td>
                                    </>
                                ) : (
                                    <td className="px-3 text-right font-mono text-[12px] text-slate-600 tabular-nums hidden md:table-cell">
                                        {c.campaigns?.length ?? 0}
                                    </td>
                                )}
                                <td className="px-3 text-right font-mono text-[11px] text-slate-500 tabular-nums hidden md:table-cell">
                                    {embedded
                                        ? lead?.last_activity_at
                                            ? new Date(lead.last_activity_at).toLocaleDateString("en-US", {
                                                  month: "short",
                                                  day: "numeric",
                                              })
                                            : "—"
                                        : c.created_at
                                            ? new Date(c.created_at).toLocaleDateString("en-US", {
                                                  month: "short",
                                                  day: "numeric",
                                              })
                                            : "—"}
                                </td>
                                <td className="px-3" onClick={(e) => e.stopPropagation()}>
                                    {/* Touch-safe: always visible on mobile, hover-reveal on desktop. */}
                                    <div className="flex items-center gap-0.5 opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity">
                                        {onRemoveFromCampaign ? (
                                            <button
                                                type="button"
                                                aria-label="Remove from campaign"
                                                onClick={() => onRemoveFromCampaign(c.id)}
                                                className="size-6 rounded text-slate-400 hover:text-amber-600 hover:bg-amber-50 flex items-center justify-center transition-colors"
                                            >
                                                <UserMinusIcon className="w-3 h-3" />
                                            </button>
                                        ) : (
                                            <button
                                                type="button"
                                                aria-label="Delete contact"
                                                onClick={() => onDelete(c.id)}
                                                className="size-6 rounded text-slate-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center transition-colors"
                                            >
                                                <TrashIcon className="w-3 h-3" />
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            aria-label="Contact details"
                                            onClick={() => onRowClick(c.id, "details")}
                                            className="size-6 rounded text-slate-400 hover:text-slate-900 hover:bg-slate-100 flex items-center justify-center transition-colors"
                                        >
                                            <MoreHorizontalIcon className="w-3 h-3" />
                                        </button>
                                    </div>
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
            {footer}

            {/* Per-Lead PIE Personalized Email Preview & Individual Approval Modal/Drawer (Matches Rich Email Template UI) */}
            {pieDrawerLead && (
                <div
                    className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px] flex justify-end"
                    onClick={() => setPieDrawerLead(null)}
                >
                    <div
                        className="w-full max-w-3xl bg-slate-50 h-full shadow-2xl border-l border-slate-200 flex flex-col overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        {/* Top Header Bar */}
                        <div className="px-6 py-4 bg-white border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
                            <div>
                                <div className="text-[15px] font-semibold text-slate-900 flex items-center gap-2">
                                    <span>Dedicated Lead Email — {pieDrawerLead.first_name || pieDrawerLead.email}</span>
                                    <span className="text-slate-400 font-normal">({pieDrawerLead.company || pieDrawerLead.domain || "Brand"})</span>
                                </div>
                                <div className="text-[12px] text-slate-500 mt-1 flex flex-wrap items-center gap-2">
                                    <span className="font-mono text-[11.5px]">{pieDrawerLead.email}</span>
                                    {pieDrawerLead.custom_fields?.pie_source && (
                                        <span className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border ${
                                            pieDrawerLead.custom_fields.pie_source === "GAP_DERIVED"
                                                ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                                                : pieDrawerLead.custom_fields.pie_source === "HELD"
                                                ? "bg-amber-50 text-amber-800 border-amber-300"
                                                : "bg-blue-50 text-blue-800 border-blue-200"
                                        }`}>
                                            {pieDrawerLead.custom_fields.pie_source === "GAP_DERIVED"
                                                ? "🟢 Gap-Derived (Consultant Diagnosis)"
                                                : pieDrawerLead.custom_fields.pie_source === "HELD"
                                                ? `🟡 HELD: ${(pieDrawerLead.custom_fields.pie_hold_reasons || ["review_required"]).join(", ")}`
                                                : "🔵 Fast Fallback (Template-Assembled)"}
                                        </span>
                                    )}
                                    {pieEditState.pie_case_study && (
                                        <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-slate-100 text-slate-700 border border-slate-200">
                                            Proof: {pieEditState.pie_case_study}
                                        </span>
                                    )}
                                </div>
                            </div>

                            <div className="flex items-center gap-2">
                                <div className="inline-flex p-0.5 rounded-lg bg-slate-100 border border-slate-200 text-[11px] font-medium">
                                    <button
                                        type="button"
                                        onClick={() => setPieDrawerMode("editor")}
                                        className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                                            pieDrawerMode === "editor"
                                                ? "bg-white text-slate-900 shadow-2xs font-semibold"
                                                : "text-slate-600 hover:text-slate-900"
                                        }`}
                                    >
                                        ✉️ Full Email View
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setPieDrawerMode("blocks")}
                                        className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                                            pieDrawerMode === "blocks"
                                                ? "bg-white text-slate-900 shadow-2xs font-semibold"
                                                : "text-slate-600 hover:text-slate-900"
                                        }`}
                                    >
                                        🧩 PIE Merge Blocks
                                    </button>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setPieDrawerLead(null)}
                                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-[12px] font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                                >
                                    Close
                                </button>
                            </div>
                        </div>

                        {/* Main Scrollable Content */}
                        <div className="p-6 overflow-y-auto flex-1 space-y-5">
                            {pieDrawerMode === "editor" ? (
                                <>
                                    {/* Step Switcher Tabs (Step 1 Initial Send vs Step 2 Follow-Up) */}
                                    <div className="flex items-center justify-between gap-2">
                                        <div className="inline-flex items-center gap-2">
                                            {pieFullEmailSteps.map((st, idx) => (
                                                <button
                                                    key={st.stepNumber}
                                                    type="button"
                                                    onClick={() => setPieDrawerStepIdx(idx)}
                                                    className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-[12px] font-semibold border transition-all cursor-pointer ${
                                                        pieDrawerStepIdx === idx
                                                            ? "bg-white text-slate-900 border-slate-300 shadow-xs"
                                                            : "bg-slate-100/80 text-slate-500 border-slate-200/70 hover:text-slate-800"
                                                    }`}
                                                >
                                                    <span className="size-5 rounded-full bg-slate-100 text-slate-700 text-[11px] font-bold inline-flex items-center justify-center border border-slate-200">
                                                        {st.stepNumber}
                                                    </span>
                                                    <span>
                                                        {idx === 0 ? "First Email (Initial Send)" : `Follow-up ${idx} (+${st.delayDays} days)`}
                                                    </span>
                                                </button>
                                            ))}
                                        </div>
                                        <span className="text-[11px] text-slate-400">
                                            Dispatched with official TheBoredMonkey signature
                                        </span>
                                    </div>

                                    {/* Exact Rich Email Card Matching Campaign Template View */}
                                    {pieFullEmailSteps[pieDrawerStepIdx] && (
                                        <div className="bg-white rounded-xl border border-slate-200/90 shadow-xs overflow-hidden">
                                            <div className="px-5 py-3.5 bg-slate-50/70 border-b border-slate-200/80 flex items-center justify-between gap-3">
                                                <div className="flex items-center gap-2.5">
                                                    <span className="size-6 rounded-full bg-white border border-slate-200 text-slate-800 text-[11.5px] font-semibold flex items-center justify-center shadow-2xs">
                                                        {pieDrawerStepIdx + 1}
                                                    </span>
                                                    <span className="text-[13.5px] font-semibold text-slate-900">
                                                        {pieDrawerStepIdx === 0 ? "First Email (Initial Send)" : `Follow-Up Email #${pieDrawerStepIdx}`}
                                                    </span>
                                                    <span className="text-[11.5px] text-slate-400">
                                                        • {pieDrawerStepIdx === 0 ? "Dispatched immediately when queue is active" : `Sent ${pieFullEmailSteps[pieDrawerStepIdx].delayDays} days after Step 1 if no reply`}
                                                    </span>
                                                </div>
                                            </div>

                                            <div className="p-5">
                                                <RichEmailEditor
                                                    subject={pieFullEmailSteps[pieDrawerStepIdx].subject}
                                                    onSubjectChange={(newSubj) => {
                                                        setPieFullEmailSteps((prev) =>
                                                            prev.map((s, i) => (i === pieDrawerStepIdx ? { ...s, subject: newSubj } : s))
                                                        );
                                                        if (pieDrawerStepIdx === 0) {
                                                            setPieEditState((s) => ({ ...s, pie_subject: newSubj }));
                                                        }
                                                    }}
                                                    bodyHtml={pieFullEmailSteps[pieDrawerStepIdx].bodyHtml}
                                                    bodyPlain={pieFullEmailSteps[pieDrawerStepIdx].bodyPlain}
                                                    onBodyChange={(newHtml, newPlain) => {
                                                        setPieFullEmailSteps((prev) =>
                                                            prev.map((s, i) =>
                                                                i === pieDrawerStepIdx ? { ...s, bodyHtml: newHtml, bodyPlain: newPlain } : s
                                                            )
                                                        );
                                                    }}
                                                    isFollowUp={pieDrawerStepIdx > 0}
                                                    stepIndex={pieDrawerStepIdx}
                                                    previewLead={{
                                                        ...pieDrawerLead,
                                                        pieMergeFields: pieEditState,
                                                    }}
                                                />
                                            </div>
                                        </div>
                                    )}
                                </>
                            ) : (
                                /* Structured PIE Merge Blocks View for granular paragraph editing */
                                <div className="bg-white rounded-xl border border-slate-200/90 shadow-xs p-5 space-y-4 text-[12.5px]">
                                    <div className="pb-2 border-b border-slate-100 flex items-center justify-between">
                                        <div>
                                            <div className="text-[13px] font-semibold text-slate-900">
                                                Granular Smartlead Merge Blocks (custom_fields.pie_*)
                                            </div>
                                            <div className="text-[11.5px] text-slate-500">
                                                Editing these blocks automatically updates the full rendered email in Full Email View.
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                hydratePieStepsFromBlocks(pieDrawerLead, pieEditState);
                                                setPieDrawerMode("editor");
                                                toast.success("Synced merge blocks into Full Email View!");
                                            }}
                                            className="px-3 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 text-[11.5px] font-semibold cursor-pointer"
                                        >
                                            Apply to Full Email View →
                                        </button>
                                    </div>

                                    <div>
                                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                                            Step 1 Subject Line ({"{{pie_subject}}"})
                                        </label>
                                        <input
                                            value={pieEditState.pie_subject}
                                            onChange={(e) => {
                                                const v = e.target.value;
                                                const next = { ...pieEditState, pie_subject: v };
                                                setPieEditState(next);
                                                hydratePieStepsFromBlocks(pieDrawerLead, next);
                                            }}
                                            className="w-full px-3 py-1.5 rounded-lg border border-slate-200 text-slate-900 font-medium"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                                            Opening Hook / Diagnosis ({"{{pie_opening_hook}}"})
                                        </label>
                                        <textarea
                                            rows={3}
                                            value={pieEditState.pie_opening_hook}
                                            onChange={(e) => {
                                                const v = e.target.value;
                                                const next = { ...pieEditState, pie_opening_hook: v };
                                                setPieEditState(next);
                                                hydratePieStepsFromBlocks(pieDrawerLead, next);
                                            }}
                                            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-slate-900"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                                            Playbook & Proof Bullets ({"{{pie_playbook_body}}"})
                                        </label>
                                        <textarea
                                            rows={5}
                                            value={pieEditState.pie_playbook_body}
                                            onChange={(e) => {
                                                const v = e.target.value;
                                                const next = { ...pieEditState, pie_playbook_body: v };
                                                setPieEditState(next);
                                                hydratePieStepsFromBlocks(pieDrawerLead, next);
                                            }}
                                            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-slate-900 font-mono text-[11.5px]"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                                            Closing CTA ({"{{pie_cta}}"})
                                        </label>
                                        <input
                                            value={pieEditState.pie_cta}
                                            onChange={(e) => {
                                                const v = e.target.value;
                                                const next = { ...pieEditState, pie_cta: v };
                                                setPieEditState(next);
                                                hydratePieStepsFromBlocks(pieDrawerLead, next);
                                            }}
                                            className="w-full px-3 py-1.5 rounded-lg border border-slate-200 text-slate-900"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                                            Verified Approved Proof Cited ({"{{pie_case_study}}"})
                                        </label>
                                        <input
                                            value={pieEditState.pie_case_study}
                                            onChange={(e) => setPieEditState((s) => ({ ...s, pie_case_study: e.target.value }))}
                                            className="w-full px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-slate-700 font-mono text-[11.5px]"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                                            Step 2 Follow-Up Body ({"{{pie_followup_1}}"})
                                        </label>
                                        <textarea
                                            rows={4}
                                            value={pieEditState.pie_followup_1}
                                            onChange={(e) => {
                                                const v = e.target.value;
                                                const next = { ...pieEditState, pie_followup_1: v };
                                                setPieEditState(next);
                                                hydratePieStepsFromBlocks(pieDrawerLead, next);
                                            }}
                                            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-slate-900"
                                        />
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Bottom Action Footer */}
                        <div className="px-6 py-3.5 bg-white border-t border-slate-200 flex items-center justify-between gap-2 shrink-0">
                            <span className="text-[11.5px] text-slate-500">
                                Individual review gate — saves to Postgres & syncs dedicated copy to Smartlead
                            </span>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    disabled={pieSaving}
                                    onClick={() => handleSaveLeadPieCopy(false)}
                                    className="h-8 px-3.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-[12px] font-medium cursor-pointer"
                                >
                                    Save Draft
                                </button>
                                <button
                                    type="button"
                                    disabled={pieSaving}
                                    onClick={() => handleSaveLeadPieCopy(true)}
                                    className="h-8 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[12px] font-semibold shadow-2xs cursor-pointer"
                                >
                                    {pieSaving ? "Saving…" : "✓ Save & Approve This Lead"}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
    return (
        <th
            className={`px-3 py-2 text-[10px] font-semibold text-slate-500 uppercase tracking-[0.14em] ${className ?? ""}`}
        >
            {children}
        </th>
    );
}

function StatusPill({ subscribed }: { subscribed: boolean }) {
    if (subscribed) {
        return (
            <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-emerald-700 uppercase tracking-[0.08em]">
                <span className="size-1.5 rounded-full bg-emerald-500" />
                <span className="hidden sm:inline">subscribed</span>
            </span>
        );
    }
    return (
        <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-slate-500 uppercase tracking-[0.08em]">
            <span className="size-1.5 rounded-full bg-slate-300" />
            <span className="hidden sm:inline">unsubscribed</span>
        </span>
    );
}

// One engagement column of the Leads view. A count of steps engaged, a dash
// for a lead that was sent but never did, and blank for a lead never emailed.
// A machine-only open (Apple MPP prefetch) reads "auto" so it is not mistaken
// for a person.
function EngagementCell({
    n,
    sent,
    Icon,
    label,
    auto = false,
}: {
    n: number;
    sent: boolean;
    Icon: typeof MailOpenIcon;
    label: string;
    auto?: boolean;
}) {
    return (
        <td className="px-3 hidden md:table-cell">
            {n > 0 ? (
                <span
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 tabular-nums"
                    title={`${label} ${n} ${n === 1 ? "email" : "emails"}`}
                >
                    <Icon className="w-3 h-3 shrink-0" />
                    {n}
                </span>
            ) : auto ? (
                <span
                    className="text-[10.5px] text-slate-400"
                    title="Opened by a mail client automatically, not by a person"
                >
                    auto
                </span>
            ) : sent ? (
                <span className="text-slate-300 text-[11px]" aria-label={`not ${label}`}>
                    —
                </span>
            ) : null}
        </td>
    );
}

// Per-lead processing state inside a campaign (campaign Leads view only).
// `active` renders the animated dot-grid loader (the same "processing" motif
// used across the app); every other state is a distinct lucide icon.
const LEAD_META: Record<
    LeadStatus,
    { label: string; dot: string; text: string; Icon: typeof ClockIcon }
> = {
    pending: { label: "Queued", dot: "bg-slate-300", text: "text-slate-500", Icon: ClockIcon },
    active: { label: "Processing", dot: "bg-amber-400", text: "text-slate-900", Icon: ClockIcon },
    completed: { label: "Done", dot: "bg-indigo-500", text: "text-indigo-700", Icon: CheckIcon },
    replied: { label: "Replied", dot: "bg-emerald-500", text: "text-emerald-700", Icon: CornerUpLeftIcon },
    bounced: { label: "Bounced", dot: "bg-rose-500", text: "text-rose-600", Icon: AlertTriangleIcon },
    failed: { label: "Failed", dot: "bg-rose-500", text: "text-rose-600", Icon: AlertTriangleIcon },
    unsubscribed: { label: "Unsubscribed", dot: "bg-slate-300", text: "text-slate-400", Icon: BanIcon },
    undeliverable: { label: "Undeliverable", dot: "bg-amber-500", text: "text-amber-600", Icon: AlertTriangleIcon },
};

function LeadStatusPill({ lead }: { lead?: ContactCampaignProgress | null }) {
    const raw = (lead?.status || "pending").toLowerCase();
    const status: LeadStatus =
        raw === "sent" ? "completed"
        : raw === "queued" ? "pending"
        : raw === "processing" ? "active"
        : raw === "done" ? "completed"
        : (raw in LEAD_META ? (raw as LeadStatus) : "pending");
    const meta = LEAD_META[status] || LEAD_META.pending;
    const Icon = meta.Icon || ClockIcon;
    // A failed lead carries the worker's reason; surface it on hover since the
    // pill itself only has room for the word.
    const title =
        status === "failed" && lead?.failure_reason
            ? `Could not send: ${lead.failure_reason}`
            : status === "undeliverable"
                ? "Address verification refused this recipient, so the campaign skips it"
                : undefined;
    return (
        <span
            className={`inline-flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-[0.08em] ${meta.text}`}
            title={title}
        >
            {status === "active" ? (
                <span className="campaign-grid text-slate-900 shrink-0" aria-hidden />
            ) : (
                <Icon className="w-3 h-3 shrink-0" />
            )}
            <span className="hidden sm:inline">{meta.label}</span>
        </span>
    );
}

// Compact campaign-state strip above the Leads list: a segmented bar + per-state
// counts, so you can see at a glance how the campaign is processing its leads.
//
// The numbers come from the server's campaign-wide `lead_counts` whenever it is
// there. Counting the loaded rows instead made the strip lie on any campaign
// past one page: a campaign of 57 leads showed "Queued 50, Done 0" purely
// because those were the 50 rows on screen (issue #189). The loaded-row count
// stays as the fallback so the strip is never blank on first paint.
function LeadProgressStrip({
    contacts,
    total,
    hasMore,
    serverCounts,
    leadStatus,
    engagement,
    onLeadStatus,
    onEngagement,
}: {
    contacts: { campaign_lead?: ContactCampaignProgress | null }[];
    total: number;
    hasMore: boolean;
    serverCounts?: CampaignLeadCounts;
    leadStatus?: LeadStatus;
    engagement?: LeadEngagement;
    onLeadStatus: (s: LeadStatus) => void;
    onEngagement: (e: LeadEngagement) => void;
}) {
    const counts = React.useMemo(() => {
        if (serverCounts) {
            return {
                pending: serverCounts.queued,
                active: serverCounts.processing,
                completed: serverCounts.completed,
                replied: serverCounts.replied,
                bounced: serverCounts.bounced,
                failed: serverCounts.failed,
                unsubscribed: serverCounts.unsubscribed,
                undeliverable: serverCounts.undeliverable ?? 0,
            } satisfies Record<LeadStatus, number>;
        }
        const c: Record<LeadStatus, number> = {
            pending: 0,
            active: 0,
            completed: 0,
            replied: 0,
            bounced: 0,
            failed: 0,
            unsubscribed: 0,
            undeliverable: 0,
        };
        for (const ct of contacts) {
            const raw = (ct.campaign_lead?.status || "pending").toLowerCase();
            const s: LeadStatus =
                raw === "sent" ? "completed"
                : raw === "queued" ? "pending"
                : raw === "processing" ? "active"
                : raw === "done" ? "completed"
                : (raw in c ? (raw as LeadStatus) : "pending");
            c[s]++;
        }
        return c;
    }, [contacts, serverCounts]);

    const loaded = contacts.length;
    // Stay mounted while a chip filter is active, or an empty scope would
    // take the only control that clears it off the screen.
    if (loaded === 0 && !leadStatus && !engagement && !(serverCounts && serverCounts.total > 0)) return null;
    // The bar's segments are shares of whatever the counts cover.
    const barTotal = serverCounts ? Math.max(serverCounts.total, 1) : loaded;
    const status = (key: LeadStatus) => ({
        active: leadStatus === key,
        onClick: () => onLeadStatus(key),
    });
    const engaged = (key: LeadEngagement) => ({
        active: engagement === key,
        onClick: () => onEngagement(key),
    });
    // Engagement totals only exist server-side; the fallback row count would
    // lie past one page, so the chips carry no number until they arrive.
    const eng = serverCounts
        ? {
              opened: serverCounts.opened,
              notOpened: Math.max(serverCounts.contacted - serverCounts.opened, 0),
              clicked: serverCounts.clicked,
              notClicked: Math.max(serverCounts.contacted - serverCounts.clicked, 0),
              replied: serverCounts.replied_any,
              notReplied: Math.max(serverCounts.contacted - serverCounts.replied_any, 0),
          }
        : undefined;

    const segs: { key: LeadStatus; color: string }[] = [
        { key: "active", color: "bg-amber-400" },
        { key: "completed", color: "bg-indigo-500" },
        { key: "replied", color: "bg-emerald-500" },
        { key: "pending", color: "bg-slate-300" },
        { key: "bounced", color: "bg-rose-400" },
        { key: "failed", color: "bg-rose-500" },
        { key: "unsubscribed", color: "bg-slate-200" },
        { key: "undeliverable", color: "bg-amber-500" },
    ];

    return (
        <div className="px-5 py-2.5 border-b border-slate-200/60 flex items-center gap-x-4 gap-y-2 flex-wrap">
            <div className="flex-1 min-w-[160px] max-w-[360px]">
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                    {segs.map((s) =>
                        counts[s.key] ? (
                            <div
                                key={s.key}
                                className={`${s.color} transition-[width] duration-500 ease-out`}
                                style={{ width: `${(counts[s.key] / barTotal) * 100}%` }}
                            />
                        ) : null,
                    )}
                </div>
            </div>
            <div className="flex items-center gap-2 text-[11px] flex-wrap">
                <StripChip dot="bg-amber-400" label="Processing" n={counts.active} loader={counts.active > 0} {...status("active")} />
                <StripChip dot="bg-indigo-500" label="Done" n={counts.completed} {...status("completed")} />
                <StripChip dot="bg-emerald-500" label="Replied" n={counts.replied} {...status("replied")} />
                <StripChip dot="bg-slate-300" label="Queued" n={counts.pending} {...status("pending")} />
                <StripChip dot="bg-rose-400" label="Bounced" n={counts.bounced} {...status("bounced")} />
                {(counts.failed > 0 || leadStatus === "failed") && (
                    <StripChip dot="bg-rose-500" label="Failed" n={counts.failed} {...status("failed")} />
                )}
                {(counts.undeliverable > 0 || leadStatus === "undeliverable") && (
                    <StripChip dot="bg-amber-500" label="Undeliverable" n={counts.undeliverable} {...status("undeliverable")} />
                )}
                <StripChip dot="bg-slate-300" label="Unsub" n={counts.unsubscribed} {...status("unsubscribed")} />
                <span className="h-4 w-px bg-slate-200 mx-0.5" aria-hidden />
                <StripChip Icon={MailOpenIcon} label="Opened" n={eng?.opened} {...engaged("opened")} />
                <StripChip Icon={MailOpenIcon} label="Not opened" n={eng?.notOpened} {...engaged("not_opened")} />
                <StripChip Icon={MousePointerClickIcon} label="Clicked" n={eng?.clicked} {...engaged("clicked")} />
                <StripChip Icon={MousePointerClickIcon} label="Not clicked" n={eng?.notClicked} {...engaged("not_clicked")} />
                <StripChip Icon={CornerUpLeftIcon} label="Replied" n={eng?.replied} {...engaged("replied")} />
                <StripChip Icon={CornerUpLeftIcon} label="Not replied" n={eng?.notReplied} {...engaged("not_replied")} />
            </div>
            <div className="ml-auto flex items-center gap-2 text-[10.5px] text-slate-400 tabular-nums">
                {counts.active > 0 && (
                    <span className="inline-flex items-center gap-1 text-emerald-600 font-medium">
                        <span className="relative flex size-1.5">
                            <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-60 animate-ping" />
                            <span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
                        </span>
                        Live
                    </span>
                )}
                <span>
                    {hasMore ? `${loaded} of ${total} loaded` : `${total} lead${total === 1 ? "" : "s"}`}
                </span>
            </div>
        </div>
    );
}

// A scope chip: click toggles that scope as the server filter. Status chips
// carry a colour dot, engagement chips a lucide icon; `n` is omitted while the
// server total is not known yet.
function StripChip({
    dot,
    Icon,
    label,
    n,
    loader = false,
    active = false,
    onClick,
}: {
    dot?: string;
    Icon?: typeof MailOpenIcon;
    label: string;
    n?: number;
    loader?: boolean;
    active?: boolean;
    onClick: () => void;
}) {
    return (
        <button
            type="button"
            aria-pressed={active}
            onClick={onClick}
            className={`inline-flex items-center gap-1.5 h-6 px-1.5 -mx-0.5 rounded-md border transition-colors ${
                active
                    ? "border-amber-200 bg-[#FFF9DB] text-slate-900"
                    : "border-transparent hover:bg-slate-100 text-slate-500"
            }`}
        >
            {loader ? (
                <span className="campaign-grid text-slate-900" aria-hidden />
            ) : Icon ? (
                <Icon className={`w-3 h-3 ${active ? "text-slate-900" : "text-slate-400"}`} />
            ) : (
                <span className={`size-1.5 rounded-full ${dot}`} />
            )}
            <span className={active ? "text-slate-900" : "text-slate-500"}>{label}</span>
            {n !== undefined && (
                <span className={`font-mono tabular-nums ${active ? "text-slate-900" : "text-slate-900"}`}>{n}</span>
            )}
        </button>
    );
}

// deletePrompt words the confirm so a 12,000-row select-all does not read the
// same as three ticked rows.
function deletePrompt(count: number): string {
    if (count === 1) return "Delete this contact? It is removed from every campaign and segment it belongs to.";
    return `Delete ${count.toLocaleString()} contacts? They are removed from every campaign and segment they belong to. This cannot be undone.`;
}

// The bridge between "every row on screen" and "every row that matches". The
// table only ever holds the pages it has loaded, so ticking the header can
// never mean the whole filtered set on its own; this says what is selected and
// offers the rest in one click.
function SelectAllBanner({
    noun,
    selectAll,
    count,
    loadedCount,
    total,
    canSelectAllMatching,
    onSelectAllMatching,
    onClear,
}: {
    noun: string;
    selectAll: boolean;
    count: number;
    loadedCount: number;
    total: number;
    canSelectAllMatching: boolean;
    onSelectAllMatching: () => void;
    onClear: () => void;
}) {
    if (!selectAll && !canSelectAllMatching) return null;
    const plural = (n: number) => (n === 1 ? noun : `${noun}s`);
    return (
        <div className="px-5 py-2 bg-[#FFF9DB]/70 border-b border-amber-200 text-[12px] text-slate-900 flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-center">
            {selectAll ? (
                <>
                    <span>
                        All <span className="font-medium">{count.toLocaleString()}</span> {plural(count)} matching this
                        view are selected.
                    </span>
                    <button
                        type="button"
                        onClick={onClear}
                        className="font-medium underline underline-offset-2 hover:text-black"
                    >
                        Clear selection
                    </button>
                </>
            ) : (
                <>
                    <span>
                        The <span className="font-medium">{loadedCount.toLocaleString()}</span> {plural(loadedCount)} loaded
                        here are selected.
                    </span>
                    <button
                        type="button"
                        onClick={onSelectAllMatching}
                        className="font-medium underline underline-offset-2 hover:text-black"
                    >
                        Select all {total.toLocaleString()} matching
                    </button>
                </>
            )}
        </div>
    );
}

function SelectionBar({
    count,
    deleting,
    pushTargets,
    pushing,
    onPush,
    onBulkEdit,
    onResearch,
    researching,
    onVerify,
    onMarkDeliverable,
    verifying,
    onDelete,
    onClear,
    selection,
    segment,
    onExclude,
    excluding,
    campaign,
    onRemoveFromCampaign,
    removing,
    onSuppress,
    suppressing,
}: {
    count: number;
    deleting: boolean;
    pushTargets: IntegrationConnection[];
    pushing: boolean;
    onPush: (connectionId: string, providerLabel: string) => void;
    onBulkEdit: () => void;
    onResearch: () => void;
    researching: boolean;
    onVerify: () => void;
    onMarkDeliverable: () => void;
    verifying: boolean;
    onDelete: () => void;
    onClear: () => void;
    selection: ContactSelection;
    segment?: { id: string; name: string };
    onExclude: () => void;
    excluding: boolean;
    campaign?: MiniCampaign;
    onRemoveFromCampaign?: () => void;
    removing?: boolean;
    onSuppress?: () => void;
    suppressing?: boolean;
}) {
    if (count === 0) return null;
    return (
        // Fixed, not absolute. On a campaign's Leads tab this sits inside a
        // wrapper that grows with the table, so an absolutely positioned bar
        // parked itself at the bottom of the whole list: selecting rows
        // appeared to do nothing until you scrolled past every lead.
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 flex items-center max-w-[calc(100vw-16px)] flex-wrap justify-center md:max-w-none md:flex-nowrap gap-1.5 rounded-full border border-slate-900/10 bg-white shadow-[0_8px_30px_rgb(0,0,0,0.12)] px-2.5 py-1.5">
            <div className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-full bg-[#18181B] text-white text-[12px] font-medium shadow-xs">
                <CheckIcon className="w-3 h-3 text-[#FFE600]" />
                <span>{count.toLocaleString()} selected</span>
            </div>
            {pushTargets.length > 0 && (
                <PopoverMenu side="top" align="center">
                    <PopoverMenuTrigger asChild>
                        <button
                            type="button"
                            disabled={pushing}
                            className="h-7 px-2.5 rounded-full text-[12px] text-slate-700 hover:text-slate-900 hover:bg-slate-100 font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer"
                        >
                            {pushing ? (
                                <Loader2Icon className="w-3 h-3 animate-spin" />
                            ) : (
                                <CableIcon className="w-3 h-3" />
                            )}
                            <span className="hidden sm:inline">Push to CRM</span>
                        </button>
                    </PopoverMenuTrigger>
                    <PopoverMenuContent>
                        <PopoverMenuLabel>Push {count.toLocaleString()} to</PopoverMenuLabel>
                        {pushTargets.map((t) => {
                            const label = PROVIDER_LABELS[t.provider];
                            const custom = t.label && t.label.toLowerCase() !== t.provider ? ` · ${t.label}` : "";
                            return (
                                <PopoverMenuItem key={t.id} onSelect={() => onPush(t.id, label)}>
                                    {label}
                                    {custom}
                                </PopoverMenuItem>
                            );
                        })}
                    </PopoverMenuContent>
                </PopoverMenu>
            )}
            <button
                type="button"
                onClick={onBulkEdit}
                className="h-7 px-2.5 rounded-full text-[12px] text-slate-700 hover:text-slate-900 hover:bg-slate-100 font-medium transition-colors cursor-pointer"
            >
                Edit
            </button>
            <AddToSegmentMenu selection={selection} count={count} onDone={onClear} />
            {segment && (
                <button
                    type="button"
                    onClick={onExclude}
                    disabled={excluding}
                    className="h-7 px-2.5 rounded-full text-[12px] text-amber-700 hover:text-white hover:bg-amber-600 font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer"
                >
                    {excluding ? <Loader2Icon className="w-3 h-3 animate-spin" /> : <XIcon className="w-3 h-3" />}
                    <span className="hidden sm:inline">Remove from segment</span>
                </button>
            )}
            {campaign && onRemoveFromCampaign && (
                <button
                    type="button"
                    onClick={onRemoveFromCampaign}
                    disabled={removing}
                    className="h-7 px-2.5 rounded-full text-[12px] text-amber-700 hover:text-white hover:bg-amber-600 font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer"
                >
                    {removing ? <Loader2Icon className="w-3 h-3 animate-spin" /> : <UserMinusIcon className="w-3 h-3" />}
                    <span className="hidden sm:inline">Remove from campaign</span>
                </button>
            )}
            <button
                type="button"
                onClick={onResearch}
                disabled={researching}
                className="h-7 px-2.5 rounded-full text-[12px] text-slate-700 hover:text-slate-950 hover:bg-slate-100 font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer"
            >
                {researching ? <Loader2Icon className="w-3 h-3 animate-spin" /> : <SparklesIcon className="w-3 h-3" />}
                <span className="hidden sm:inline">Research</span>
            </button>
            <PopoverMenu side="top" align="center">
                <PopoverMenuTrigger asChild>
                    <button
                        type="button"
                        disabled={verifying}
                        className="h-7 px-2.5 rounded-full text-[12px] text-slate-700 hover:text-emerald-700 hover:bg-emerald-50 font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer"
                    >
                        {verifying ? <Loader2Icon className="w-3 h-3 animate-spin" /> : <ShieldCheckIcon className="w-3 h-3" />}
                        <span className="hidden sm:inline">Verify</span>
                    </button>
                </PopoverMenuTrigger>
                <PopoverMenuContent>
                    <PopoverMenuLabel>Address verification</PopoverMenuLabel>
                    <PopoverMenuItem onSelect={onVerify}>Re-verify {count.toLocaleString()}</PopoverMenuItem>
                    <PopoverMenuItem onSelect={onMarkDeliverable}>Mark deliverable</PopoverMenuItem>
                </PopoverMenuContent>
            </PopoverMenu>
            {/* Inside a campaign the destructive action is leaving the campaign,
                not leaving the workspace — same rule as the row action, which
                shows Remove instead of Delete there. */}
            {!campaign && onSuppress && (
                <button
                    type="button"
                    onClick={onSuppress}
                    disabled={suppressing}
                    className="h-7 px-2.5 rounded text-[12px] text-amber-700 hover:text-white hover:bg-amber-600 font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60"
                >
                    {suppressing ? <Loader2Icon className="w-3 h-3 animate-spin" /> : <BanIcon className="w-3 h-3" />}
                    <span className="hidden sm:inline">Suppress / Quarantine</span>
                </button>
            )}
            {!campaign && (
                <button
                    type="button"
                    onClick={onDelete}
                    disabled={deleting}
                    className="h-7 px-2.5 rounded text-[12px] text-red-600 hover:text-white hover:bg-red-600 font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60"
                >
                    {deleting ? <Loader2Icon className="w-3 h-3 animate-spin" /> : <TrashIcon className="w-3 h-3" />}
                    <span className="hidden sm:inline">Delete</span>
                </button>
            )}
            <div className="h-4 w-px bg-slate-200" />
            <button
                type="button"
                onClick={onClear}
                className="h-7 px-2.5 rounded text-[12px] text-slate-500 hover:text-slate-900 transition-colors"
            >
                Clear
            </button>
        </div>
    );
}
