import { useState, useRef, useEffect } from "react";
import type { Tool, ConnectionStatus, DocumentRole } from "../types";
import {
  Lock,
  Unlock,
  Hand,
  MousePointer,
  Square,
  Diamond,
  Circle,
  MoveUpRight,
  Minus,
  Pencil,
  Type,
  Eraser,
  Menu,
  Download,
  Upload,
  Image,
  Trash2,
  ArrowLeft,
  Users,
} from "lucide-react";

interface ToolbarProps {
  tool: Tool;
  setTool: (tool: Tool) => void;
  isLocked: boolean;
  setIsLocked: (locked: boolean) => void;
  onClear: () => void;
  onExportImage: () => void;
  onExportJson: () => void;
  onImportJson: (file: File) => void;
  documentTitle?: string;
  myRole: DocumentRole;
  collaboratorCount: number;
  connectionStatus: ConnectionStatus;
  reconnectAttempt?: number;
  wsMessage?: string;
  currentUsername: string;
  onBackHome: () => void;
  onRenameDocument: (nextTitle: string) => Promise<void>;
  onOpenShare: () => void;
  onLogout: () => void;
}

export function Toolbar({
  tool,
  setTool,
  isLocked,
  setIsLocked,
  onClear,
  onExportImage,
  onExportJson,
  onImportJson,
  documentTitle,
  myRole,
  collaboratorCount,
  connectionStatus,
  reconnectAttempt = 0,
  wsMessage,
  currentUsername,
  onBackHome,
  onRenameDocument,
  onOpenShare,
  onLogout,
}: ToolbarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(documentTitle || "");
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const canEdit = myRole !== "viewer";
  const isOwner = myRole === "owner";

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    if (menuOpen) {
      window.addEventListener("pointerdown", handleClickOutside);
    }
    return () => window.removeEventListener("pointerdown", handleClickOutside);
  }, [menuOpen]);

  const allTools: { id: Tool; label: string; icon: typeof Square; shortcut: string }[] = [
    { id: "hand", label: "Hand (panning tool)", icon: Hand, shortcut: "H" },
    { id: "select", label: "Selection", icon: MousePointer, shortcut: "1" },
    { id: "rectangle", label: "Rectangle", icon: Square, shortcut: "2" },
    { id: "diamond", label: "Diamond", icon: Diamond, shortcut: "3" },
    { id: "circle", label: "Ellipse", icon: Circle, shortcut: "4" },
    { id: "arrow", label: "Arrow", icon: MoveUpRight, shortcut: "5" },
    { id: "line", label: "Line", icon: Minus, shortcut: "6" },
    { id: "draw", label: "Draw", icon: Pencil, shortcut: "7" },
    { id: "text", label: "Text", icon: Type, shortcut: "8" },
    { id: "eraser", label: "Eraser", icon: Eraser, shortcut: "0" },
  ];

  const visibleTools = canEdit
    ? allTools
    : allTools.filter((item) => item.id === "hand");

  async function saveTitleEdit() {
    const trimmed = draftTitle.trim();
    setEditingTitle(false);
    if (!trimmed || trimmed === documentTitle) return;
    await onRenameDocument(trimmed);
  }

  return (
    <>
      {/* Top Left Navigation, Menu, Document Title & Save Status */}
      <div className="top-left-panel" ref={menuRef}>
        <button
          type="button"
          className="menu-btn"
          onClick={onBackHome}
          title="Back to documents"
          aria-label="Back to documents"
        >
          <ArrowLeft size={18} />
        </button>

        <button
          type="button"
          className={`menu-btn ${menuOpen ? "active" : ""}`}
          onClick={() => setMenuOpen(!menuOpen)}
          title="Whiteboard menu"
          aria-label="Whiteboard menu"
        >
          <Menu size={20} />
        </button>

        <div className="workspace-doc-meta">
          {editingTitle && isOwner ? (
            <div className="inline-title-edit">
              <input
                type="text"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                maxLength={100}
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => void saveTitleEdit()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.currentTarget.blur();
                  } else if (e.key === "Escape") {
                    setEditingTitle(false);
                  }
                }}
              />
            </div>
          ) : isOwner ? (
            <button
              type="button"
              className="document-title-btn"
              onClick={() => {
                setDraftTitle(documentTitle || "Untitled Whiteboard");
                setEditingTitle(true);
              }}
              title="Click to rename document"
            >
              {documentTitle || "Untitled Whiteboard"}
            </button>
          ) : (
            <span className="document-title" title={documentTitle}>
              {documentTitle || "Untitled Whiteboard"}
            </span>
          )}

          <p
            className={`save-status ws-status-${connectionStatus}`}
            title={wsMessage || undefined}
          >
            {connectionStatus === "connecting" && "Connecting..."}
            {connectionStatus === "syncing" && "Syncing document..."}
            {connectionStatus === "connected" &&
              (canEdit ? "Connected · Synced" : "Connected · View only")}
            {connectionStatus === "reconnecting" &&
              `Reconnecting (attempt ${reconnectAttempt})...`}
            {connectionStatus === "disconnected" && "Disconnected"}
            {connectionStatus === "error" && "Connection error"}
          </p>
        </div>

        {menuOpen && (
          <div className="dropdown-menu">
            <div className="dropdown-section">
              {canEdit && (
                <label className="dropdown-item">
                  <Upload size={16} />
                  <span>Open JSON file</span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        onImportJson(file);
                        setMenuOpen(false);
                      }
                      e.target.value = "";
                    }}
                  />
                </label>
              )}

              <button
                type="button"
                className="dropdown-item"
                onClick={() => {
                  onExportJson();
                  setMenuOpen(false);
                }}
              >
                <Download size={16} />
                <span>Download whiteboard (.json)</span>
              </button>

              <button
                type="button"
                className="dropdown-item"
                onClick={() => {
                  onExportImage();
                  setMenuOpen(false);
                }}
              >
                <Image size={16} />
                <span>Export as PNG image</span>
              </button>
            </div>

            {canEdit && (
              <>
                <div className="dropdown-divider" />
                <div className="dropdown-section">
                  <button
                    type="button"
                    className="dropdown-item danger"
                    onClick={() => {
                      if (
                        confirm(
                          "Are you sure you want to clear the entire whiteboard?"
                        )
                      ) {
                        onClear();
                        setMenuOpen(false);
                      }
                    }}
                  >
                    <Trash2 size={16} />
                    <span>Clear canvas</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Floating Center Toolbar */}
      <nav className="toolbar-island" aria-label="Tool selection">
        {canEdit && (
          <>
            <button
              type="button"
              className={`tool-btn lock-btn ${isLocked ? "active" : ""}`}
              onClick={() => setIsLocked(!isLocked)}
              title={`Keep tool selected (${isLocked ? "locked" : "unlocked"})`}
            >
              {isLocked ? <Lock size={16} /> : <Unlock size={16} />}
            </button>
            <div className="toolbar-divider" />
          </>
        )}

        {visibleTools.map((item) => {
          const Icon = item.icon;
          const isActive = tool === item.id;
          return (
            <button
              type="button"
              key={item.id}
              className={`tool-btn ${isActive ? "active" : ""}`}
              onClick={() => setTool(item.id)}
              title={`${item.label} — ${item.shortcut}`}
            >
              <Icon size={18} />
              <span className="key-hint">{item.shortcut}</span>
            </button>
          );
        })}

        {!canEdit && <span className="viewer-pill">View only</span>}
      </nav>

      {/* Top Right Share, Role & Account Pill */}
      <div className="top-right-panel">
        <button
          type="button"
          className="share-trigger-btn"
          onClick={onOpenShare}
          title="Manage collaborators"
        >
          <Users size={15} />
          <span>Share</span>
          {collaboratorCount > 0 && (
            <span className="share-count-badge">{collaboratorCount}</span>
          )}
        </button>

        <span className={`doc-role-badge role-${myRole}`}>
          {myRole === "owner" ? "Owner" : myRole === "editor" ? "Editor" : "Viewer"}
        </span>

        <span className="user-switcher">
          <span>@{currentUsername}</span>
          <button
            type="button"
            className="mode-toggle-link"
            onClick={onLogout}
            title="Log out"
          >
            (logout)
          </button>
        </span>
      </div>
    </>
  );
}
