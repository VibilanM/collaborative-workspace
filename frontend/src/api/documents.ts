import type { CanvasDocument } from "../types";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8001";

const headers = {
    "Content-Type": "application/json",
    "x-user-id": "user-123",
};

export async function listDocuments() {
    const response = await fetch(
        `${API_URL}/documents`,
        { headers }
    );

    if (!response.ok) {
        throw new Error(`Failed to list documents: ${response.status}`);
    }

    return response.json();
}

export async function createDocument(title: string) {
    const response = await fetch(
        `${API_URL}/documents`,
        {
            method: "POST",
            headers,
            body: JSON.stringify({ title }),
        }
    );

    if (!response.ok) {
        throw new Error(`Failed to create document: ${response.status}`);
    }

    return response.json();
}

export async function fetchDocument(id: string) {
    const response = await fetch(
        `${API_URL}/documents/${id}`,
        { headers }
    );

    if (!response.ok) {
        throw new Error(`Failed to load document: ${response.status}`);
    }

    return response.json();
}

export async function saveCanvas(
    id: string,
    canvas: CanvasDocument
) {
    const response = await fetch(
        `${API_URL}/documents/${id}/canvas`,
        {
            method: "PATCH",
            headers,
            body: JSON.stringify(canvas),
        }
    );

    if (!response.ok) {
        throw new Error(`Failed to save canvas: ${response.status}`);
    }

    return response.json();
}