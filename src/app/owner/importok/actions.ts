"use server";

import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth/requireRole";
import { extractInvoiceFromBuffer } from "@/app/owner/properties/[id]/charges/actions";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { rotateInboundMailbox } from "@/lib/inboundMailboxes";
import { findOwnerSupplierProfile, learnSupplierCorrection } from "@/lib/supplierProfiles";
import { getConfiguredStorageBucketName, removeDocumentObjects, uploadDocumentObject } from "@/lib/documentStorage";
import type { ImportMode } from "@/lib/importModes";
import { normalizeImportedChargeMode } from "@/lib/importChargeNormalization";
import { findExactDocumentMatch, saveDocumentFingerprint } from "@/lib/documentFingerprints";

function safeFileName(value: string) {
    return value.replaceAll(" ", "_").replace(/[^a-zA-Z0-9._-]/g, "");
}

type PropertyRow = {
    id: string;
    name: string;
    tenant_id: string | null;
};

type IngestionRow = {
    id: string;
    owner_id: string;
    source_attachment_name: string | null;
    storage_key: string;
    extracted_data: Record<string, unknown> | null;
    normalized_data: Record<string, unknown> | null;
    created_document_id: string | null;
};

type NormalizedDraftInput = {
    issuer_name: string | null;
    due_date: string;
    gross_amount: number;
    currency: string;
    charge_type: string;
};

async function updateDraftFromNormalized(
    admin: ReturnType<typeof createSupabaseAdminClient>,
    ownerId: string,
    chargeId: string,
    documentId: string | null,
    property: PropertyRow,
    ingestion: IngestionRow,
    normalized: NormalizedDraftInput,
    tenantId: string | null
) {
    const { error: chargeError } = await admin
        .from("charges")
        .update({
            property_id: property.id,
            owner_id: ownerId,
            tenant_id: tenantId,
            type: normalized.charge_type,
            title: normalized.issuer_name || ingestion.source_attachment_name?.replace(/\.pdf$/i, "") || "Importált számla",
            amount: normalized.gross_amount,
            currency: normalized.currency,
            due_date: normalized.due_date,
        })
        .eq("id", chargeId)
        .eq("owner_id", ownerId);

    if (chargeError) {
        return { ok: false as const, error: chargeError.message || "A draft díj frissítése nem sikerült." };
    }

    if (documentId) {
        const { error: documentError } = await admin
        .from("documents")
        .update({
            owner_id: ownerId,
            tenant_id: tenantId,
            property_id: property.id,
            charge_id: chargeId,
            bucket_path: ingestion.storage_key,
                type: "INVOICE",
            })
            .eq("id", documentId)
            .eq("owner_id", ownerId);

        if (documentError) {
            return { ok: false as const, error: documentError.message || "A dokumentum frissítése nem sikerült." };
        }
    }

    return { ok: true as const, chargeId, documentId };
}

async function createDraftFromNormalized(
    supabase: Awaited<ReturnType<typeof requireRole>>["supabase"],
    ownerId: string,
    property: PropertyRow,
    ingestion: IngestionRow,
    normalized: NormalizedDraftInput,
    tenantId: string | null
) {
    const { data: createdCharge, error: chargeError } = await supabase
        .from("charges")
        .insert({
            property_id: property.id,
            owner_id: ownerId,
            tenant_id: tenantId,
            type: normalized.charge_type,
            title: normalized.issuer_name || ingestion.source_attachment_name?.replace(/\.pdf$/i, "") || "Importált számla",
            amount: normalized.gross_amount,
            currency: normalized.currency,
            due_date: normalized.due_date,
            status: "IMPORT_DRAFT",
        })
        .select("id")
        .single();

    if (chargeError || !createdCharge) {
        return { ok: false as const, error: chargeError?.message || "A draft díj létrehozása nem sikerült." };
    }

    const { data: createdDocument, error: documentError } = await supabase
        .from("documents")
        .insert({
            owner_id: ownerId,
            tenant_id: tenantId,
            property_id: property.id,
            charge_id: createdCharge.id,
            bucket_path: ingestion.storage_key,
            type: "INVOICE",
        })
        .select("id")
        .single();

    if (documentError || !createdDocument) {
        await supabase.from("charges").delete().eq("id", createdCharge.id).eq("owner_id", ownerId);
        return { ok: false as const, error: documentError?.message || "A dokumentum kapcsolása nem sikerült." };
    }

    return {
        ok: true as const,
        chargeId: createdCharge.id,
        documentId: createdDocument.id,
    };
}

