import { createHash } from "node:crypto";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import type { EmailLogContext } from "@/lib/emailLogs";

const CAMPAIGN = "rent-indijan-domain-christmas-2026";
const NOTICE_END = "A belépési adataid nem változtak. Boldog karácsonyt kívánunk!";
const NOTICE_TEXT = `A Rentapp új címe: https://rent.indijan.app. Kérjük, ezentúl itt lépj be. ${NOTICE_END}`;
const NOTICE_HTML = `<p style="margin-top:24px;padding:14px;background:#f0f5ff;color:#172033;border-radius:10px;">A Rentapp új címe: <a href="https://rent.indijan.app" style="color:#1d4ed8;">rent.indijan.app</a>. Kérjük, ezentúl itt lépj be. ${NOTICE_END}</p>`;

function noticeLogId(tenantId: string) {
    const hex = createHash("sha256").update(`${CAMPAIGN}:${tenantId}`).digest("hex").slice(0, 32).split("");
    hex[12] = "8";
    hex[16] = "8";
    const id = hex.join("");
    return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

// The log's primary key is an atomic, per-tenant claim across concurrent sends.
export async function claimTenantDomainNotice(context: EmailLogContext, recipient: string, subject: string) {
    if (context.recipientRole !== "TENANT" || !context.tenantId) return null;
    const id = noticeLogId(context.tenantId);
    const admin = createSupabaseAdminClient();
    const now = new Date().toISOString();
    const row = {
        id,
        owner_id: context.ownerId,
        tenant_id: context.tenantId,
        property_id: context.propertyId ?? null,
        charge_id: context.chargeId ?? null,
        category: context.category,
        template_key: context.templateKey ?? null,
        recipient_role: "TENANT",
        recipient_email: recipient,
        subject,
        provider: "AWS_SES",
        status: "PENDING",
        last_event_at: now,
        meta: { ...context.meta, domainNotice: CAMPAIGN },
    };
    const { error } = await admin.from("email_delivery_logs").insert(row);
    if (!error) return { id, text: NOTICE_TEXT, html: NOTICE_HTML };
    if (error.code !== "23505") {
        console.error("Domain notice claim failed", error.message);
        return null;
    }

    // A rejected send can be retried; an in-flight or accepted send cannot.
    const { data, error: retryError } = await admin.from("email_delivery_logs")
        .update({ ...row, accepted_at: null, failed_at: null, error_message: null, provider_message_id: null })
        .eq("id", id).eq("status", "FAILED").select("id").maybeSingle();
    if (retryError) console.error("Domain notice retry claim failed", retryError.message);
    return data ? { id, text: NOTICE_TEXT, html: NOTICE_HTML } : null;
}

export async function finishTenantDomainNotice(id: string, result: { ok: boolean; providerMessageId?: string; error?: string }) {
    const now = new Date().toISOString();
    const { error } = await createSupabaseAdminClient().from("email_delivery_logs").update({
        status: result.ok ? "ACCEPTED" : "FAILED",
        accepted_at: result.ok ? now : null,
        failed_at: result.ok ? null : now,
        last_event_at: now,
        provider_message_id: result.providerMessageId ?? null,
        error_message: result.error ?? null,
    }).eq("id", id);
    if (error) console.error("Domain notice log update failed", error.message);
}
