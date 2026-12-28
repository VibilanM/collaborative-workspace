import { useState, useEffect } from "react";
import type { FormEvent } from "react";
import {
  Plus,
  MoreVertical,
  Pencil,
  Trash2,
  LogOut,
  Users,
  FolderOpen,
} from "lucide-react";
import type { DocumentSummary } from "../types";
import type { AuthUser } from "../api/auth";
import {
  ApiError,
  listDocuments,
  createDocument,
  renameDocument,
  deleteDocument,
  acceptDocumentInvite,
  declineDocumentInvite,
} from "../api/documents";

type HomePageProps = {
  user: AuthUser;
  onOpenDocument: (documentId: string) => void;
  onLogout: () => void;
};

type FilterMode = "all" | "owned" | "shared";

export default function HomePage({
  user,
  onOpenDocument,
  onLogout,
}: HomePageProps) {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [filter, setFilter] = useState<FilterMode>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [menuDocId, setMenuDocId] = useState<string | null>(null);
  const [renamingDocId, setRenamingDocId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError("");
      try {
        const docs = await listDocuments();
        if (!active) return;
        setDocuments(docs);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          onLogout();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load documents");
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [onLogout]);

  useEffect(() => {
    function closeMenus() {
      setMenuDocId(null);
    }
    if (menuDocId) {
      window.addEventListener("pointerdown", closeMenus);
    }
    return () => window.removeEventListener("pointerdown", closeMenus);
  }, [menuDocId]);

  const getEffectiveRole = (doc: DocumentSummary) =>
    doc.myRole ?? (doc.ownerId === user.id ? "owner" : "editor");

  const ownedDocs = documents.filter((d) => getEffectiveRole(d) === "owner");
  const sharedDocs = documents.filter((d) => getEffectiveRole(d) !== "owner");

  const visibleDocs =
    filter === "owned"
      ? ownedDocs
      : filter === "shared"
      ? sharedDocs
      : documents;

  async function handleCreateSubmit(e: FormEvent) {
    e.preventDefault();
    const title = newTitle.trim() || "Untitled Whiteboard";
    setError("");
    try {
      const created = await createDocument(title);
      setNewTitle("");
      setCreating(false);
      onOpenDocument(created._id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create document");
    }
  }

  async function handleQuickNew() {
    setError("");
    try {
      const created = await createDocument("Untitled Whiteboard");
      onOpenDocument(created._id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create document");
    }
  }

  async function handleRenameSubmit(docId: string) {
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenamingDocId(null);
      return;
    }
    setBusyId(docId);
    setError("");
    try {
      const updated = await renameDocument(docId, trimmed);
      setDocuments((prev) =>
        prev.map((d) => (d._id === docId ? updated : d))
      );
      setRenamingDocId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to rename document");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(doc: DocumentSummary) {
    if (!confirm(`Delete "${doc.title}"? This cannot be undone.`)) return;
    setBusyId(doc._id);
    setError("");
    try {
      await deleteDocument(doc._id);
      setDocuments((prev) => prev.filter((d) => d._id !== doc._id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete document");
    } finally {
      setBusyId(null);
    }
  }

  async function handleAcceptInvite(docId: string) {
    setBusyId(docId);
    setError("");
    try {
      await acceptDocumentInvite(docId);
      onOpenDocument(docId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to accept invitation");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeclineInvite(docId: string) {
    setBusyId(docId);
    setError("");
    try {
      await declineDocumentInvite(docId);
      setDocuments((prev) => prev.filter((d) => d._id !== docId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to decline invitation");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="home-page">
      <header className="home-header">
        <div className="home-brand">
          <span className="auth-logo-dot" />
          <h1>My Whiteboards</h1>
        </div>

        <div className="home-filters" role="tablist" aria-label="Document filters">
          <button
            type="button"
            className={`home-filter-btn ${filter === "all" ? "active" : ""}`}
            onClick={() => setFilter("all")}
          >
            All ({documents.length})
          </button>
          <button
            type="button"
            className={`home-filter-btn ${filter === "owned" ? "active" : ""}`}
            onClick={() => setFilter("owned")}
          >
            Owned By Me ({ownedDocs.length})
          </button>
          <button
            type="button"
            className={`home-filter-btn ${filter === "shared" ? "active" : ""}`}
            onClick={() => setFilter("shared")}
          >
            Shared With Me ({sharedDocs.length})
          </button>
        </div>

        <div className="home-actions">
          <button
            type="button"
            className="home-new-btn"
            onClick={() => setCreating((prev) => !prev)}
          >
            <Plus size={16} />
            <span>New</span>
          </button>

          <span className="home-user-pill">@{user.username}</span>

          <button
            type="button"
            className="home-logout-btn"
            onClick={onLogout}
            title="Log out"
          >
            <LogOut size={15} />
            <span>Logout</span>
          </button>
        </div>
      </header>

      <main className="home-main">
        {error && <div className="home-error">{error}</div>}

        {creating && (
          <form className="home-create-bar" onSubmit={handleCreateSubmit}>
            <input
              type="text"
              placeholder="Board title (e.g. Architecture Diagram)"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              maxLength={100}
              autoFocus
            />
            <button type="submit" className="home-new-btn">
              Create & Open
            </button>
            <button
              type="button"
              className="home-cancel-btn"
              onClick={() => {
                setCreating(false);
                setNewTitle("");
              }}
            >
              Cancel
            </button>
          </form>
        )}

        {loading ? (
          <div className="home-empty">
            <p>Loading your whiteboards...</p>
          </div>
        ) : visibleDocs.length === 0 ? (
          <div className="home-empty">
            <FolderOpen size={42} strokeWidth={1.4} />
            <h2>
              {filter === "shared"
                ? "No shared boards yet"
                : documents.length === 0
                ? "No documents yet"
                : "No owned documents yet"}
            </h2>
            <p>
              {filter === "shared"
                ? "Boards shared with you by other users will appear here."
                : "Create your first collaborative whiteboard to start drawing."}
            </p>
            {filter !== "shared" && (
              <button
                type="button"
                className="home-new-btn large"
                onClick={() => void handleQuickNew()}
              >
                <Plus size={18} />
                <span>New Document</span>
              </button>
            )}
          </div>
        ) : (
          <div className="doc-grid">
            {visibleDocs.map((doc) => {
              const role = getEffectiveRole(doc);
              const isShared = role !== "owner";
              const isOwner = role === "owner";
              const isInvited = isShared && doc.myInviteStatus === "invited";
              const isRenaming = renamingDocId === doc._id;
              const collabCount =
                doc.collaboratorDetails?.length ?? doc.collaborators?.length ?? 0;
              const shapesCount =
                doc.shapesCount ?? doc.canvas?.shapes?.length ?? 0;
              const ownerLabel =
                doc.ownerUsername && doc.ownerUsername !== doc.ownerId
                  ? doc.ownerUsername
                  : "Owner";

              return (
                <div
                  key={doc._id}
                  className={`doc-card ${
                    isShared ? "doc-card-shared" : "doc-card-owned"
                  }`}
                  onClick={() => {
                    if (!isRenaming && !isInvited && busyId !== doc._id) {
                      onOpenDocument(doc._id);
                    }
                  }}
                >
                  <div className="doc-card-top">
                    <span
                      className={`doc-role-badge ${
                        isInvited ? "role-invited" : `role-${role}`
                      }`}
                    >
                      {isInvited
                        ? "Invited"
                        : role === "owner"
                        ? "Owner"
                        : role === "editor"
                        ? "Shared · Editor"
                        : "Shared · Viewer"}
                    </span>

                    <div
                      className="doc-menu-wrap"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="doc-more-btn"
                        aria-label={`Options for ${doc.title}`}
                        onClick={() =>
                          setMenuDocId((prev) =>
                            prev === doc._id ? null : doc._id
                          )
                        }
                      >
                        <MoreVertical size={16} />
                      </button>

                      {menuDocId === doc._id && (
                        <div className="doc-dropdown">
                          <button
                            type="button"
                            className="doc-dropdown-item"
                            disabled={!isOwner}
                            title={
                              isOwner
                                ? "Rename document"
                                : "Only the owner can rename this document"
                            }
                            onClick={() => {
                              setMenuDocId(null);
                              setRenamingDocId(doc._id);
                              setRenameValue(doc.title);
                            }}
                          >
                            <Pencil size={14} />
                            <span>
                              Rename {!isOwner ? "(Owner only)" : ""}
                            </span>
                          </button>

                          <button
                            type="button"
                            className="doc-dropdown-item danger"
                            disabled={!isOwner}
                            title={
                              isOwner
                                ? "Delete document"
                                : "Only the owner can delete this document"
                            }
                            onClick={() => {
                              setMenuDocId(null);
                              void handleDelete(doc);
                            }}
                          >
                            <Trash2 size={14} />
                            <span>
                              Delete {!isOwner ? "(Owner only)" : ""}
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {isRenaming ? (
                    <form
                      className="doc-rename-form"
                      onClick={(e) => e.stopPropagation()}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleRenameSubmit(doc._id);
                      }}
                    >
                      <input
                        type="text"
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        maxLength={100}
                        autoFocus
                      />
                      <div className="doc-rename-actions">
                        <button type="submit" className="doc-save-btn">
                          Save
                        </button>
                        <button
                          type="button"
                          className="doc-cancel-btn"
                          onClick={() => setRenamingDocId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <h3 className="doc-card-title">{doc.title}</h3>
                  )}

                  <div className="doc-card-meta">
                    <span>
                      {isInvited
                        ? `By @${ownerLabel} · ${role === "editor" ? "Editor" : "Viewer"}`
                        : isShared
                        ? `By @${ownerLabel}`
                        : `${shapesCount} ${
                            shapesCount === 1 ? "shape" : "shapes"
                          }`}
                    </span>
                    {collabCount > 0 && (
                      <span className="doc-collab-count">
                        <Users size={12} />
                        {collabCount}
                      </span>
                    )}
                    <span>
                      {doc.updatedAt
                        ? new Date(doc.updatedAt).toLocaleDateString()
                        : ""}
                    </span>
                  </div>

                  {isInvited && (
                    <div
                      className="doc-invite-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="doc-accept-btn"
                        disabled={busyId === doc._id}
                        onClick={() => void handleAcceptInvite(doc._id)}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        className="doc-decline-btn"
                        disabled={busyId === doc._id}
                        onClick={() => void handleDeclineInvite(doc._id)}
                      >
                        Decline
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