export async function createManualIngestion(formData: FormData) {
    const { supabase, user } = await requireRole("OWNER");
    const admin = createSupabaseAdminClient();

    const propertyId = String(formData.get("property_id") || "").trim();
    const importMode = String(formData.get("import_mode") || "FORWARDED").trim().toUpperCase();
    const allowDuplicate = formData.get("allow_duplicate") === "yes";
    const document = formData.get("document");
    const documentFile = document instanceof File ? document : null;

    if (!propertyId) {
        return { ok: false, error: "Válassz ki egy ingatlant." };
    }
    if (!documentFile || documentFile.size === 0) {
        return { ok: false, error: "Tölts fel egy PDF számlát." };
    }
    if (documentFile.type !== "application/pdf") {
        return { ok: false, error: "Csak PDF számla tölthető fel." };
    }

    const { data: property, error: propertyError } = await supabase
        .from("properties")
        .select("id,name,tenant_id")
        .eq("id", propertyId)
        .eq("owner_id", user.id)
        .single();

    if (propertyError || !property) {
        return { ok: false, error: "Az ingatlan nem található." };
    }

    const buffer = Buffer.from(await documentFile.arrayBuffer());
    const fingerprintResult = await findExactDocumentMatch(admin, user.id, buffer);
    if (!fingerprintResult.ok) {
        return { ok: false, error: fingerprintResult.error };
    }
    if (fingerprintResult.duplicate && !allowDuplicate) {
        return {
            ok: false,
            error: "Ez a PDF pontosan megegyezik egy már rögzített számlával. Nyisd meg a meglévő tételt, vagy külön erősítsd meg az új piszkozat készítését.",
            duplicateDocumentId: fingerprintResult.duplicate.documentId,
            duplicateChargeId: fingerprintResult.duplicate.chargeId,
            duplicateMatch: {
                issuerName: fingerprintResult.duplicate.issuerName,
                grossAmount: fingerprintResult.duplicate.grossAmount,
                dueDate: fingerprintResult.duplicate.dueDate,
            },
        };
    }

    const ingestionId = randomUUID();
    const safeName = safeFileName(documentFile.name || "invoice.pdf") || "invoice.pdf";
    const storageKey = `${user.id}/ingestions/${ingestionId}/${Date.now()}-${safeName}`;

    try {
        await uploadDocumentObject(storageKey, buffer, documentFile.type);
    } catch {
        return { ok: false, error: "A dokumentum feltöltése nem sikerült." };
    }

    const { error: ingestionInsertError } = await admin
        .from("document_ingestions")
        .insert({
            id: ingestionId,
            owner_id: user.id,
            source_type: "UPLOAD",
            source_attachment_name: documentFile.name,
            storage_bucket: getConfiguredStorageBucketName(),
            storage_key: storageKey,
            status: "RECEIVED",
            normalized_data: {
                property_id: property.id,
                property_name: property.name,
                import_mode: importMode,
            },
        });

    if (ingestionInsertError) {
        await removeDocumentObjects([storageKey]);
        return { ok: false, error: ingestionInsertError.message };
    }

    const extraction = await extractInvoiceFromBuffer(buffer, user.id);
    if (!extraction.ok || !extraction.data) {
        await admin
            .from("document_ingestions")
            .update({
                status: "FAILED",
                error_message: extraction.ok ? "Ismeretlen feldolgozási hiba." : extraction.error,
                processed_at: new Date().toISOString(),
            })
            .eq("id", ingestionId)
            .eq("owner_id", user.id);
        revalidatePath("/owner/importok");
        return { ok: false, error: extraction.ok ? "A feldolgozás nem sikerült." : extraction.error };
    }

    const normalized = {
        issuer_name: extraction.data.name,
        due_date: extraction.data.due_date,
        gross_amount: extraction.data.amount,
        currency: extraction.data.currency || "HUF",
        charge_type: extraction.data.type || "OTHER",
        property_id: property.id,
        property_name: property.name,
        document_text: extraction.text.slice(0, 30_000),
        import_mode: importMode,
    };

    ({ importMode: normalized.import_mode, chargeType: normalized.charge_type } = normalizeImportedChargeMode(
        normalized.import_mode as ImportMode,
        normalized.charge_type
    ));

    if (normalized.issuer_name) {
        const supplierProfile = await findOwnerSupplierProfile(user.id, normalized.issuer_name);
        if (supplierProfile) {
            normalized.currency = normalized.currency || supplierProfile.currency_hint || "HUF";
            normalized.charge_type = normalized.charge_type === "OTHER" && supplierProfile.default_charge_type
                ? supplierProfile.default_charge_type
                : normalized.charge_type;
        }
    }

    ({ importMode: normalized.import_mode, chargeType: normalized.charge_type } = normalizeImportedChargeMode(
        normalized.import_mode as ImportMode,
        normalized.charge_type
    ));

    if (!normalized.gross_amount || !normalized.due_date) {
        await admin
            .from("document_ingestions")
            .update({
                status: "NEEDS_REVIEW",
                extracted_data: extraction.data,
                normalized_data: normalized,
                confidence: 0.45,
                error_message: "Az összeg vagy az esedékesség nem volt egyértelműen kinyerhető.",
                processed_at: new Date().toISOString(),
            })
            .eq("id", ingestionId)
            .eq("owner_id", user.id);
        revalidatePath("/owner/importok");
        revalidatePath("/owner/todo");
        revalidatePath("/owner/osszefoglalo");
        return {
            ok: true,
            needsReview: true,
            ingestionId,
            nextHref: `/owner/importok/${ingestionId}?status=success&message=${encodeURIComponent("A számla beérkezett, de ellenőrzést igényel.")}`,
        };
    }

    const draftResult = await createDraftFromNormalized(
        supabase,
        user.id,
        property,
        {
            id: ingestionId,
            owner_id: user.id,
            source_attachment_name: documentFile.name,
            storage_key: storageKey,
            extracted_data: extraction.data,
            normalized_data: normalized,
            created_document_id: null,
        },
        {
            issuer_name: normalized.issuer_name,
            due_date: normalized.due_date,
            gross_amount: normalized.gross_amount,
            currency: normalized.currency,
            charge_type: normalized.charge_type,
        },
        importMode === "OWN_EXPENSE" ? null : property.tenant_id
    );

    if (!draftResult.ok) {
        await admin
            .from("document_ingestions")
            .update({
                status: "FAILED",
                extracted_data: extraction.data,
                normalized_data: normalized,
                confidence: 0.7,
                error_message: draftResult.error,
                processed_at: new Date().toISOString(),
            })
            .eq("id", ingestionId)
            .eq("owner_id", user.id);
        revalidatePath("/owner/importok");
        return { ok: false, error: draftResult.error };
    }

    if (!fingerprintResult.duplicate) {
        await saveDocumentFingerprint(admin, {
            ownerId: user.id,
            sha256: fingerprintResult.sha256,
            issuerName: normalized.issuer_name,
            grossAmount: normalized.gross_amount,
            dueDate: normalized.due_date,
            documentId: draftResult.documentId,
        });
    }

    await admin
        .from("document_ingestions")
        .update({
            status: "DRAFTED",
            extracted_data: extraction.data,
            normalized_data: normalized,
            confidence: 0.82,
            created_charge_id: draftResult.chargeId,
            created_document_id: draftResult.documentId,
            processed_at: new Date().toISOString(),
        })
        .eq("id", ingestionId)
        .eq("owner_id", user.id);

    revalidatePath("/owner/importok");
    revalidatePath(`/owner/properties/${property.id}/charges`);
    revalidatePath("/owner/charges");
    revalidatePath("/owner/todo");
    revalidatePath("/owner/osszefoglalo");
    return {
        ok: true,
        needsReview: false,
        chargeId: draftResult.chargeId,
        ingestionId,
        nextHref: `/owner/importok/${ingestionId}?status=success&message=${encodeURIComponent("A számlából import piszkozat jött létre.")}`,
    };
}

