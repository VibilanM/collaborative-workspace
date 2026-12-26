import { useState } from "react";
import type { FormEvent } from "react";
import { login, signup, type AuthUser } from "../api/auth";

type AuthOverlayProps = {
    onAuthenticated: (token: string, user: AuthUser) => void;
};

export default function AuthOverlay({ onAuthenticated }: AuthOverlayProps) {
    const [mode, setMode] = useState<"login" | "signup">("login");
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(false);

    async function handleSubmit(e: FormEvent) {
        e.preventDefault();
        setError("");
        setLoading(true);
        try {
            const res =
                mode === "signup"
                    ? await signup(username, password)
                    : await login(username, password);
            onAuthenticated(res.token, res.user);
        } catch (err) {
            setError(err instanceof Error ? err.message : "Authentication failed");
        } finally {
            setLoading(false);
        }
    }

    return (
        <div
            style={{
                position: "fixed",
                inset: 0,
                zIndex: 100,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "rgba(0, 0, 0, 0.85)",
            }}
        >
            <form
                onSubmit={handleSubmit}
                style={{
                    width: "340px",
                    padding: "24px",
                    borderRadius: "12px",
                    background: "#16161a",
                    border: "1px solid #2b2b34",
                    color: "#f8fafc",
                    display: "flex",
                    flexDirection: "column",
                    gap: "12px",
                }}
            >
                <h2 style={{ margin: 0, fontSize: "18px" }}>
                    {mode === "login" ? "Sign in to Workspace" : "Create Account"}
                </h2>

                <input
                    type="text"
                    placeholder="Username (e.g. alice)"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    minLength={3}
                    style={{
                        padding: "10px",
                        borderRadius: "8px",
                        border: "1px solid #333",
                        background: "#0e0e11",
                        color: "#fff",
                    }}
                />

                <input
                    type="password"
                    placeholder="Password (min 6 chars)"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    minLength={6}
                    style={{
                        padding: "10px",
                        borderRadius: "8px",
                        border: "1px solid #333",
                        background: "#0e0e11",
                        color: "#fff",
                    }}
                />

                {error && (
                    <div style={{ color: "#f87171", fontSize: "13px" }}>{error}</div>
                )}

                <button
                    type="submit"
                    disabled={loading}
                    style={{
                        padding: "10px",
                        borderRadius: "8px",
                        border: "none",
                        background: "#6366f1",
                        color: "#fff",
                        cursor: "pointer",
                        fontWeight: 600,
                    }}
                >
                    {loading ? "Please wait..." : mode === "login" ? "Sign In" : "Sign Up"}
                </button>

                <button
                    type="button"
                    onClick={() => {
                        setMode((m) => (m === "login" ? "signup" : "login"));
                        setError("");
                    }}
                    style={{
                        background: "none",
                        border: "none",
                        color: "#94a3b8",
                        cursor: "pointer",
                        fontSize: "13px",
                    }}
                >
                    {mode === "login"
                        ? "Need an account? Sign up"
                        : "Already have an account? Sign in"}
                </button>
            </form>
        </div>
    );
}
