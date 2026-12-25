"use client";

import { useEffect, useState } from "react";
import { supabaseBrowser } from "@/lib/supabase/browser";
import LoadingOverlay from "@/components/LoadingOverlay";

function humanizeAuthError(message: string) {
    const normalized = message.trim().toLowerCase();

    if (
        normalized === "failed"
        || normalized.includes("invalid login credentials")
        || normalized.includes("invalid_credentials")
        || normalized.includes("email not found")
        || normalized.includes("invalid email or password")
    ) {
        return "Hibás e-mail-cím vagy jelszó.";
    }

    if (normalized.includes("email not confirmed")) {
        return "Az e-mail-cím még nincs megerősítve.";
    }

    if (normalized.includes("too many requests")) {
        return "Túl sok próbálkozás történt. Próbáld meg kicsit később.";
    }

    return message;
}

async function clearBrowserSession() {
    try {
        await supabaseBrowser.auth.signOut();
    } catch {
        // Ignore stale localhost auth cookies; a fresh sign-in should still proceed.
    }
}

export default function LoginPage() {
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [msg, setMsg] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [resetSending, setResetSending] = useState(false);
    const queryMessage = typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("message")
        : null;
    const displayMessage = msg ?? (queryMessage ? decodeURIComponent(queryMessage) : null);

    useEffect(() => {
        const run = async () => {
            if (!window.location.hash.includes("access_token")) return;
            const hash = new URLSearchParams(window.location.hash.slice(1));
            const accessToken = hash.get("access_token");
            const refreshToken = hash.get("refresh_token");
            const errorDescription = hash.get("error_description");

            if (errorDescription) {
                setMsg(decodeURIComponent(errorDescription));
                return;
            }

            if (!accessToken || !refreshToken) return;

            setLoading(true);
            await clearBrowserSession();
            const { error } = await supabaseBrowser.auth.setSession({
                access_token: accessToken,
                refresh_token: refreshToken,
            });
            setLoading(false);

            if (error) {
                setMsg(error.message);
                return;
            }

            window.history.replaceState({}, document.title, "/login");
            window.location.replace("/account");
        };

        run();
    }, []);

    async function onLogin(e: React.FormEvent) {
        e.preventDefault();
        setMsg(null);
        setLoading(true);

        const normalizedEmail = email.trim().toLowerCase();

        await clearBrowserSession();

        let { error } = await supabaseBrowser.auth.signInWithPassword({
            email: normalizedEmail,
            password,
        });

        if (error) {
            await clearBrowserSession();
            const retry = await supabaseBrowser.auth.signInWithPassword({
                email: normalizedEmail,
                password,
            });
            error = retry.error;
        }

        setLoading(false);
        if (error) setMsg(humanizeAuthError(error.message));
            else window.location.href = "/dashboard";
    }

    async function onResetPassword() {
        if (!email.trim()) {
            setMsg("Add meg az e-mail-címed a jelszó-visszaállításhoz.");
            return;
        }

        setMsg(null);
        setResetSending(true);
        const siteUrl = (process.env.NODE_ENV === "production"
            ? process.env.NEXT_PUBLIC_SITE_URL || "https://rent.indijan.app"
            : window.location.origin).replace(/\/$/, "");
        const redirectTo = `${siteUrl}/auth/recover?next=${encodeURIComponent("/account?status=success&message=Add+meg+az+új+jelszavad.")}`;
        const { error } = await supabaseBrowser.auth.resetPasswordForEmail(email.trim(), {
            redirectTo,
        });
        setResetSending(false);

        if (error) {
            setMsg(humanizeAuthError(error.message));
            return;
        }

        setMsg("Kiküldtem a jelszó-visszaállító e-mailt.");
    }

    return (
        <main className="auth-shell page-enter">
            <LoadingOverlay
                active={loading || resetSending}
                label={loading ? "Beléptetés..." : "E-mail küldése..."}
                sublabel={loading ? "A fiók ellenőrzése folyamatban van." : "A jelszó-visszaállító levél előkészítése folyamatban van."}
                compact
            />
            <div className="auth-frame">
                <section className="auth-hero">
                    <div className="eyebrow">Automate for freedom</div>
                    <h1>Kapd vissza a fókuszt a működéstől, ne a káosztól.</h1>
                    <p>
                        A tulajdonosi és bérlői felületet egy közös rendszerben hozzuk össze:
                        mi aktív, mi közeleg, mi lejárt és mi lett már rendezve.
                    </p>
                    <div className="kpi-grid" style={{ marginTop: 24 }}>
                        <div className="kpi-card" style={{ background: "rgba(255,255,255,0.08)", borderColor: "rgba(255,255,255,0.12)" }}>
                            <div className="kpi-label" style={{ color: "rgba(239,246,255,0.72)" }}>Tulajdonosi nézet</div>
                            <div className="kpi-value" style={{ color: "#eff6ff" }}>Díjak, ingatlanok, bérlők</div>
                        </div>
                        <div className="kpi-card" style={{ background: "rgba(255,255,255,0.08)", borderColor: "rgba(255,255,255,0.12)" }}>
                            <div className="kpi-label" style={{ color: "rgba(239,246,255,0.72)" }}>Bérlői nézet</div>
                            <div className="kpi-value" style={{ color: "#eff6ff" }}>Esedékesség, dokumentumok, állapotok</div>
                        </div>
                    </div>
                </section>

                <form
                    onSubmit={onLogin}
                    className="auth-card form-shell"
                >
                    <div>
                        <div className="eyebrow">Belépés</div>
                        <h1>Jelentkezz be</h1>
                        <p className="muted-note">A saját szerepköröd szerinti felületre irányítunk tovább.</p>
                    </div>

                    <div className="form-panel">
                        <div className="form-grid">
                            <label className="field-stack">
                                <span className="field-label">Email</span>
                                <input
                                    className="input"
                                    type="email"
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    required
                                />
                            </label>

                            <label className="field-stack">
                                <span className="field-label">Jelszó</span>
                                <input
                                    className="input"
                                    type="password"
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    required
                                />
                            </label>
                        </div>
                    </div>

                    <button
                        className="btn btn-primary w-full"
                        disabled={loading}
                        type="submit"
                    >
                        {loading ? "Beléptetés..." : "Belépés"}
                    </button>

                    <button
                        className="btn btn-secondary w-full"
                        disabled={resetSending || loading}
                        type="button"
                        onClick={onResetPassword}
                    >
                        {resetSending ? "Küldés..." : "Elfelejtett jelszó"}
                    </button>

                    {displayMessage ? <p className="text-sm text-red-600">{displayMessage}</p> : null}
                </form>
            </div>
        </main>
    );
}