export async function finalizeIngestionReview(ingestionId: string, formData: FormData) {
    const { supabase, user } = await requireRole("OWNER");
    const admin = createSupabaseAdminClient();

    const propertyId = String(formData.get("property_id") || "").trim();
    const issuerName = String(formData.get("issuer_name") || "").trim() || null;
    const dueDate = String(formData.get("due_date") || "").trim();
    const amount = Number(String(formData.get("gross_amount") || "").trim());
    const currency = String(formData.get("currency") || "HUF").trim().toUpperCase() || "HUF";
    const chargeType = String(formData.get("charge_type") || "OTHER").trim();
    const notes = String(formData.get("notes") || "").trim() || null;

    if (!propertyId || !dueDate || !Number.isFinite(amount) || amount <= 0) {
        return { ok: false, error: "Az ingatlan, az összeg és az esedékesség kötelező." };
    }

    const [{ data: property, error: propertyError }, { data: ingestion, error: ingestionError }] = await Promise.all([
        supabase
            .from("properties")
            .select("id,name,tenant_id")
            .eq("id", propertyId)
            .eq("owner_id", user.id)
            .single(),
        admin
            .from("document_ingestions")
            .select("id,owner_id,source_attachment_name,storage_key,extracted_data,normalized_data,created_document_id,created_charge_id")
            .eq("id", ingestionId)
            .eq("owner_id", user.id)
            .single(),
    ]);

    if (propertyError || !property) return { ok: false, error: "Az ingatlan nem található." };
    if (ingestionError || !ingestion) return { ok: false, error: "Az import nem található." };

    const ingestionRow = ingestion as IngestionRow & { created_charge_id?: string | null };
    const existingNormalized = (ingestionRow.normalized_data ?? {}) as Record<string, unknown>;
    const importMode = String(formData.get("import_mode") || existingNormalized.import_mode || "FORWARDED").trim().toUpperCase() as ImportMode;
    const normalizedImport = normalizeImportedChargeMode(importMode, chargeType);
    const effectiveImportMode = normalizedImport.importMode;
    const normalizedChargeType = normalizedImport.chargeType;
    const tenantId = effectiveImportMode === "OWN_EXPENSE" ? null : (property as PropertyRow).tenant_id;
    const normalizedInput = {
        issuer_name: issuerName,
        due_date: dueDate,
        gross_amount: amount,
        currency,
        charge_type: normalizedChargeType,
    };

    const draftResult = ingestionRow.created_charge_id
        ? await updateDraftFromNormalized(
            admin,
            user.id,
            ingestionRow.created_charge_id,
            ingestionRow.created_document_id,
            property as PropertyRow,
            ingestionRow,
            normalizedInput,
            tenantId
        )
        : await createDraftFromNormalized(
            supabase,
            user.id,
            property as PropertyRow,
            ingestionRow,
            normalizedInput,
            tenantId
        );

    if (!draftResult.ok) {
        return { ok: false, error: draftResult.error };
    }

    const finalExtraction = {
        issuer_name: issuerName,
        due_date: dueDate,
        gross_amount: amount,
        currency,
        charge_type: normalizedChargeType,
        property_id: property.id,
        property_name: property.name,
        document_text: typeof existingNormalized.document_text === "string" ? existingNormalized.document_text : "",
        import_mode: effectiveImportMode,
    };

    try {
        await learnSupplierCorrection({
            ownerId: user.id,
            text: typeof existingNormalized.document_text === "string" ? existingNormalized.document_text : "",
            raw: ingestion.extracted_data && typeof ingestion.extracted_data === "object"
                ? ingestion.extracted_data as Record<string, unknown>
                : null,
            final: {
                issuer_name: issuerName,
                due_date: dueDate,
                gross_amount: amount,
                currency,
                charge_type: normalizedChargeType,
                property_id: property.id,
            },
        });
    } catch (error) {
        console.warn("Could not learn from reviewed invoice extraction.", error);
    }

    await admin.from("extraction_reviews").insert({
        ingestion_id: ingestionId,
        reviewed_by: user.id,
        raw_extraction_json: ingestion.extracted_data ?? {},
        final_extraction_json: finalExtraction,
        notes,
    });

    await admin
        .from("document_ingestions")
        .update({
            status: "DRAFTED",
            normalized_data: finalExtraction,
            confidence: 0.95,
            created_charge_id: draftResult.chargeId,
            created_document_id: draftResult.documentId,
            error_message: null,
            processed_at: new Date().toISOString(),
        })
        .eq("id", ingestionId)
        .eq("owner_id", user.id);

    revalidatePath("/owner/importok");
    revalidatePath(`/owner/importok/${ingestionId}`);
    revalidatePath(`/owner/properties/${property.id}/charges`);
    revalidatePath("/owner/charges");
    revalidatePath("/owner/osszefoglalo");
    revalidatePath("/owner/todo");
    return { ok: true, chargeId: draftResult.chargeId, propertyId: property.id };
}

export async function rotateOwnerInboundMailbox() {
    const { user } = await requireRole("OWNER");

    try {
        await rotateInboundMailbox(user.id);
        revalidatePath("/owner/importok");
        return { ok: true };
    } catch (error) {
        const message = error instanceof Error ? error.message : "A bejövő e-mail-cím cseréje nem sikerült.";
        return { ok: false, error: message };
    }
}
