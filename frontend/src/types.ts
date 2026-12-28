export type FillStyle = "hachure" | "cross-hatch" | "solid";
export type StrokeStyle = "solid" | "dashed" | "dotted";

export type BaseShape = {
  id: string;
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: FillStyle;
  strokeWidth?: number;
  strokeStyle?: StrokeStyle;
  roughness?: number;
  opacity?: number;
  seed?: number;
};

export type RectangleShape = BaseShape & {
  type: "rectangle";
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CircleShape = BaseShape & {
  type: "circle";
  x: number;
  y: number;
  radius: number;
};

export type LineShape = BaseShape & {
  type: "line";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

export type DiamondShape = BaseShape & {
  type: "diamond";
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ArrowShape = BaseShape & {
  type: "arrow";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

export type FreehandShape = BaseShape & {
  type: "freedraw";
  points: [number, number][];
};

export type TextShape = BaseShape & {
  type: "text";
  x: number;
  y: number;
  text: string;
  fontSize?: number;
};

export type Shape =
  | RectangleShape
  | CircleShape
  | LineShape
  | DiamondShape
  | ArrowShape
  | FreehandShape
  | TextShape;

export type Tool =
  | "select"
  | "hand"
  | "rectangle"
  | "diamond"
  | "circle"
  | "arrow"
  | "line"
  | "draw"
  | "text"
  | "eraser";

export type CanvasDocument = {
  version: 1;
  shapes: Shape[];
  appState?: {
    viewBackgroundColor?: string;
    grid?: boolean;
  };
};

export type ResizeHandle =
  | "nw"
  | "n"
  | "ne"
  | "e"
  | "se"
  | "s"
  | "sw"
  | "w";

export type BoundingBox = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
};

export type OperationType =
  | "element.created"
  | "element.updated"
  | "element.deleted";

export type ElementOperation = {
  type: OperationType;
  operationId: string;
  baseVersion?: number;
  version?: number;
  payload:
    | { element: Shape }
    | { elementId: string };
};

export type ConnectionStatus =
  | "connecting"
  | "syncing"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "error";

export type DocumentRole = "owner" | "editor" | "viewer";

export type OnlineUser = {
  userId: string;
  username: string;
};

export type CollaboratorDetail = {
  userId: string;
  username: string;
  role: "editor" | "viewer";
  status: "invited" | "accepted";
};

export type DocumentSummary = {
  _id: string;
  title: string;
  ownerId: string;
  ownerUsername: string;
  myRole: DocumentRole;
  myInviteStatus?: "invited" | "accepted";
  collaborators: string[];
  collaboratorDetails: CollaboratorDetail[];
  version: number;
  shapesCount: number;
  canvas?: CanvasDocument;
  createdAt: string;
  updatedAt: string;
};

export type CursorPosition = {
  userId: string;
  username: string;
  x: number;
  y: number;
  lastUpdated: number;
};

export type CursorMessage = {
  type: "cursor.moved";
  payload: {
    userId: string;
    username?: string;
    x: number;
    y: number;
  };
};

export type PresenceMessage =
  | {
      type: "user.joined";
      payload: {
        userId: string;
        username?: string;
      };
    }
  | {
      type: "user.left";
      payload: {
        userId: string;
        username?: string;
      };
    };

export type ServerMessage =
  | {
      type: "room.joined";
      payload: {
        documentId: string;
        title?: string;
        myRole?: DocumentRole;
        version?: number;
        canvas: CanvasDocument;
        onlineUsers: OnlineUser[];
      };
    }
  | {
      type: "sync.snapshot";
      payload: {
        documentId: string;
        version: number;
        canvas: CanvasDocument;
      };
    }
  | {
      type: "document.renamed";
      payload: {
        documentId: string;
        title: string;
      };
    }
  | {
      type: "role.updated";
      payload: {
        documentId: string;
        role: DocumentRole;
      };
    }
  | {
      type: "access.revoked";
      payload: {
        documentId: string;
        message: string;
      };
    }
  | {
      type: "collaborators.updated";
      payload: {
        documentId: string;
      };
    }
  | CursorMessage
  | PresenceMessage
  | ElementOperation
  | {
      type: "operation.ack";
      payload: {
        operationId: string;
        version?: number;
      };
    }
  | {
      type: "error";
      payload: {
        message: string;
      };
    };