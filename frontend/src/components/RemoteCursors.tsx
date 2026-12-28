import type { CursorPosition } from "../types";
import { getUserColor } from "../utils/colors";

type RemoteCursorsProps = {
  cursors: Record<string, CursorPosition>;
  pan: { x: number; y: number };
  zoom: number;
};

/** Renders remote users' live cursors projected from canvas coordinates to screen space. */
export default function RemoteCursors({
  cursors,
  pan,
  zoom,
}: RemoteCursorsProps) {
  const entries = Object.values(cursors);
  if (entries.length === 0) return null;

  return (
    <div className="remote-cursors-layer" aria-hidden="true">
      {entries.map((cursor) => {
        const screenX = cursor.x * zoom + pan.x;
        const screenY = cursor.y * zoom + pan.y;
        const label = cursor.username || cursor.userId;
        const color = getUserColor(label);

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
              @{label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
