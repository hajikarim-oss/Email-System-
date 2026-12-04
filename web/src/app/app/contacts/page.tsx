import { motion } from "framer-motion";
import ContactsTable from "@/components/app/contacts/ContactsTable";
import AdvisorSummaryBar from "@/components/app/advisor/AdvisorSummaryBar";
import { NoAccess } from "@/components/layout/NoAccess";
import { usePermission } from "@/hooks/usePermission";

export default function ContactsPage() {
    const canView = usePermission("VIEW_CONTACTS");
    if (!canView) return <NoAccess feature="contacts" permissionLabel="View contacts" />;

    return (
        <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="flex flex-col flex-1 min-h-full bg-[#FAF9F5]"
        >
            {/* List-hygiene findings sit flush on warm paper when present, 0px when empty. */}
            <div className="px-5 pt-3 empty:hidden">
                <AdvisorSummaryBar
                    surface="contacts"
                    noun="list"
                    nounPlural="lists"
                    className="rounded-xl border-stone-200/90 bg-white/90"
                />
            </div>

            <div className="flex-1 min-h-0 flex flex-col">
                <ContactsTable />
            </div>
        </motion.div>
    );
}
