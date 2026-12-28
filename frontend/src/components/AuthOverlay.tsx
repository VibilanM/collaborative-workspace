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
        <div className="auth-page">
            <form className="auth-card" onSubmit={handleSubmit}>
                <div className="auth-brand">
                    <span className="auth-logo-dot" />
                    <span>Collaborative Whiteboard</span>
                </div>

                <h1>{mode === "login" ? "Welcome back" : "Create your account"}</h1>
                <p className="auth-subtitle">
                    {mode === "login"
                        ? "Sign in with your unique username to view and collaborate on boards."
                        : "Choose a unique username (3-30 characters, letters, numbers, ., _, -)."}
                </p>

                <label className="auth-field">
                    <span>Username</span>
                    <input
                        type="text"
                        placeholder="e.g. alice"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        required
                        minLength={3}
                        maxLength={30}
                        autoFocus
                    />
                </label>

                <label className="auth-field">
                    <span>Password</span>
                    <input
                        type="password"
                        placeholder="Minimum 6 characters"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        required
                        minLength={6}
                        maxLength={128}
                    />
                </label>

                {error && <div className="auth-error">{error}</div>}

                <button type="submit" className="auth-submit-btn" disabled={loading}>
                    {loading
                        ? "Please wait..."
                        : mode === "login"
                        ? "Sign In"
                        : "Create Account"}
                </button>

                <button
                    type="button"
                    className="auth-switch-btn"
                    onClick={() => {
                        setMode((m) => (m === "login" ? "signup" : "login"));
                        setError("");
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
