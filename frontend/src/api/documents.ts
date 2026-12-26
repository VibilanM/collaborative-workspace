import type { CanvasDocument } from "../types";
import { getApiUrl, getAuthToken } from "./auth";

export class ApiError extends Error {
    status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = "ApiError";
        this.status = status;
    }
}

function getHeaders() {
    const token = getAuthToken();
    return {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
