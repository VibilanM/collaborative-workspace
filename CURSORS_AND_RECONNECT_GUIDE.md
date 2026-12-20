# Live Cursors, Throttling & Resilient Reconnection Guide

This guide teaches you **why** and **how** to build the next collaboration module across your backend and frontend:
1. Broadcast live cursor positions to other users
2. Render each user's cursor with a distinct color and label
3. Throttle cursor updates (~20/sec)
4. Reconnect automatically with exponential backoff
5. Rejoin the document room on reconnect
6. Fetch the latest persisted document state so nothing stays stale
7. Display clear connection and synchronization status in the UI

> **How to use this guide:** Each part explains the **engineering reason** first, points to the **exact files and line numbers** in your project, gives you the building blocks, and ends with a quick test to verify what you built.

---

## Part 1 — Ephemeral Cursor Broadcasting (Backend)

### Why cursors bypass MongoDB & `saveQueue`
Compare a **shape edit** (`element.created`) with a **cursor move** (`cursor.move`):

| Property | Shape Operations | Cursor Updates |
|---|---|---|
| Needs durability? | Yes — saved to MongoDB | **No** — meaningless once the user moves or leaves |
| Ordered queue? | Yes — uses `room.saveQueue` | **No** — only the latest `(x, y)` matters |
| Rate | ~1 event per completed gesture | 20–60 events/sec |

If you pushed cursor moves through `processOperation`, you would flood MongoDB with writes and stall shape updates behind `saveQueue`. Instead, cursors are **ephemeral relay messages**: validate `(x, y)` in memory and immediately call `broadcastToRoom(...)` to everyone else.

### Protocol design
- **Client → Server:**
  ```json
  { "type": "cursor.move", "payload": { "x": 320, "y": 180 } }
  ```
- **Server → Other Clients:**
  ```json
  { "type": "cursor.moved", "payload": { "userId": "user-123", "x": 320, "y": 180 } }
  ```
  *(Notice the server attaches `userId: ws.userId` — never trust a `userId` sent by the client!)*

### Where to add it in [`backend/websocket/websocketServer.js`](backend/websocket/websocketServer.js)
Look inside `ws.on("message", ...)` right after the `element.*` handler (**around line 530**, before `throw new Error("Unknown message type")`).

You already have `isNumber(value)` (**line 135**) and `broadcastToRoom(room, message, sender)` (**line 239**):

```js
if (message.type === "cursor.move") {
    if (!ws.room) {
        throw new Error("Join a room first");
    }

    const x = message.payload?.x;
    const y = message.payload?.y;

    if (!isNumber(x) || !isNumber(y)) {
        throw new Error("Invalid cursor coordinates");
    }

    broadcastToRoom(
        ws.room,
        {
            type: "cursor.moved",
            payload: {
                userId: ws.userId,
                x,
                y
            }
        },
        ws // Exclude sender so you don't see a duplicate of your own cursor
    );

    return;
}
```

