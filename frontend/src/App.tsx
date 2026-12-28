import { useState, useRef, useEffect, useCallback } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type {
  Shape,
  Tool,
  CanvasDocument,
  ResizeHandle,
  FillStyle,
  StrokeStyle,
  ElementOperation,
  ServerMessage,
  ConnectionStatus,
  CursorPosition,
  DocumentRole,
  DocumentSummary,
  OnlineUser,
} from "./types";
import {
  createId,
  createSeed,
  getShapeBounds,
  isPointInShape,
  getHandleAtPoint,
  moveShape,
  resizeShape,
  isValidDocument,
  normalizeShape,
  normalizeShapes,
} from "./utils/math";
import { renderCanvas } from "./utils/renderer";
import {
  ApiError,
  fetchDocument,
  renameDocument,
  acceptDocumentInvite,
  declineDocumentInvite,
} from "./api/documents";
import {
  getAuthToken,
  getStoredUser,
  clearAuthSession,
  type AuthUser,
} from "./api/auth";
import { createSocket } from "./api/websocket";
import AuthOverlay from "./components/AuthOverlay";
import HomePage from "./components/HomePage";
import ShareModal from "./components/ShareModal";
import { Toolbar } from "./components/Toolbar";
import { PropertiesPanel } from "./components/PropertiesPanel";
import { BottomControls } from "./components/BottomControls";
import OnlineUsers from "./components/OnlineUsers";
import RemoteCursors from "./components/RemoteCursors";
import "./App.css";

