import type { CanvasDocument } from "../types";

const DEFAULT_API_URL = import.meta.env.VITE_API_URL || "http://localhost:8001";

function getApiUrl(): string {
    const params = new URLSearchParams(window.location.search);
    const port = params.get("apiPort") || params.get("wsPort");
    if (port) {
        return `http://localhost:${port}`;
    }
    return DEFAULT_API_URL;
}

export class ApiError extends Error {
    status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = "ApiError";
        this.status = status;
    }
}

export function getCurrentUserId(): string {
    return (
        new URLSearchParams(window.location.search).get("userId") ||
        "user-123"
    );
}

function getHeaders() {
    return {
        "Content-Type": "application/json",
        "x-user-id": getCurrentUserId(),
    };
}

export async function listDocuments() {
    const response = await fetch(
        `${getApiUrl()}/documents`,
        { headers: getHeaders() }
    );

    if (!response.ok) {
        throw new ApiError(
            `Failed to list documents: ${response.status}`,
            response.status
        );
    }

    return response.json();
}

export async function createDocument(title: string) {
    const response = await fetch(
        `${getApiUrl()}/documents`,
        {
            method: "POST",
            headers: getHeaders(),
            body: JSON.stringify({ title }),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            `Failed to create document: ${response.status}`,
            response.status
        );
    }

    return response.json();
}

export async function fetchDocument(id: string) {
    const response = await fetch(
        `${getApiUrl()}/documents/${id}`,
        { headers: getHeaders() }
    );

    if (!response.ok) {
        throw new ApiError(
            `Failed to load document: ${response.status}`,
            response.status
        );
    }

    return response.json();
}

export async function saveCanvas(
    id: string,
    canvas: CanvasDocument
) {
    const response = await fetch(
        `${getApiUrl()}/documents/${id}/canvas`,
        {
            method: "PATCH",
            headers: getHeaders(),
            body: JSON.stringify(canvas),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            `Failed to save canvas: ${response.status}`,
            response.status
        );
    }

    return response.json();
}