**Think about edge cases:**
- Should `cursor.move` silently ignore bad packets or throw? Throwing inside `try/catch` sends an `error` message, which is fine during dev. (In production, some apps `return` silently on invalid cursor packets so noisy frames don't spam error logs.)
- What if a user closes their tab while their cursor is hovering over your canvas? You already emit `user.left` in `leaveRoom()` (**lines 110–115**)! The frontend will use `user.left` to remove that user's stale cursor.
- *(Optional challenge)* Add a `cursor.hide` message when the user's mouse leaves the `<canvas>` (`onPointerLeave`) so their remote cursor disappears cleanly when they switch browser tabs or move onto the toolbar.

---

## Part 2 — Canvas-Space Coordinates & Cursor Types (Frontend)

### The Golden Rule: Broadcast Canvas Coordinates, NOT Screen Pixels
Suppose User A is zoomed to `150%` and panned `200px` right, while User B is at `100%` zoom and `(0, 0)` pan.
- `e.clientX` / `e.clientY` are **screen coordinates** — they point to completely different objects on User A's and User B's monitors!
- `screenToCanvas(e.clientX, e.clientY)` (already in [`frontend/src/App.tsx`](frontend/src/App.tsx), **line 238**) converts mouse pixels into **canvas world coordinates** — the exact same coordinate system used by rectangles, circles, and text.

To render User A's remote cursor on User B's screen, reverse the formula using **User B's own** `zoom` and `pan`:
```ts
const screenX = cursor.x * zoom + pan.x;
const screenY = cursor.y * zoom + pan.y;
```
Look at [`frontend/src/App.tsx`](frontend/src/App.tsx) **line 1460** — your text input overlay already uses this exact projection!

### Step 2.1 — Add cursor types to [`frontend/src/types.ts`](frontend/src/types.ts)
Add alongside `PresenceMessage` (**around line 130**):

```ts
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
```
Then include `CursorMessage` inside your `ServerMessage` union (**line 144**).

---

## Part 3 — Throttling Cursor Updates (Frontend)

### Throttle vs. Debounce — Why This Distinction Matters
In Module 4 you used **debounce** (`800ms`) for HTTP autosave:
- **Debounce** waits until activity *stops* for $N$ ms, then fires once.
  - Great for saving to a database.
  - Terrible for cursors: your teammate wouldn't see your mouse move until you *stopped* moving it!
- **Throttle** guarantees at most **one send every $N$ ms** *while* you keep moving (e.g., `50ms` = max **20 messages/sec**).

### Adding a Trailing Send (Important Detail!)
If you only use a basic timestamp check:
1. Send at `t = 0ms` at `(100, 100)`
2. Move quickly to `(250, 200)` at `t = 20ms` → skipped because `< 50ms`
3. Stop moving!

Without a **trailing timer**, your teammate's screen keeps your cursor stuck at `(100, 100)` instead of `(250, 200)`. Combining a leading check + a trailing `setTimeout` gives instant response *and* guarantees the final resting position arrives.

### Where to add it in [`frontend/src/App.tsx`](frontend/src/App.tsx)

1. **Add throttle refs** near `socketRef` (**around line 62**):
   ```ts
   const lastCursorSentAtRef = useRef(0);
   const pendingCursorRef = useRef<{ x: number; y: number } | null>(null);
   const cursorThrottleTimerRef = useRef<number | null>(null);
   ```

2. **Create a helper `sendCursorMove(x, y)`** (cleanly wrapped in `useCallback`):
   ```ts
   const CURSOR_THROTTLE_MS = 50;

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

       // Save latest coordinates and schedule trailing send for remaining window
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
   ```

   *(Don't forget to clear `cursorThrottleTimerRef.current` inside your WebSocket cleanup!)*

3. **Call `emitThrottledCursor(x, y)` inside `handlePointerMove` ([`App.tsx`](frontend/src/App.tsx), line 768):**
   Look carefully at lines **758–872** of `App.tsx`: `handlePointerMove` has early `return` statements for erasing, resizing, dragging shapes, and drawing drafts!
   Place `emitThrottledCursor(x, y);` **immediately after**:
   ```ts
   const { x, y } = screenToCanvas(e.clientX, e.clientY);
   emitThrottledCursor(x, y);
   ```
   That way, collaborators see your cursor moving smoothly *even while* you drag a rectangle or draw freehand.

---

## Part 4 — Rendering Colored Cursors with Labels (Frontend)

### Why a DOM overlay beats `<canvas>` for cursors
You *could* draw cursors inside `renderer.ts`, which re-renders the entire RoughJS scene. Wait — re-running `roughjs` 20 times/sec just because someone else wiggled their mouse is wasteful, and you'd miss out on smooth CSS interpolation!

Instead, render a lightweight `pointer-events: none` **HTML/SVG overlay** above `<canvas>`:
- CSS `transition: transform 60ms linear` smoothly interpolates between 50ms WebSocket packets so 20 Hz updates look like **60 FPS**!
- Canvas shapes only re-render when shapes actually change.

### Step 4.1 — Store `remoteCursors` in [`App.tsx`](frontend/src/App.tsx)
```ts
const [remoteCursors, setRemoteCursors] = useState<
  Record<string, CursorPosition>
>({});
```

In `handleServerMessage` (**lines 309–397**):
- **`cursor.moved`**:
  ```ts
  case "cursor.moved": {
    const { userId, x, y } = message.payload;
    setRemoteCursors((prev) => ({
      ...prev,
      [userId]: { userId, x, y, lastUpdated: Date.now() },
    }));
    return;
  }
  ```
- **`user.left`**: Remove their cursor immediately when they disconnect:
  ```ts
  setRemoteCursors((prev) => {
    const next = { ...prev };
    delete next[message.payload.userId];
    return next;
  });
  ```
- **`room.joined`** and **`socket.onclose`**: Reset `setRemoteCursors({})` so stale cursors never linger.

### Step 4.2 — Deterministic color per user
Instead of storing colors in the database, hash `userId` into a dark-theme palette (similar to how `seedFromId` works in `math.ts`):

```ts
const CURSOR_COLORS = [
  "#38bdf8", // sky
  "#f472b6", // pink
  "#4ade80", // green
  "#fbbf24", // amber
  "#c084fc", // violet
  "#fb7185", // rose
];

export function getUserColor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return CURSOR_COLORS[Math.abs(hash) % CURSOR_COLORS.length];
}
```
*(Bonus: you can also pass `getUserColor(userId)` into `OnlineUsers.tsx` so each user's dot matches their cursor color!)*

### Step 4.3 — Build `frontend/src/components/RemoteCursors.tsx`
Create a component that projects each cursor from canvas coordinates to screen pixels:

```tsx
import type { CursorPosition } from "../types";

const CURSOR_COLORS = [
  "#38bdf8",
  "#f472b6",
  "#4ade80",
  "#fbbf24",
  "#c084fc",
  "#fb7185",
];

function getUserColor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return CURSOR_COLORS[Math.abs(hash) % CURSOR_COLORS.length];
}

type RemoteCursorsProps = {
  cursors: Record<string, CursorPosition>;
  pan: { x: number; y: number };
  zoom: number;
};

export default function RemoteCursors({
  cursors,
  pan,
  zoom,
}: RemoteCursorsProps) {
  return (
    <div className="remote-cursors-layer" aria-hidden="true">
      {Object.values(cursors).map((cursor) => {
        const screenX = cursor.x * zoom + pan.x;
        const screenY = cursor.y * zoom + pan.y;
        const color = getUserColor(cursor.userId);

        return (
          <div
            key={cursor.userId}
            className="remote-cursor"
            style={{
              transform: `translate3d(${screenX}px, ${screenY}px, 0)`,
            }}
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M2 2L7.5 16L10 10L16 7.5L2 2Z"
                fill={color}
                stroke="#000000"
                strokeWidth="1.2"
              />
            </svg>
            <span
              className="remote-cursor-label"
              style={{ backgroundColor: color }}
            >
              {cursor.userId}
            </span>
          </div>
        );
      })}
    </div>
  );
}
```

Render `<RemoteCursors cursors={remoteCursors} pan={pan} zoom={zoom} />` right after `<canvas ... />` in `App.tsx` (**line 1448**), and add to `App.css`:
```css
.remote-cursors-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 20;
}

.remote-cursor {
  position: absolute;
  top: 0;
  left: 0;
  transition: transform 60ms linear;
  will-change: transform;
}

.remote-cursor-label {
  display: inline-block;
  margin-left: 12px;
  margin-top: -2px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: #09090b;
  white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
}
```

---

## Part 5 — Automatic Reconnection with Exponential Backoff & State Resync

Right now in [`App.tsx`](frontend/src/App.tsx) (**lines 467–505**), if Express restarts or Wi-Fi drops, `socket.onclose` sets `connectionStatus = "disconnected"` and **gives up forever**.

### Why Exponential Backoff + Jitter?
Suppose 500 users lose Wi-Fi when your server restarts:
- **Fixed 100ms retry:** All 500 clients hammer the server 10 times/sec the millisecond it boots (**thundering herd**).
- **Exponential backoff with cap + jitter:**
  ```ts
  function getReconnectDelay(attempt: number): number {
    const baseDelay = Math.min(1000 * 2 ** attempt, 30_000); // 1s, 2s, 4s, 8s, 16s, 30s
    const jitter = Math.random() * 500; // spreads clients out slightly
    return baseDelay + jitter;
  }
  ```

### Four subtle bugs to avoid when implementing reconnect
1. **Don't reconnect after intentional cleanup:** When the user switches `documentId` / `currentUserId` or React StrictMode unmounts, your cleanup function closes the old socket. Track `let isEffectActive = true;` inside the `useEffect` and set `isEffectActive = false` in cleanup — `onclose` must **never** schedule a timer if `!isEffectActive`.
2. **Don't reconnect on permanent rejection (`1008`):** Remember `backend/websocket/websocketServer.js` (**line 373**) closes unauthorized connections with `ws.close(1008, "Unauthorized")`. Retrying `1008` every few seconds won't help — stop and show an error.
3. **Only reset `attempt = 0` when `room.joined` arrives (or `onopen`):** Resetting on `room.joined` confirms the connection *and* room handshake succeeded.
4. **Prevent stale state after disconnect (Requirements 5 & 6):**
   When reconnecting after being offline:
   - Your client might have missed shape updates made by other users, or missed edits made via REST, or even missed `documentTitle` if the backend was down on initial page load!
   - When the WebSocket reconnects:
     1. `createSocket` automatically sends `room.join`.
     2. Inside `room.joined`, you get the authoritative `canvas.shapes` and `onlineUsers` from the server.
     3. **Also call `fetchDocument(documentId)`** (either right before `createSocket` on reconnect, or inside `room.joined`) so the latest persisted document snapshot + `title` from MongoDB are synced cleanly!
     4. Watch out for **race condition**: if you fetch via HTTP *after* `room.joined` has already started receiving live `element.created` events, an older HTTP response could overwrite newer WebSocket shapes! Always **fetch persisted metadata/state first (or only update `title` from HTTP while letting `room.joined` be the authoritative `shapes` snapshot)**!

### Putting it together in [`App.tsx`](frontend/src/App.tsx) (`useEffect` at lines 467–505)

Let's design the state machine for **Connection + Synchronization status (Requirement 7)**:

```ts
export type ConnectionStatus =
  | "connecting"
  | "syncing"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "error";
```

Notice how clear that lifecycle is for the user:
```text
Initial open ──▶ "connecting" ──(onopen)──▶ "syncing" ──(room.joined + REST sync)──▶ "connected" (Synced)
                                                                                         │
                                                                             (network drop / server restart)
                                                                                         ▼
             "connecting" ◀──(timer fires)── "reconnecting" (schedules backoff timer) ◀──┘
```

Here is the structure for the WebSocket `useEffect` in `App.tsx`:

```ts
const [reconnectAttempt, setReconnectAttempt] = useState(0);
const reconnectTimerRef = useRef<number | null>(null);

useEffect(() => {
  if (!documentId) return;
  const activeDocId = documentId;

  let isEffectActive = true;
  let attempt = 0;

  async function syncAndConnect() {
    if (!isEffectActive) return;

    setConnectionStatus(attempt === 0 ? "connecting" : "reconnecting");

    // Requirement 6: Fetch latest persisted document state/metadata on connect & reconnect
    // Doing this BEFORE opening/joining guarantees HTTP never overwrites newer live WS operations!
    try {
      const latestDoc = await fetchDocument(activeDocId);
      if (!isEffectActive) return;
      setDocumentTitle(latestDoc.title || "Untitled Whiteboard");
      const persistedShapes = normalizeShapes(latestDoc.canvas?.shapes ?? []);
      setShapes(persistedShapes);
    } catch (err) {
      if (!isEffectActive) return;
      console.warn("Could not fetch latest persisted document yet:", err);
      // Still continue or schedule retry depending on whether backend is down
    }

    const socket = createSocket(activeDocId, currentUserId);
    socketRef.current = socket;

    socket.onopen = () => {
      if (!isEffectActive) return;
      // Waiting for room.joined snapshot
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

      // Do not retry permanent authorization rejection
      if (event.code === 1008) {
        setConnectionStatus("error");
        setWsMessage("Unauthorized WebSocket connection.");
        return;
      }

      attempt += 1;
      setReconnectAttempt(attempt);
      setConnectionStatus("reconnecting");

      const delay = Math.min(1000 * 2 ** (attempt - 1), 30_000) + Math.random() * 500;
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        void syncAndConnect();
      }, delay);
    };

    socket.onerror = () => {
      if (!isEffectActive) return;
      // onclose fires right after onerror, which triggers backoff reconnection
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
    if (socketRef.current) {
      socketRef.current.close(1000, "Effect cleanup");
      socketRef.current = null;
    }
  };
}, [documentId, currentUserId, handleServerMessage]);
```

> **Challenge for you while implementing:**
> Look closely at `loadMetadata` (`useEffect` at lines **400–464** of `App.tsx`) vs `syncAndConnect()` above:
> - When `?documentId=...` is already in the URL, `syncAndConnect` now calls `fetchDocument(documentId)` on every connect and reconnect — so you can simplify `loadMetadata` to *only* resolve/create `documentId` when it is missing from the URL (preventing duplicate `fetchDocument` requests on initial page load)!
> - Also check what happens if `fetchDocument` throws `404` because `user-456` pasted an unshared `user-123` link: you don't want to infinitely reconnect on `404` either! How would you distinguish a network failure (`TypeError: Failed to fetch`) from an HTTP `404`? *(Hint: check the error status in `documents.ts`!)*

---

## Part 6 — Connection & Synchronization UI ([`Toolbar.tsx`](frontend/src/components/Toolbar.tsx))

Update the status pill in [`Toolbar.tsx`](frontend/src/components/Toolbar.tsx) (**lines 106–111**) so users can clearly tell **connecting**, **syncing**, **connected**, **reconnecting**, and **error** apart:

```tsx
<p
  className={`save-status ws-status-${connectionStatus}`}
  title={wsMessage || undefined}
>
  {connectionStatus === "connecting" && "Connecting..."}
  {connectionStatus === "syncing" && "Syncing document..."}
  {connectionStatus === "connected" && "Connected · Synced"}
  {connectionStatus === "reconnecting" &&
    `Reconnecting (attempt ${reconnectAttempt})...`}
  {connectionStatus === "disconnected" && "Disconnected"}
  {connectionStatus === "error" && "Connection error"}
</p>
```

And in `App.css`, add distinct visual colors for `.ws-status-syncing` / `.ws-status-reconnecting` (e.g. `#fbbf24` amber) alongside `.ws-status-connected` (`#4ade80` green) and `.ws-status-error` (`var(--danger-color)` red).

---

## Verification Checklist ("Done When")

Once you finish implementing each part, test these 4 scenarios across two browser tabs (`user-123` and `user-456` on a shared document):

1. **Live cursors & distinct labels/colors:**
   - Move the mouse in Tab 1 (`user-123`). Verify Tab 2 displays a labeled, colored cursor following smoothly — even while Tab 1 drags or draws shapes, and at different zoom/pan levels in Tab 1 vs Tab 2!
   - Close Tab 1 (or move mouse out if you added `cursor.hide`) and confirm the remote cursor disappears cleanly in Tab 2.
2. **Throttling:**
   - Open DevTools → **Network → WS → Messages** in Tab 1.
   - Wave the mouse continuously for 2 seconds. Confirm `cursor.move` frames go out at roughly ~20/sec (every ~50 ms), not 60–120/sec, and the final cursor resting position still arrives.
3. **Reconnect with backoff + resync:**
   - Stop your Express server (`Ctrl+C` in `backend/`).
   - Both tabs should immediately disable editing and display `Reconnecting (attempt 1)...`, `attempt 2...` with increasing delays (`1s`, `2s`, `4s`...).
   - While Tab 1 is disconnected, or right after restarting Express (`npm start`), make an edit from Tab 2 (or via REST `PATCH`).
   - Verify Tab 1 reconnects automatically, flips `Syncing document...` → `Connected · Synced`, rejoins the room (`ONLINE (2)`), and **renders the latest persisted shapes** rather than stale pre-disconnect state!