export default function App() {
  const [authToken, setAuthToken] = useState<string | null>(() =>
    getAuthToken()
  );
  const [authUser, setAuthUser] = useState<AuthUser | null>(() =>
    getStoredUser()
  );
  const [documentId, setDocumentId] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get("documentId")
  );

  const [activeDocument, setActiveDocument] = useState<DocumentSummary | null>(null);
  const [pendingInvite, setPendingInvite] = useState<DocumentSummary | null>(null);
  const [documentTitle, setDocumentTitle] = useState("");
  const [myRole, setMyRole] = useState<DocumentRole>("editor");
  const [shareOpen, setShareOpen] = useState(false);
  const [wsMessage, setWsMessage] = useState("");

  const socketRef = useRef<WebSocket | null>(null);
  const seenOperations = useRef(new Set<string>());
  const docVersionRef = useRef<number>(0);
  const isRecoveringRef = useRef(false);
  const documentIdRef = useRef<string | null>(documentId);
  useEffect(() => {
    documentIdRef.current = documentId;
  }, [documentId]);
  const reconnectTimerRef = useRef<number | null>(null);
  const lastCursorSentAtRef = useRef(0);
  const pendingCursorRef = useRef<{ x: number; y: number } | null>(null);
  const cursorThrottleTimerRef = useRef<number | null>(null);

  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [connectTrigger, setConnectTrigger] = useState(0);
  const [roomJoined, setRoomJoined] = useState(false);
  const [onlineUsers, setOnlineUsers] = useState<OnlineUser[]>([]);
  const [remoteCursors, setRemoteCursors] = useState<
    Record<string, CursorPosition>
  >({});
  const isConnected = connectionStatus === "connected" && roomJoined;
  const canEdit = isConnected && myRole !== "viewer";

  // Whiteboard Canvas State
  const [shapes, setShapes] = useState<Shape[]>([]);
  const shapesRef = useRef<Shape[]>(shapes);
  useEffect(() => {
    shapesRef.current = shapes;
  }, [shapes]);

  const [tool, setTool] = useState<Tool>("select");
  const [isLocked, setIsLocked] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Viewport camera (Pan & Zoom)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [zoom, setZoom] = useState<number>(1);
  const [canvasBg, setCanvasBg] = useState<string>("#000000");

  // History for Undo / Redo
  const [history, setHistory] = useState<Shape[][]>([[]]);
  const [historyIndex, setHistoryIndex] = useState<number>(0);

  // Default drawing properties (Excalidraw deep dark styling)
  const [currentStyles, setCurrentStyles] = useState({
    strokeColor: "#f8fafc",
    backgroundColor: "transparent",
    fillStyle: "hachure" as FillStyle,
    strokeWidth: 2,
    strokeStyle: "solid" as StrokeStyle,
    roughness: 1,
    opacity: 100,
    fontSize: 22,
  });

  // In-line text editing
  const [editingText, setEditingText] = useState<{
    id: string;
    x: number;
    y: number;
    text: string;
    fontSize: number;
    isNew: boolean;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isInitialMountRef = useRef(false);

  // Refs for canvas and gestures
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const draftShapeRef = useRef<Shape | null>(null);
  const isDraggingRef = useRef(false);
  const dragStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const initialShapeStateRef = useRef<Shape | null>(null);
  const resizeHandleRef = useRef<ResizeHandle | null>(null);
  const isPanningRef = useRef(false);
  const [isSpacePressed, setIsSpacePressed] = useState(false);
  const [hoveredShapeId, setHoveredShapeId] = useState<string | null>(null);

  // Push state to undo/redo history
  const pushHistory = useCallback(
    (newShapes: Shape[]) => {
      setHistory((prev) => {
        const next = prev.slice(0, historyIndex + 1);
        next.push(newShapes);
        return next;
      });
      setHistoryIndex((prev) => prev + 1);
    },
    [historyIndex]
  );

  const sendOperation = useCallback(
    (operation: Omit<ElementOperation, "operationId">) => {
      const socket = socketRef.current;

      if (!socket || socket.readyState !== WebSocket.OPEN) {
        console.error("Cannot send operation: WebSocket disconnected");
        return;
      }

      const message: ElementOperation = {
        ...operation,
        operationId: crypto.randomUUID(),
        baseVersion: docVersionRef.current,
      };

      socket.send(JSON.stringify(message));
    },
    []
  );

  const syncShapesDiff = useCallback(
    (prevShapes: Shape[], nextShapes: Shape[]) => {
      const prevMap = new Map(prevShapes.map((s) => [s.id, s]));
      const nextMap = new Map(nextShapes.map((s) => [s.id, s]));

      for (const prev of prevShapes) {
        if (!nextMap.has(prev.id)) {
          sendOperation({
            type: "element.deleted",
            payload: { elementId: prev.id },
          });
        }
      }

      for (const next of nextShapes) {
        const prev = prevMap.get(next.id);
        if (!prev) {
          sendOperation({
            type: "element.created",
            payload: { element: next },
          });
        } else if (JSON.stringify(prev) !== JSON.stringify(next)) {
          sendOperation({
            type: "element.updated",
            payload: { element: next },
          });
        }
      }
    },
    [sendOperation]
  );

  const canUndo = historyIndex > 0;
  const canRedo = historyIndex < history.length - 1;

  const handleUndo = useCallback(() => {
    if (canUndo && canEdit) {
      const targetIndex = historyIndex - 1;
      const targetShapes = history[targetIndex];
      syncShapesDiff(shapesRef.current, targetShapes);
      setHistoryIndex(targetIndex);
      setShapes(targetShapes);
      setSelectedId(null);
    }
  }, [canUndo, canEdit, historyIndex, history, syncShapesDiff]);

  const handleRedo = useCallback(() => {
    if (canRedo && canEdit) {
      const targetIndex = historyIndex + 1;
      const targetShapes = history[targetIndex];
      syncShapesDiff(shapesRef.current, targetShapes);
      setHistoryIndex(targetIndex);
      setShapes(targetShapes);
      setSelectedId(null);
    }
  }, [canRedo, canEdit, historyIndex, history, syncShapesDiff]);

  // Convert viewport screen coordinates to canvas space coordinates
  const screenToCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      const screenX = clientX - rect.left;
      const screenY = clientY - rect.top;
      return {
        x: (screenX - pan.x) / zoom,
        y: (screenY - pan.y) / zoom,
      };
    },
    [pan, zoom]
  );

  // Main canvas render call
  const triggerRender = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    renderCanvas(canvas, {
      shapes,
      selectedShapeId: selectedId,
      draftShape: draftShapeRef.current,
      editingShapeId: editingText?.id,
      pan,
      zoom,
      backgroundColor: canvasBg,
    });
  }, [shapes, selectedId, editingText?.id, pan, zoom, canvasBg]);

  // Resize canvas to match window
  useEffect(() => {
    function handleResize() {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const width = window.innerWidth;
      const height = window.innerHeight;

      canvas.width = width * dpr;
      canvas.height = height * dpr;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;

      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.scale(dpr, dpr);
      }
      triggerRender();
    }

    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [triggerRender, documentId]);

  useEffect(() => {
    triggerRender();
  }, [triggerRender]);

  // Re-render canvas when web fonts finish loading in browser
  useEffect(() => {
    if (document.fonts) {
      document.fonts.ready.then(() => {
        triggerRender();
      });
    }
  }, [triggerRender]);

  const recoverFromSnapshot = useCallback(async () => {
    const activeDocId = documentIdRef.current;
    if (!activeDocId || isRecoveringRef.current) return;

    isRecoveringRef.current = true;
    setConnectionStatus("syncing");
    setWsMessage("Version gap detected. Recovering latest snapshot...");

    try {
      const latestDoc = await fetchDocument(activeDocId);
      if (documentIdRef.current !== activeDocId) return;

      const recoveredShapes = normalizeShapes(latestDoc.canvas?.shapes ?? []);
      const recoveredVersion = latestDoc.version ?? 0;

      docVersionRef.current = recoveredVersion;
      seenOperations.current.clear();
      setShapes(recoveredShapes);
      setHistory([recoveredShapes]);
      setHistoryIndex(0);
      setSelectedId(null);
      setConnectionStatus("connected");
      setWsMessage("");

      console.info(
        JSON.stringify({
          outcome: "snapshot_recovered",
          documentId: activeDocId,
          recoveredVersion,
          shapesCount: recoveredShapes.length,
        })
      );
    } catch (error) {
      console.error("Snapshot recovery failed:", error);
      setWsMessage("Failed to recover snapshot. Retrying...");
    } finally {
      isRecoveringRef.current = false;
    }
  }, []);

  const handleOpenDocument = useCallback((nextDocId: string) => {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set("documentId", nextDocId);
    window.history.replaceState(null, "", nextUrl.toString());

    setActiveDocument(null);
    setPendingInvite(null);
    setDocumentTitle("");
    setMyRole("editor");
    setShareOpen(false);
    setShapes([]);
    setSelectedId(null);
    setOnlineUsers([]);
    setRemoteCursors({});
    setRoomJoined(false);
    setReconnectAttempt(0);
    setConnectionStatus("connecting");
    setWsMessage("");
    setDocumentId(nextDocId);
  }, []);

  const handleBackHome = useCallback(() => {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete("documentId");
    window.history.replaceState(null, "", nextUrl.toString());

    socketRef.current?.close(1000, "Returned home");
    socketRef.current = null;
    setDocumentId(null);
    setActiveDocument(null);
    setPendingInvite(null);
    setDocumentTitle("");
    setShareOpen(false);
    setShapes([]);
    setSelectedId(null);
    setOnlineUsers([]);
    setRemoteCursors({});
    setRoomJoined(false);
    setWsMessage("");
  }, []);

  // 5. Handle incoming WebSocket messages
  const handleServerMessage = useCallback((message: ServerMessage) => {
    switch (message.type) {
      case "room.joined": {
        const loadedShapes = normalizeShapes(message.payload.canvas.shapes ?? []);
        docVersionRef.current = message.payload.version ?? 0;
        if (message.payload.title) {
          setDocumentTitle(message.payload.title);
        }
        if (message.payload.myRole) {
          setMyRole(message.payload.myRole);
          if (message.payload.myRole === "viewer") {
            setTool("hand");
          }
        }
        setShapes(loadedShapes);
        setOnlineUsers(message.payload.onlineUsers ?? []);
        setRemoteCursors({});
        setRoomJoined(true);
        setHistory([loadedShapes]);
        setHistoryIndex(0);
        setSelectedId(null);
        seenOperations.current.clear();
        setWsMessage("");
        return;
      }

      case "sync.snapshot": {
        const recoveredShapes = normalizeShapes(message.payload.canvas.shapes ?? []);
        docVersionRef.current = message.payload.version ?? 0;
        setShapes(recoveredShapes);
        setHistory([recoveredShapes]);
        setHistoryIndex(0);
        setSelectedId(null);
        seenOperations.current.clear();
        setConnectionStatus("connected");
        setWsMessage("");
        return;
      }

      case "document.renamed": {
        setDocumentTitle(message.payload.title);
        setActiveDocument((prev) =>
          prev && prev._id === message.payload.documentId
            ? { ...prev, title: message.payload.title }
            : prev
        );
        return;
      }

      case "role.updated": {
        setMyRole(message.payload.role);
        if (message.payload.role === "viewer") {
          setTool("hand");
          setSelectedId(null);
          setEditingText(null);
        }
        setActiveDocument((prev) =>
          prev && prev._id === message.payload.documentId
            ? { ...prev, myRole: message.payload.role }
            : prev
        );
        return;
      }

      case "access.revoked": {
        alert(message.payload.message || "Your access to this document was removed.");
        handleBackHome();
        return;
      }

      case "collaborators.updated": {
        const activeId = documentIdRef.current;
        if (activeId && activeId === message.payload.documentId) {
          void fetchDocument(activeId)
            .then((fresh) => {
              if (documentIdRef.current === activeId) {
                setActiveDocument(fresh);
                setDocumentTitle(fresh.title);
              }
            })
            .catch(() => {});
        }
        return;
      }

      case "user.joined": {
        const joinedUser: OnlineUser = {
          userId: message.payload.userId,
          username: message.payload.username || message.payload.userId,
        };
        setOnlineUsers((currentUsers) => {
          if (currentUsers.some((u) => u.userId === joinedUser.userId)) {
            return currentUsers;
          }
          return [...currentUsers, joinedUser];
        });
        return;
      }

      case "user.left": {
        setOnlineUsers((currentUsers) =>
          currentUsers.filter((u) => u.userId !== message.payload.userId)
        );
        setRemoteCursors((prev) => {
          if (!(message.payload.userId in prev)) return prev;
          const next = { ...prev };
          delete next[message.payload.userId];
          return next;
        });
        return;
      }

      case "cursor.moved": {
        const { userId, username, x, y } = message.payload;
        setRemoteCursors((prev) => ({
          ...prev,
          [userId]: {
            userId,
            username: username || userId,
            x,
            y,
            lastUpdated: Date.now(),
          },
        }));
        return;
      }

      case "operation.ack": {
        const ackVersion = message.payload.version;
        if (typeof ackVersion === "number") {
          if (ackVersion > docVersionRef.current + 1) {
            console.warn(
              JSON.stringify({
                outcome: "gap_detected",
                source: "operation.ack",
                expectedVersion: docVersionRef.current + 1,
                receivedVersion: ackVersion,
                operationId: message.payload.operationId,
              })
            );
            void recoverFromSnapshot();
            return;
          }
          if (ackVersion > docVersionRef.current) {
            docVersionRef.current = ackVersion;
          }
        }
        return;
      }

      case "element.created":
      case "element.updated":
      case "element.deleted": {
        const opVersion = message.version;

        if (
          seenOperations.current.has(message.operationId) ||
          (typeof opVersion === "number" && opVersion <= docVersionRef.current)
        ) {
          console.info(
            JSON.stringify({
              outcome: "duplicate",
              operationId: message.operationId,
              version: opVersion,
              currentVersion: docVersionRef.current,
            })
          );
          return;
        }

        if (
          typeof opVersion === "number" &&
          opVersion > docVersionRef.current + 1
        ) {
          console.warn(
            JSON.stringify({
              outcome: "gap_detected",
              expectedVersion: docVersionRef.current + 1,
              receivedVersion: opVersion,
              operationId: message.operationId,
            })
          );
          void recoverFromSnapshot();
          return;
        }

        seenOperations.current.add(message.operationId);
        if (typeof opVersion === "number") {
          docVersionRef.current = opVersion;
        }

        if (message.type === "element.created") {
          const { element } = message.payload as { element: Shape };
          const normalized = normalizeShape(element);

          setShapes((previous) => {
            if (previous.some((shape) => shape.id === normalized.id)) {
              return previous;
            }
            return [...previous, normalized];
          });
        }

        if (message.type === "element.updated") {
          const { element } = message.payload as { element: Shape };
          const normalized = normalizeShape(element);

          setShapes((previous) =>
            previous.map((shape) =>
              shape.id === normalized.id ? normalized : shape
            )
          );
        }

        if (message.type === "element.deleted") {
          const { elementId } = message.payload as { elementId: string };

          setShapes((previous) =>
            previous.filter((shape) => shape.id !== elementId)
          );

          setSelectedId((previous) =>
            previous === elementId ? null : previous
          );
        }

        return;
      }

      case "error": {
        console.error("Server rejected operation:", message.payload.message);
        setWsMessage(message.payload.message);
        const lower = message.payload.message.toLowerCase();
        if (
          lower.includes("conflict") ||
          lower.includes("stale") ||
          lower.includes("does not exist")
        ) {
          void recoverFromSnapshot();
        }
        return;
      }
    }
  }, [recoverFromSnapshot, handleBackHome]);

  const handleLogout = useCallback(() => {
    clearAuthSession();
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete("documentId");
    window.history.replaceState(null, "", nextUrl.toString());

    socketRef.current?.close();
    socketRef.current = null;
    setAuthToken(null);
    setAuthUser(null);
    setDocumentId(null);
    setActiveDocument(null);
    setDocumentTitle("");
    setShareOpen(false);
    setShapes([]);
    setSelectedId(null);
    setOnlineUsers([]);
    setRemoteCursors({});
    setRoomJoined(false);
    setWsMessage("");
  }, []);

  // Reconnect with exponential backoff + resync latest persisted document state + rejoin room
  useEffect(() => {
    if (!authToken || !documentId) return;
    const activeDocId = documentId;
    const activeToken = authToken;

    let isEffectActive = true;
    let attempt = 0;

    async function syncAndConnect() {
      if (!isEffectActive) return;

      queueMicrotask(() => {
        if (!isEffectActive) return;
        setConnectionStatus(attempt === 0 ? "connecting" : "reconnecting");
      });

      // Fetch latest persisted document state before joining the WS room
      try {
        const latestDoc = await fetchDocument(activeDocId);
        if (!isEffectActive) return;

        if (latestDoc.myInviteStatus === "invited") {
          setPendingInvite(latestDoc);
          setConnectionStatus("disconnected");
          return;
        }

        setPendingInvite(null);
        setActiveDocument(latestDoc);
        setDocumentTitle(latestDoc.title || "Untitled Whiteboard");
        setMyRole(latestDoc.myRole ?? "editor");
        if (latestDoc.myRole === "viewer") {
          setTool("hand");
        }
        docVersionRef.current = latestDoc.version ?? 0;
        const persistedShapes = normalizeShapes(latestDoc.canvas?.shapes ?? []);
        setShapes(persistedShapes);
        setHistory([persistedShapes]);
        setHistoryIndex(0);
      } catch (error) {
        if (!isEffectActive) return;

        if (error instanceof ApiError && error.status === 401) {
          handleLogout();
          return;
        }

        if (
          error instanceof ApiError &&
          (error.status === 400 || error.status === 404)
        ) {
          setConnectionStatus("error");
          setRoomJoined(false);
          setDocumentTitle("");
          setShapes([]);
          setOnlineUsers([]);
          setRemoteCursors({});
          setWsMessage("Document not found or inaccessible.");
          return;
        }

        attempt += 1;
        setReconnectAttempt(attempt);
        setConnectionStatus("reconnecting");
        setRoomJoined(false);
        setWsMessage("Connection lost. Reconnecting...");

        const delay = Math.min(1000 * 2 ** (attempt - 1), 30_000) + Math.random() * 500;
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          void syncAndConnect();
        }, delay);
        return;
      }

      const socket = createSocket(activeDocId, activeToken);
      socketRef.current = socket;

      socket.onopen = () => {
        if (!isEffectActive) return;
        setConnectionStatus("syncing");
        setWsMessage("");
      };

      socket.onmessage = (event) => {
        if (!isEffectActive) return;
        try {
          const message: ServerMessage = JSON.parse(event.data);
          if (message.type === "room.joined") {
            attempt = 0;
            setReconnectAttempt(0);
            setConnectionStatus("connected");
          }
          handleServerMessage(message);
        } catch (error) {
          console.error("Invalid server message:", error);
        }
      };

      socket.onclose = (event) => {
        if (!isEffectActive) return;

        if (socketRef.current === socket) {
          socketRef.current = null;
        }

        setRoomJoined(false);
        setOnlineUsers([]);
        setRemoteCursors({});

        if (event.code === 1008) {
          handleLogout();
          setConnectionStatus("error");
          setWsMessage("Session expired. Please sign in again.");
          return;
        }

        attempt += 1;
        setReconnectAttempt(attempt);
        setConnectionStatus("reconnecting");
        setWsMessage("Disconnected. Attempting to reconnect...");

        const delay = Math.min(1000 * 2 ** (attempt - 1), 30_000) + Math.random() * 500;
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          void syncAndConnect();
        }, delay);
      };

      socket.onerror = () => {
        if (!isEffectActive) return;
        setWsMessage("Connection lost. Attempting to reconnect...");
      };
    }

    void syncAndConnect();

    return () => {
      isEffectActive = false;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (cursorThrottleTimerRef.current !== null) {
        window.clearTimeout(cursorThrottleTimerRef.current);
        cursorThrottleTimerRef.current = null;
      }
      if (socketRef.current) {
        socketRef.current.close(1000, "Effect cleanup");
        socketRef.current = null;
      }
    };
  }, [documentId, authToken, connectTrigger, handleServerMessage, handleLogout]);

  const flushCursor = useCallback((x: number, y: number) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;

    lastCursorSentAtRef.current = Date.now();
    pendingCursorRef.current = null;
    socket.send(
      JSON.stringify({
        type: "cursor.move",
        payload: { x, y },
      })
    );
  }, []);

  const emitThrottledCursor = useCallback(
    (x: number, y: number) => {
      if (!isConnected) return;

      const CURSOR_THROTTLE_MS = 50;
      const now = Date.now();
      const elapsed = now - lastCursorSentAtRef.current;

      if (elapsed >= CURSOR_THROTTLE_MS) {
        if (cursorThrottleTimerRef.current !== null) {
          window.clearTimeout(cursorThrottleTimerRef.current);
          cursorThrottleTimerRef.current = null;
        }
        flushCursor(x, y);
        return;
      }

      pendingCursorRef.current = { x, y };
      if (cursorThrottleTimerRef.current === null) {
        cursorThrottleTimerRef.current = window.setTimeout(() => {
          cursorThrottleTimerRef.current = null;
          if (pendingCursorRef.current) {
            flushCursor(
              pendingCursorRef.current.x,
              pendingCursorRef.current.y
            );
          }
        }, CURSOR_THROTTLE_MS - elapsed);
      }
    },
    [isConnected, flushCursor]
  );

  function handleManualRetry() {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    setReconnectAttempt(0);
    setConnectionStatus("connecting");
    setWsMessage("");
    setConnectTrigger((prev) => prev + 1);
  }

  function handleAuthenticated(token: string, user: AuthUser) {
    setAuthToken(token);
    setAuthUser(user);
    setConnectionStatus("connecting");
    setWsMessage("");
  }

  // Save in-place text shape
  const handleSaveText = useCallback(
    (textValue: string) => {
      if (!editingText) return;
      if (!canEdit) {
        setEditingText(null);
        return;
      }
      const trimmed = textValue.trim();

      if (editingText.isNew) {
        if (trimmed.length > 0) {
          const newTextShape: Shape = {
            id: editingText.id,
            type: "text",
            x: editingText.x,
            y: editingText.y,
            text: trimmed,
            fontSize: editingText.fontSize || currentStyles.fontSize || 22,
            seed: createSeed(),
            ...currentStyles,
          };
          const nextShapes = [...shapesRef.current, newTextShape];
          setShapes(nextShapes);
          pushHistory(nextShapes);
          setSelectedId(newTextShape.id);
          sendOperation({
            type: "element.created",
            payload: { element: newTextShape },
          });
        }
      } else {
        // Editing existing text shape
        if (trimmed.length > 0) {
          let updatedShape: Shape | null = null;
          const nextShapes = shapesRef.current.map((s) => {
            if (s.id === editingText.id) {
              updatedShape = { ...s, text: trimmed } as Shape;
              return updatedShape;
            }
            return s;
          });
          setShapes(nextShapes);
          pushHistory(nextShapes);
          setSelectedId(editingText.id);
          if (updatedShape) {
            sendOperation({
              type: "element.updated",
              payload: { element: updatedShape },
            });
          }
        } else {
          // If text was cleared completely, delete the shape
          const nextShapes = shapesRef.current.filter((s) => s.id !== editingText.id);
          setShapes(nextShapes);
          pushHistory(nextShapes);
          setSelectedId(null);
          sendOperation({
            type: "element.deleted",
            payload: { elementId: editingText.id },
          });
        }
      }

      setEditingText(null);
      if (!isLocked) {
        setTool("select");
      }
    },
    [editingText, canEdit, currentStyles, pushHistory, isLocked, sendOperation]
  );

  // Auto-focus and auto-resize textarea when text editing starts
  useEffect(() => {
    if (editingText) {
      isInitialMountRef.current = true;
      const timer = setTimeout(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          const len = textareaRef.current.value.length;
          textareaRef.current.setSelectionRange(len, len);
          textareaRef.current.style.height = "auto";
          textareaRef.current.style.height = `${Math.max(38, textareaRef.current.scrollHeight)}px`;
          textareaRef.current.style.width = "auto";
          textareaRef.current.style.width = `${Math.max(120, textareaRef.current.scrollWidth + 12)}px`;
        }
        setTimeout(() => {
          isInitialMountRef.current = false;
        }, 120);
      }, 30);
      return () => clearTimeout(timer);
    }
  }, [editingText]);

  // Pointer Down (Mouse / Touch)
  function handlePointerDown(e: ReactPointerEvent<HTMLCanvasElement>) {
    // If text was being edited and user clicks on canvas, commit it first
    if (editingText) {
      if (textareaRef.current) {
        handleSaveText(textareaRef.current.value);
      }
      return;
    }

    // Only handle primary click
    if (e.button !== 0 && e.button !== 1) return;

    const { x, y } = screenToCanvas(e.clientX, e.clientY);
    emitThrottledCursor(x, y);
    dragStartRef.current = { x, y };

    // Handle middle click or spacebar pan (always allowed even offline)
    if (e.button === 1 || isSpacePressed || tool === "hand") {
      isPanningRef.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    // Disable editing while WebSocket is disconnected or in view-only mode
    if (!canEdit) {
      return;
    }

    // Eraser Tool
    if (tool === "eraser") {
      const hitShape = [...shapesRef.current].reverse().find((s) => isPointInShape(x, y, s, 14));
      if (hitShape) {
        const nextShapes = shapesRef.current.filter((s) => s.id !== hitShape.id);
        setShapes(nextShapes);
        pushHistory(nextShapes);
        if (selectedId === hitShape.id) setSelectedId(null);
        sendOperation({
          type: "element.deleted",
          payload: { elementId: hitShape.id },
        });
      }
      return;
    }

    // Select Tool
    if (tool === "select") {
      // 1. Check if clicking on a resize handle of the selected shape (excluding text shapes!)
      if (selectedId) {
        const selectedShape = shapes.find((s) => s.id === selectedId);
        if (selectedShape && selectedShape.type !== "text") {
          const bounds = getShapeBounds(selectedShape);
          const handle = getHandleAtPoint(x, y, bounds, 12 / zoom);
          if (handle) {
            resizeHandleRef.current = handle;
            initialShapeStateRef.current = { ...selectedShape };
            e.currentTarget.setPointerCapture(e.pointerId);
            return;
          }
        }
      }

      // 2. Check if clicking on an existing shape (giving priority to currently selected shape)
      let hitShape: Shape | undefined = undefined;
      if (selectedId) {
        const currentSelected = shapes.find((s) => s.id === selectedId);
        if (currentSelected && isPointInShape(x, y, currentSelected, 12)) {
          hitShape = currentSelected;
        }
      }

      if (!hitShape) {
        hitShape = [...shapes].reverse().find((s) => isPointInShape(x, y, s, 10));
      }

      if (hitShape) {
        setSelectedId(hitShape.id);
        isDraggingRef.current = true;
        initialShapeStateRef.current = { ...hitShape };
        dragStartRef.current = { x, y };
        e.currentTarget.setPointerCapture(e.pointerId);
      } else {
        setSelectedId(null);
      }
      return;
    }

    // Text Tool
    if (tool === "text") {
      setEditingText({
        id: createId(),
        x,
        y,
        text: "",
        fontSize: currentStyles.fontSize || 22,
        isNew: true,
      });
      return;
    }

    // Shape Creation Tools (Rectangle, Diamond, Circle, Line, Arrow, Draw)
    const newId = createId();
    const seed = createSeed();
    const commonProps = {
      id: newId,
      seed,
      ...currentStyles,
    };

    let initialDraft: Shape;
    switch (tool) {
      case "rectangle":
        initialDraft = { ...commonProps, type: "rectangle", x, y, width: 0, height: 0 };
        break;
      case "diamond":
        initialDraft = { ...commonProps, type: "diamond", x, y, width: 0, height: 0 };
        break;
      case "circle":
        initialDraft = { ...commonProps, type: "circle", x, y, radius: 0 };
        break;
      case "arrow":
        initialDraft = { ...commonProps, type: "arrow", x1: x, y1: y, x2: x, y2: y };
        break;
      case "line":
        initialDraft = { ...commonProps, type: "line", x1: x, y1: y, x2: x, y2: y };
        break;
      case "draw":
        initialDraft = { ...commonProps, type: "freedraw", points: [[x, y]] };
        break;
      default:
        return;
    }

    draftShapeRef.current = initialDraft;
    e.currentTarget.setPointerCapture(e.pointerId);
    triggerRender();
  }

  // Pointer Move
  function handlePointerMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    // Panning canvas
    if (isPanningRef.current) {
      setPan((prev) => ({
        x: prev.x + e.movementX,
        y: prev.y + e.movementY,
      }));
      return;
    }

    const { x, y } = screenToCanvas(e.clientX, e.clientY);
    emitThrottledCursor(x, y);

    // Eraser dragging
    if (tool === "eraser" && e.buttons === 1) {
      if (!canEdit) return;
      const hitShape = [...shapesRef.current].reverse().find((s) => isPointInShape(x, y, s, 14));
      if (hitShape) {
        const nextShapes = shapesRef.current.filter((s) => s.id !== hitShape.id);
        shapesRef.current = nextShapes;
        setShapes(nextShapes);
        pushHistory(nextShapes);
        if (selectedId === hitShape.id) setSelectedId(null);
        sendOperation({
          type: "element.deleted",
          payload: { elementId: hitShape.id },
        });
      }
      return;
    }

    // Resizing shape via handle
    if (resizeHandleRef.current && selectedId && initialShapeStateRef.current) {
      const handle = resizeHandleRef.current;
      const dx = x - dragStartRef.current.x;
      const dy = y - dragStartRef.current.y;

      setShapes((prev) =>
        prev.map((s) =>
          s.id === selectedId
            ? resizeShape(s, handle, dx, dy, initialShapeStateRef.current!)
            : s
        )
      );
      return;
    }

    // Dragging selected shape
    if (isDraggingRef.current && selectedId) {
      const dx = x - dragStartRef.current.x;
      const dy = y - dragStartRef.current.y;
      dragStartRef.current = { x, y };

      setShapes((prev) =>
        prev.map((s) => (s.id === selectedId ? moveShape(s, dx, dy) : s))
      );
      return;
    }

    // Drawing draft shape
    if (draftShapeRef.current) {
      const draft = draftShapeRef.current;
      const start = dragStartRef.current;

      switch (draft.type) {
        case "rectangle":
        case "diamond":
          draftShapeRef.current = {
            ...draft,
            x: Math.min(start.x, x),
            y: Math.min(start.y, y),
            width: Math.abs(x - start.x),
            height: Math.abs(y - start.y),
          };
          break;

        case "circle": {
          const w = Math.abs(x - start.x);
          const h = Math.abs(y - start.y);
          const r = Math.max(w, h) / 2;
          const signX = x >= start.x ? 1 : -1;
          const signY = y >= start.y ? 1 : -1;
          draftShapeRef.current = {
            ...draft,
            x: start.x + signX * r,
            y: start.y + signY * r,
            radius: r,
          };
          break;
        }

        case "line":
        case "arrow":
          draftShapeRef.current = {
            ...draft,
            x2: x,
            y2: y,
          };
          break;

        case "freedraw":
          draftShapeRef.current = {
            ...draft,
            points: [...draft.points, [x, y]],
          };
          break;
      }

      triggerRender();
      return;
    }

    // Update cursor hover state when in select mode
    if (tool === "select") {
      const hit = [...shapes].reverse().find((s) => isPointInShape(x, y, s, 10));
      setHoveredShapeId(hit ? hit.id : null);
    }
  }

  // 7C. Pointer Up — send ONE WebSocket operation when drawing / dragging / resizing completes
  function handlePointerUp() {
    isPanningRef.current = false;

    // Resizing finished
    if (resizeHandleRef.current) {
      const initialShape = initialShapeStateRef.current;
      resizeHandleRef.current = null;
      initialShapeStateRef.current = null;

      if (selectedId) {
        const updatedShape = shapesRef.current.find((s) => s.id === selectedId);
        if (
          updatedShape &&
          JSON.stringify(initialShape) !== JSON.stringify(updatedShape)
        ) {
          pushHistory(shapesRef.current);
          sendOperation({
            type: "element.updated",
            payload: { element: updatedShape },
          });
        }
      }
      return;
    }

    // Dragging finished
    if (isDraggingRef.current) {
      const initialShape = initialShapeStateRef.current;
      isDraggingRef.current = false;
      initialShapeStateRef.current = null;

      if (selectedId) {
        const updatedShape = shapesRef.current.find((s) => s.id === selectedId);
        if (
          updatedShape &&
          JSON.stringify(initialShape) !== JSON.stringify(updatedShape)
        ) {
          pushHistory(shapesRef.current);
          sendOperation({
            type: "element.updated",
            payload: { element: updatedShape },
          });
        }
      }
      return;
    }

    // Creating shape finished
    if (draftShapeRef.current) {
      let draft = draftShapeRef.current;
      draftShapeRef.current = null;

      // If user just clicked without dragging (drag distance <= 4), spawn default shape centered at cursor
      const start = dragStartRef.current;
      const isClick =
        (draft.type === "rectangle" && draft.width <= 4 && draft.height <= 4) ||
        (draft.type === "diamond" && draft.width <= 4 && draft.height <= 4) ||
        (draft.type === "circle" && draft.radius <= 4) ||
        (draft.type === "line" && Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) <= 4) ||
        (draft.type === "arrow" && Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) <= 4);

      if (isClick) {
        if (draft.type === "rectangle") {
          draft = { ...draft, x: start.x - 60, y: start.y - 40, width: 120, height: 80 };
        } else if (draft.type === "diamond") {
          draft = { ...draft, x: start.x - 50, y: start.y - 50, width: 100, height: 100 };
        } else if (draft.type === "circle") {
          draft = { ...draft, x: start.x, y: start.y, radius: 45 };
        } else if (draft.type === "line") {
          draft = { ...draft, x1: start.x - 50, y1: start.y, x2: start.x + 50, y2: start.y };
        } else if (draft.type === "arrow") {
          draft = { ...draft, x1: start.x - 50, y1: start.y, x2: start.x + 50, y2: start.y };
        }
      }

      let isValid = false;
      if (draft.type === "rectangle" || draft.type === "diamond") {
        isValid = draft.width > 3 && draft.height > 3;
      } else if (draft.type === "circle") {
        isValid = draft.radius > 3;
      } else if (draft.type === "line" || draft.type === "arrow") {
        isValid = Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) > 4;
      } else if (draft.type === "freedraw") {
        isValid = draft.points.length > 1;
      }

      if (isValid) {
        const nextShapes = [...shapesRef.current, draft];
        setShapes(nextShapes);
        pushHistory(nextShapes);
        setSelectedId(draft.id);

        sendOperation({
          type: "element.created",
          payload: { element: draft },
        });

        if (!isLocked) {
          setTool("select");
        }
      } else {
        triggerRender();
      }
    }
  }

  // Wheel Zoom & Pan
  function handleWheel(e: React.WheelEvent<HTMLCanvasElement>) {
    e.preventDefault();

    if (e.ctrlKey || e.metaKey) {
      // Zoom centered on cursor
      const zoomFactor = e.deltaY < 0 ? 1.1 : 0.9;
      const newZoom = Math.min(3, Math.max(0.1, zoom * zoomFactor));

      const rect = e.currentTarget.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      setPan({
        x: mouseX - (mouseX - pan.x) * (newZoom / zoom),
        y: mouseY - (mouseY - pan.y) * (newZoom / zoom),
      });
      setZoom(newZoom);
    } else {
      // Pan
      setPan((prev) => ({
        x: prev.x - e.deltaX,
        y: prev.y - e.deltaY,
      }));
    }
  }

  // Double Click on canvas to edit text shape
  function handleDoubleClick(e: React.MouseEvent<HTMLCanvasElement>) {
    if (!canEdit) return;
    const { x, y } = screenToCanvas(e.clientX, e.clientY);
    emitThrottledCursor(x, y);
    const hitShape = [...shapes].reverse().find((s) => isPointInShape(x, y, s));
    if (hitShape && hitShape.type === "text") {
      setEditingText({
        id: hitShape.id,
        x: hitShape.x,
        y: hitShape.y,
        text: hitShape.text,
        fontSize: hitShape.fontSize || 22,
        isNew: false,
      });
      setSelectedId(null);
    }
  }

  // Keyboard actions ref for stable listener
  const keyboardRef = useRef({
    handleUndo,
    handleRedo,
    handleDuplicate: () => {},
    handleDeleteSelected: () => {},
    handleBringToFront: () => {},
    handleSendToBack: () => {},
    handleStartEditText: () => {},
    selectedId,
    canEdit,
    setTool,
  });

  // Keyboard Shortcuts
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // If typing in input/textarea, ignore shortcuts
      const activeTag = document.activeElement?.tagName.toLowerCase();
      if (activeTag === "input" || activeTag === "textarea") return;

      if (e.code === "Space") {
        setIsSpacePressed(true);
      }

      const actions = keyboardRef.current;

      if (!actions.canEdit) {
        if (e.key.toLowerCase() === "h") actions.setTool("hand");
        return;
      }

      // Enter to edit selected text shape
      if (e.key === "Enter" && actions.selectedId) {
        e.preventDefault();
        actions.handleStartEditText();
        return;
      }

      // Undo / Redo
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) actions.handleRedo();
        else actions.handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        actions.handleRedo();
        return;
      }

      // Duplicate
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        actions.handleDuplicate();
        return;
      }

      // Delete
      if ((e.key === "Delete" || e.key === "Backspace") && actions.selectedId) {
        e.preventDefault();
        actions.handleDeleteSelected();
        return;
      }

      // Bring forward / send backward
      if (e.key === "]" && actions.selectedId) {
        actions.handleBringToFront();
        return;
      }
      if (e.key === "[" && actions.selectedId) {
        actions.handleSendToBack();
        return;
      }

      // Tool switches
      switch (e.key.toLowerCase()) {
        case "h":
          actions.setTool("hand");
          break;
        case "1":
        case "v":
          actions.setTool("select");
          break;
        case "2":
        case "r":
          actions.setTool("rectangle");
          break;
        case "3":
        case "d":
          actions.setTool("diamond");
          break;
        case "4":
        case "c":
          actions.setTool("circle");
          break;
        case "5":
        case "a":
          actions.setTool("arrow");
          break;
        case "6":
        case "l":
          actions.setTool("line");
          break;
        case "7":
        case "p":
          actions.setTool("draw");
          break;
        case "8":
        case "t":
          actions.setTool("text");
          break;
        case "0":
        case "e":
          actions.setTool("eraser");
          break;
      }
    }

    function handleKeyUp(e: KeyboardEvent) {
      if (e.code === "Space") {
        setIsSpacePressed(false);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, []);

  // Selected Shape and Property Updates
  const selectedShape = shapes.find((s) => s.id === selectedId) || null;

  function handleUpdateStyle(updates: Partial<Shape>) {
    setCurrentStyles((prev) => ({ ...prev, ...updates }));

    if (selectedId && canEdit) {
      let updatedShape: Shape | null = null;
      const nextShapes = shapesRef.current.map((s) => {
        if (s.id === selectedId) {
          updatedShape = { ...s, ...updates } as Shape;
          return updatedShape;
        }
        return s;
      });
      setShapes(nextShapes);
      pushHistory(nextShapes);
      if (updatedShape) {
        sendOperation({
          type: "element.updated",
          payload: { element: updatedShape },
        });
      }
    }
  }

  const handleDuplicate = useCallback(() => {
    if (!selectedId || !canEdit) return;
    const target = shapesRef.current.find((s) => s.id === selectedId);
    if (!target) return;

    const newShape = moveShape(
      { ...target, id: createId(), seed: createSeed() },
      25,
      25
    );
    const nextShapes = [...shapesRef.current, newShape];
    setShapes(nextShapes);
    setSelectedId(newShape.id);
    pushHistory(nextShapes);
    sendOperation({
      type: "element.created",
      payload: { element: newShape },
    });
  }, [selectedId, canEdit, pushHistory, sendOperation]);

  const handleDeleteSelected = useCallback(() => {
    if (!selectedId || !canEdit) return;
    sendOperation({
      type: "element.deleted",
      payload: { elementId: selectedId },
    });
    const nextShapes = shapesRef.current.filter((s) => s.id !== selectedId);
    setShapes(nextShapes);
    setSelectedId(null);
    pushHistory(nextShapes);
  }, [selectedId, canEdit, pushHistory, sendOperation]);

  const handleBringToFront = useCallback(() => {
    if (!selectedId) return;
    const item = shapes.find((s) => s.id === selectedId);
    if (!item) return;
    const next = [...shapes.filter((s) => s.id !== selectedId), item];
    setShapes(next);
    pushHistory(next);
  }, [selectedId, shapes, pushHistory]);

  const handleSendToBack = useCallback(() => {
    if (!selectedId) return;
    const item = shapes.find((s) => s.id === selectedId);
    if (!item) return;
    const next = [item, ...shapes.filter((s) => s.id !== selectedId)];
    setShapes(next);
    pushHistory(next);
  }, [selectedId, shapes, pushHistory]);

  const handleStartEditText = useCallback(() => {
    if (!selectedId) return;
    const target = shapes.find((s) => s.id === selectedId);
    if (target && target.type === "text") {
      setEditingText({
        id: target.id,
        x: target.x,
        y: target.y,
        text: target.text,
        fontSize: target.fontSize || 22,
        isNew: false,
      });
      setSelectedId(null);
    }
  }, [selectedId, shapes]);

  // Update keyboard actions ref on every render
  useEffect(() => {
    keyboardRef.current = {
      handleUndo,
      handleRedo,
      handleDuplicate,
      handleDeleteSelected,
      handleBringToFront,
      handleSendToBack,
      handleStartEditText,
      selectedId,
      canEdit,
      setTool,
    };
  }, [
    handleUndo,
    handleRedo,
    handleDuplicate,
    handleDeleteSelected,
    handleBringToFront,
    handleSendToBack,
    handleStartEditText,
    selectedId,
    canEdit,
  ]);

  function handleClearCanvas() {
    if (!canEdit) return;
    for (const shape of shapesRef.current) {
      sendOperation({
        type: "element.deleted",
        payload: { elementId: shape.id },
      });
    }
    setShapes([]);
    setSelectedId(null);
    pushHistory([]);
  }

  // Export JSON (Downloads the file)
  function handleDownloadJson() {
    const doc: CanvasDocument = {
      version: 1,
      shapes,
      appState: {
        viewBackgroundColor: canvasBg,
        grid: false,
      },
    };
    const json = JSON.stringify(doc, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "whiteboard.json";
    link.click();
    URL.revokeObjectURL(url);
  }

  // Import JSON
  async function handleImportJson(file: File) {
    if (!canEdit) return;
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      if (!isValidDocument(parsed)) {
        throw new Error("Invalid whiteboard document format.");
      }
      const normalized = normalizeShapes(parsed.shapes);
      syncShapesDiff(shapesRef.current, normalized);
      setShapes(normalized);
      setSelectedId(null);
      pushHistory(normalized);
      if (parsed.appState?.viewBackgroundColor) {
        setCanvasBg(parsed.appState.viewBackgroundColor);
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to load JSON file");
    }
  }

  // Export PNG Image
  function handleExportImage() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL("image/png");
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = "whiteboard.png";
    link.click();
  }

  async function handleRenameCurrentDocument(nextTitle: string) {
    if (!documentId) return;
    try {
      const updated = await renameDocument(documentId, nextTitle);
      setActiveDocument(updated);
      setDocumentTitle(updated.title);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to rename document");
    }
  }

  if (!authToken || !authUser) {
    return <AuthOverlay onAuthenticated={handleAuthenticated} />;
  }

  if (!documentId) {
    return (
      <HomePage
        user={authUser}
        onOpenDocument={handleOpenDocument}
        onLogout={handleLogout}
      />
    );
  }

  if (pendingInvite) {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <div className="auth-brand">
            <span className="auth-logo-dot" />
            <span>Board Invitation</span>
          </div>
          <h1>{pendingInvite.title}</h1>
          <p className="auth-subtitle">
            <strong>@{pendingInvite.ownerUsername || "Owner"}</strong> invited you to collaborate as{" "}
            <strong>{pendingInvite.myRole === "viewer" ? "Viewer" : "Editor"}</strong>.
          </p>
          <div className="doc-invite-actions">
            <button
              type="button"
              className="doc-accept-btn"
              onClick={async () => {
                await acceptDocumentInvite(pendingInvite._id);
                setPendingInvite(null);
                setConnectTrigger((prev) => prev + 1);
              }}
            >
              Accept & Open
            </button>
            <button
              type="button"
              className="doc-decline-btn"
              onClick={async () => {
                await declineDocumentInvite(pendingInvite._id);
                handleBackHome();
              }}
            >
              Decline
            </button>
          </div>
          <button
            type="button"
            className="auth-switch-btn"
            onClick={handleBackHome}
          >
            Back to documents
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="excalidraw-container"
      ref={containerRef}
    >
      {/* Top Island Toolbar */}
      <Toolbar
        tool={tool}
        setTool={setTool}
        isLocked={isLocked}
        setIsLocked={setIsLocked}
        onClear={handleClearCanvas}
        onExportImage={handleExportImage}
        onExportJson={handleDownloadJson}
        onImportJson={handleImportJson}
        documentTitle={documentTitle}
        myRole={myRole}
        collaboratorCount={
          activeDocument?.collaboratorDetails?.length ??
          activeDocument?.collaborators?.length ??
          0
        }
        connectionStatus={connectionStatus}
        reconnectAttempt={reconnectAttempt}
        wsMessage={wsMessage}
        currentUsername={authUser.username}
        onBackHome={handleBackHome}
        onRenameDocument={handleRenameCurrentDocument}
        onOpenShare={() => setShareOpen(true)}
        onLogout={handleLogout}
      />

      {(!isConnected || wsMessage) && (
        <div className="offline-banner">
          <span>
            {wsMessage || `Editing disabled while WebSocket is ${connectionStatus}.`}
          </span>
          {(connectionStatus === "reconnecting" ||
            connectionStatus === "disconnected" ||
            connectionStatus === "error") && (
            <button
              type="button"
              className="offline-retry-btn"
              onClick={handleManualRetry}
            >
              Retry now
            </button>
          )}
        </div>
      )}

      {/* Left Properties Panel (hidden for viewers) */}
      {myRole !== "viewer" && (
        <PropertiesPanel
          selectedShape={selectedShape}
          currentStyles={currentStyles}
          onUpdateStyle={handleUpdateStyle}
          onDuplicate={handleDuplicate}
          onDelete={handleDeleteSelected}
          onBringToFront={handleBringToFront}
          onSendToBack={handleSendToBack}
        />
      )}

      {/* Top Right Online Users Presence Panel */}
      <OnlineUsers
        users={onlineUsers}
        currentUserId={authUser.id}
        currentUsername={authUser.username}
      />

      {/* Bottom Left Navigation Controls */}
      <BottomControls
        zoom={zoom}
        onZoomIn={() => setZoom((prev) => Math.min(3, prev * 1.15))}
        onZoomOut={() => setZoom((prev) => Math.max(0.1, prev / 1.15))}
        onResetZoom={() => {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        }}
        canUndo={canEdit && canUndo}
        canRedo={canEdit && canRedo}
        onUndo={handleUndo}
        onRedo={handleRedo}
      />

      {/* Main Drawing Canvas */}
      <canvas
        ref={canvasRef}
        className="whiteboard-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
        style={{
          cursor:
            tool === "hand" || isSpacePressed
              ? "grab"
              : tool === "eraser"
              ? "url('data:image/svg+xml;utf8,<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"20\" height=\"20\" viewBox=\"0 0 20 20\"><circle cx=\"10\" cy=\"10\" r=\"8\" fill=\"rgba(239,68,68,0.2)\" stroke=\"%23ef4444\" stroke-width=\"1.5\"/><line x1=\"6\" y1=\"6\" x2=\"14\" y2=\"14\" stroke=\"%23ef4444\" stroke-width=\"1.5\"/></svg>') 10 10, crosshair"
              : tool === "text"
              ? "text"
              : tool === "select"
              ? hoveredShapeId
                ? "move"
                : "default"
              : "crosshair",
        }}
      />

      {/* Live Remote Cursors Overlay */}
      <RemoteCursors cursors={remoteCursors} pan={pan} zoom={zoom} />

      {/* In-line Text Input Overlay */}
      {editingText && (
        <div
          className="text-input-overlay"
          style={{
            left: `${editingText.x * zoom + pan.x - 4}px`,
            top: `${editingText.y * zoom + pan.y - 2}px`,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <textarea
            ref={textareaRef}
            className="text-editor-input"
            defaultValue={editingText.text}
            placeholder="Type text here..."
            style={{
              fontSize: `${(editingText.fontSize || 22) * zoom}px`,
              lineHeight: 1.25,
              color: currentStyles.strokeColor || "#f8fafc",
              fontFamily: "'Excalifont', 'Virgil', 'Kalam', 'Patrick Hand', 'Architects Daughter', cursive, sans-serif",
            }}
            onInput={(e) => {
              const el = e.currentTarget;
              el.style.height = "auto";
              el.style.height = `${Math.max(38, el.scrollHeight)}px`;
              el.style.width = "auto";
              el.style.width = `${Math.max(120, el.scrollWidth + 12)}px`;
            }}
            onBlur={(e) => {
              if (isInitialMountRef.current) {
                e.target.focus();
                return;
              }
              handleSaveText(e.target.value);
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                handleSaveText((e.target as HTMLTextAreaElement).value);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                const val = (e.target as HTMLTextAreaElement).value.trim();
                if (val.length > 0) {
                  handleSaveText((e.target as HTMLTextAreaElement).value);
                } else {
                  setEditingText(null);
                  if (!isLocked) setTool("select");
                }
              }
            }}
          />
        </div>
      )}

      {/* Share / Collaborators Modal */}
      {shareOpen && activeDocument && (
        <ShareModal
          document={activeDocument}
          currentUser={authUser}
          onClose={() => setShareOpen(false)}
          onDocumentUpdated={(updated) => {
            setActiveDocument(updated);
            setDocumentTitle(updated.title);
          }}
        />
      )}
    </div>
  );
}
