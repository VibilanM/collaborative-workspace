import type { CanvasDocument, DocumentSummary } from "../types";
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

async function parseErrorMessage(response: Response, fallback: string): Promise<string> {
    try {
        const data = await response.json();
        if (data && typeof data.error === "string") {
            return data.error;
        }
    } catch {
        // Ignore parse failures
    }
    return `${fallback} (${response.status})`;
}

export async function listDocuments(): Promise<DocumentSummary[]> {
    const response = await fetch(
        `${getApiUrl()}/documents`,
        { headers: getHeaders() }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to list documents"),
            response.status
        );
    }

    return response.json();
}

export async function createDocument(title: string): Promise<DocumentSummary> {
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
            await parseErrorMessage(response, "Failed to create document"),
            response.status
        );
    }

    return response.json();
}

export async function fetchDocument(id: string): Promise<DocumentSummary> {
    const response = await fetch(
        `${getApiUrl()}/documents/${id}`,
        { headers: getHeaders() }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to load document"),
            response.status
        );
    }

    return response.json();
}

export async function renameDocument(id: string, title: string): Promise<DocumentSummary> {
    const response = await fetch(
        `${getApiUrl()}/documents/${id}`,
        {
            method: "PATCH",
            headers: getHeaders(),
            body: JSON.stringify({ title }),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to rename document"),
            response.status
        );
    }

    return response.json();
}

export async function deleteDocument(id: string): Promise<void> {
    const response = await fetch(
        `${getApiUrl()}/documents/${id}`,
        {
            method: "DELETE",
            headers: getHeaders(),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to delete document"),
            response.status
        );
    }
}

export async function addCollaborator(
    documentId: string,
    username: string,
    role: "editor" | "viewer"
): Promise<DocumentSummary> {
    const response = await fetch(
        `${getApiUrl()}/documents/${documentId}/collaborators`,
        {
            method: "POST",
            headers: getHeaders(),
            body: JSON.stringify({ username, role }),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to add collaborator"),
            response.status
        );
    }

    return response.json();
}

export async function updateCollaboratorRole(
    documentId: string,
    targetUserId: string,
    role: "editor" | "viewer"
): Promise<DocumentSummary> {
    const response = await fetch(
        `${getApiUrl()}/documents/${documentId}/collaborators/${targetUserId}`,
        {
            method: "PATCH",
            headers: getHeaders(),
            body: JSON.stringify({ role }),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to update role"),
            response.status
        );
    }

    return response.json();
}

export async function removeCollaborator(
    documentId: string,
    targetUserId: string
): Promise<DocumentSummary> {
    const response = await fetch(
        `${getApiUrl()}/documents/${documentId}/collaborators/${targetUserId}`,
        {
            method: "DELETE",
            headers: getHeaders(),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to remove collaborator"),
            response.status
        );
    }

    return response.json();
}

export async function acceptDocumentInvite(documentId: string): Promise<DocumentSummary> {
    const response = await fetch(
        `${getApiUrl()}/documents/${documentId}/collaborators/accept`,
        {
            method: "POST",
            headers: getHeaders(),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to accept invitation"),
            response.status
        );
    }

    return response.json();
}

export async function declineDocumentInvite(documentId: string): Promise<void> {
    const response = await fetch(
        `${getApiUrl()}/documents/${documentId}/collaborators/decline`,
        {
            method: "POST",
            headers: getHeaders(),
        }
    );

    if (!response.ok) {
        throw new ApiError(
            await parseErrorMessage(response, "Failed to decline invitation"),
            response.status
        );
    }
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
            await parseErrorMessage(response, "Failed to save canvas"),
            response.status
        );
    }

    return response.json();
}
