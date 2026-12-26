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

export type CursorPosition = {
  userId: string;
  x: number;
  y: number;
  lastUpdated: number;
};

export type CursorMessage = {
  type: "cursor.moved";
  payload: {
    userId: string;
    x: number;
    y: number;
  };
};

export type PresenceMessage =
  | {
      type: "user.joined";
      payload: {
        userId: string;
      };
    }
  | {
      type: "user.left";
      payload: {
        userId: string;
      };
    };

export type ServerMessage =
  | {
      type: "room.joined";
      payload: {
        documentId: string;
        version?: number;
        canvas: CanvasDocument;
        onlineUsers: string[];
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