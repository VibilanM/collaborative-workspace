export type AuthUser = {
    id: string;
    username: string;
};

export type AuthResponse = {
    token: string;
    user: AuthUser;
};

const TOKEN_KEY = "ws_auth_token";
const USER_KEY = "ws_auth_user";

export function getApiUrl(): string {
    const params = new URLSearchParams(window.location.search);
    const apiUrl = params.get("apiUrl");
    if (apiUrl) {
        return apiUrl;
    }
    const port = params.get("apiPort") || params.get("wsPort");
    if (port) {
        return `http://localhost:${port}`;
    }
    return import.meta.env.VITE_API_URL || "http://localhost:8001";
}

export function getAuthToken(): string | null {
    return sessionStorage.getItem(TOKEN_KEY);
}

export function getStoredUser(): AuthUser | null {
    const raw = sessionStorage.getItem(USER_KEY);
    if (!raw) return null;
    try {
        return JSON.parse(raw) as AuthUser;
    } catch {
        return null;
    }
}

export function saveAuthSession(data: AuthResponse) {
    sessionStorage.setItem(TOKEN_KEY, data.token);
    sessionStorage.setItem(USER_KEY, JSON.stringify(data.user));
}

export function clearAuthSession() {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
}

async function authRequest(
    path: string,
    username: string,
    password: string
): Promise<AuthResponse> {
    const response = await fetch(`${getApiUrl()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(data.error || `Authentication failed (${response.status})`);
    }

    saveAuthSession(data as AuthResponse);
    return data as AuthResponse;
}

export function signup(username: string, password: string) {
    return authRequest("/auth/signup", username, password);
}

export function login(username: string, password: string) {
    return authRequest("/auth/login", username, password);
}
