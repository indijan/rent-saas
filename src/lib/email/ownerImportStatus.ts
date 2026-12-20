import { renderImportInvoiceStatusEmail } from "@/lib/email/templates";
import { sendEmail } from "@/lib/email/resend";

type ImportStatusEmailData = Omit<Parameters<typeof renderImportInvoiceStatusEmail>[0], "ownerEmail">;

type SendOwnerImportStatusInput = {
    ownerId: string;
    ownerEmail: string;
    ingestionId?: string | null;
    propertyId?: string | null;
    chargeId?: string | null;
    email: ImportStatusEmailData;
};

export async function sendOwnerImportStatusEmail(input: SendOwnerImportStatusInput) {
    const result = await sendEmail({
        ...renderImportInvoiceStatusEmail({
            ownerEmail: input.ownerEmail,
            ...input.email,
        }),
        log: {
            ownerId: input.ownerId,
            propertyId: input.propertyId ?? null,
            chargeId: input.chargeId ?? null,
            category: "INVOICE_IMPORT_STATUS",
            templateKey: "import_invoice_status",
            recipientRole: "OWNER",
            meta: {
                source: "invoice_import",
                ingestionId: input.ingestionId ?? null,
                status: input.email.status,
                fileName: input.email.fileName ?? null,
            },
        },
    });

    if (!result.ok) {
        console.error("Owner invoice import notification failed", {
            ingestionId: input.ingestionId ?? null,
            error: result.error,
        });
    }

    return result;
}
