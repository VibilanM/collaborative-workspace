import { useState } from "react";
import type { FormEvent } from "react";
import { X, UserPlus, Trash2 } from "lucide-react";
import type { DocumentSummary } from "../types";
import type { AuthUser } from "../api/auth";
import {
  addCollaborator,
  updateCollaboratorRole,
  removeCollaborator,
} from "../api/documents";

type ShareModalProps = {
  document: DocumentSummary;
  currentUser: AuthUser;
  onClose: () => void;
  onDocumentUpdated: (updated: DocumentSummary) => void;
};

export default function ShareModal({
  document,
  currentUser,
  onClose,
  onDocumentUpdated,
}: ShareModalProps) {
  const [username, setUsername] = useState("");
  const [role, setRole] = useState<"editor" | "viewer">("editor");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const isOwner = (document.myRole ?? "owner") === "owner";
  const collaboratorDetails = document.collaboratorDetails ?? [];
  const ownerDisplay =
    document.ownerUsername && document.ownerUsername !== document.ownerId
      ? document.ownerUsername
      : document.ownerId === currentUser.id
      ? currentUser.username
      : document.ownerId;

  async function handleInvite(e: FormEvent) {
    e.preventDefault();
    const trimmed = username.trim();
    if (!trimmed) return;

    setSubmitting(true);
    setError("");
    try {
      const updated = await addCollaborator(document._id, trimmed, role);
      onDocumentUpdated(updated);
      setUsername("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add collaborator");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRoleChange(targetUserId: string, nextRole: "editor" | "viewer") {
    setError("");
    try {
      const updated = await updateCollaboratorRole(document._id, targetUserId, nextRole);
      onDocumentUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update role");
    }
  }

  async function handleRemove(targetUserId: string) {
    setError("");
    try {
      const updated = await removeCollaborator(document._id, targetUserId);
      onDocumentUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove collaborator");
    }
  }

  return (
    <div
      className="modal-backdrop"
      onPointerDown={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Share document"
    >
      <div className="share-modal" onPointerDown={(e) => e.stopPropagation()}>
        <div className="share-modal-header">
          <div>
            <h2>Share "{document.title}"</h2>
            <p className="share-subtitle">
              {isOwner
                ? "Invite collaborators by username. Newly added users appear as Invited until they accept."
                : "Only the document owner can add or change collaborator permissions."}
            </p>
          </div>
          <button
            type="button"
            className="share-close-btn"
            onClick={onClose}
            aria-label="Close share dialog"
          >
            <X size={18} />
          </button>
        </div>

        {isOwner && (
          <form className="share-invite-form" onSubmit={handleInvite}>
            <input
              type="text"
              placeholder="Collaborator username (e.g. bob)"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoFocus
            />
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as "editor" | "viewer")}
              aria-label="Collaborator role"
            >
              <option value="editor">Editor</option>
              <option value="viewer">Viewer</option>
            </select>
            <button type="submit" disabled={submitting}>
              <UserPlus size={15} />
              <span>{submitting ? "Inviting..." : "Invite"}</span>
            </button>
          </form>
        )}

        {error && <div className="auth-error">{error}</div>}

        <div className="share-members-list">
          <div className="share-member-row">
            <div>
              <strong>@{ownerDisplay}</strong>
            </div>
            <span className="doc-role-badge role-owner">Owner</span>
          </div>

          {collaboratorDetails.length === 0 ? (
            <p className="share-empty">No collaborators yet.</p>
          ) : (
            collaboratorDetails.map((collab) => {
              const isInvited = collab.status === "invited";
              return (
                <div key={collab.userId} className="share-member-row">
                  <div className="share-member-identity">
                    <span>@{collab.username || collab.userId}</span>
                    {isInvited && (
                      <span className="doc-role-badge role-invited">
                        Invited
                      </span>
                    )}
                  </div>

                  <div className="share-member-controls">
                    {isOwner ? (
                      <>
                        <select
                          value={collab.role}
                          onChange={(e) =>
                            void handleRoleChange(
                              collab.userId,
                              e.target.value as "editor" | "viewer"
                            )
                          }
                          aria-label={`Role for ${collab.username}`}
                        >
                          <option value="editor">Editor</option>
                          <option value="viewer">Viewer</option>
                        </select>
                        <button
                          type="button"
                          className="share-remove-btn"
                          title={`Remove @${collab.username}`}
                          onClick={() => void handleRemove(collab.userId)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    ) : (
                      !isInvited && (
                        <span className={`doc-role-badge role-${collab.role}`}>
                          {collab.role === "editor" ? "Editor" : "Viewer"}
                        </span>
                      )
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
